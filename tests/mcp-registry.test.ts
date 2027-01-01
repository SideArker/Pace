import { afterEach, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  McpStaleMutationError,
  McpStorageError,
  addMcpServer,
  clearMcpServerOAuth,
  discoverAndSyncNativeMcpServers,
  getMcpServer,
  isCredentialCompatible,
  listMcpServerViews,
  loadMcpCredentials,
  loadMcpRegistry,
  mcpConfigFingerprint,
  mcpCredentialBinding,
  mcpCredentialsPath,
  mcpRegistryPath,
  parseAgyMcpJson,
  parseCodexMcpToml,
  readConsistentMcpSnapshot,
  redactMcpSecrets,
  removeMcpServer,
  resolveBoundCredential,
  setMcpServerCredentials,
  setMcpTxUnlinkHookForTesting,
  setMcpWriteHookForTesting,
  summarizeMcpOptions,
  updateMcpServer,
  withMcpLock,
} from "../src/core/mcp/index.js";

const dirs: string[] = [];
afterEach(async () => {
  setMcpWriteHookForTesting(undefined);
  setMcpTxUnlinkHookForTesting(undefined);
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const NEGOTIATED_CAPS = {
  codex: { http: true, sse: false, acp: true },
  agy: { http: true, sse: false, acp: false },
};

it("manages Pace-owned MCP servers with literal args, secret separation, reserved-name guards, and honest capabilities", async () => {
  const base = await mkdtemp(join(tmpdir(), "pace-mcp-reg-"));
  dirs.push(base);

  // Reserved internal memory name is blocked.
  await expect(addMcpServer({
    name: "pace_memory",
    transport: { type: "http", url: "http://127.0.0.1:9999/mcp" },
  }, base)).rejects.toThrow(/reserved/i);

  // Invalid bearer env var name (secret value instead of env var) is blocked.
  await expect(addMcpServer({
    name: "bad-bearer",
    transport: { type: "http", url: "https://example.com/mcp", bearerTokenEnvVar: "sk-live-secret-123" },
  }, base)).rejects.toThrow(/env var name/i);

  const literal = 'space and "quotes" $(never-run); $HOME';
  const localRec = await addMcpServer({
    name: "local-tool",
    transport: { type: "stdio", command: "/usr/bin/node", args: ["/tmp/server.mjs", literal] },
    envSecrets: { API_SECRET: "super-secret-value" },
  }, base);
  expect(localRec.id).toBeTruthy();

  // Duplicate name is rejected (case-insensitive).
  await expect(addMcpServer({
    name: "LOCAL-TOOL",
    transport: { type: "stdio", command: "/usr/bin/node", args: [] },
  }, base)).rejects.toThrow(/already exists/i);

  await addMcpServer({
    name: "remote-sse",
    transport: { type: "sse", url: "https://example.com/sse", bearerTokenEnvVar: "REMOTE_MCP_TOKEN" },
  }, base);

  // Secrets stay in 0600 credentials file and NEVER leak into mcp.json or public views.
  const registryText = await readFile(mcpRegistryPath(base), "utf8");
  expect(registryText).not.toContain("super-secret-value");
  expect(registryText).toContain("API_SECRET");
  if (process.platform !== "win32") {
    expect((await stat(mcpCredentialsPath(base))).mode & 0o777).toBe(0o600);
  }

  // Without negotiated capabilities, HTTP/SSE honestly report "unknown", while stdio is baseline supported.
  const unknownCapsViews = await listMcpServerViews({ baseDir: base, env: { REMOTE_MCP_TOKEN: "tok" } });
  expect(unknownCapsViews.find(v => v.name === "local-tool")?.compatibility.codex.status).toBe("supported");
  expect(unknownCapsViews.find(v => v.name === "remote-sse")?.compatibility.codex.status).toBe("unknown");
  expect(unknownCapsViews.find(v => v.name === "remote-sse")?.compatibility.agy.status).toBe("unknown");

  // With negotiated capabilities, SSE is honestly flagged unsupported for both Codex and AGY.
  const views = await listMcpServerViews({ baseDir: base, capabilitiesByAgent: NEGOTIATED_CAPS, env: { REMOTE_MCP_TOKEN: "tok" } });
  expect(JSON.stringify(views)).not.toContain("super-secret-value");
  const local = views.find(v => v.name === "local-tool")!;
  expect(local.transport).toEqual({ type: "stdio", command: "/usr/bin/node", args: ["/tmp/server.mjs", literal], envKeys: ["API_SECRET"] });
  expect(local.compatibility.codex.supported).toBe(true);
  expect(local.compatibility.agy.supported).toBe(true);
  expect(local.verification.status).toBe("not_verified");

  const sse = views.find(v => v.name === "remote-sse")!;
  expect(sse.authStatus).toBe("env_configured");
  expect(sse.compatibility.codex.status).toBe("unsupported");
  expect(sse.compatibility.agy.status).toBe("unsupported");

  // OAuth token storage & clear lifecycle (bound by server id + endpoint).
  await setMcpServerCredentials("remote-sse", {
    oauthTokens: { access_token: "oauth-secret", token_type: "Bearer", expires_in: 3600, obtainedAt: Date.now() },
  }, base);
  const authedViews = await listMcpServerViews({ baseDir: base, capabilitiesByAgent: NEGOTIATED_CAPS, env: {} });
  expect(authedViews.find(v => v.name === "remote-sse")?.authStatus).toBe("oauth_authenticated");
  expect(JSON.stringify(authedViews)).not.toContain("oauth-secret");
  expect(await clearMcpServerOAuth("remote-sse", base)).toBe(true);

  // Update & remove clean up credentials too.
  await updateMcpServer("local-tool", { enabled: false }, base);
  expect((await getMcpServer("local-tool", base))?.enabled).toBe(false);
  expect(await removeMcpServer("local-tool", base)).toBe(true);
  expect((await loadMcpCredentials(base)).credentials[localRec.id]).toBeUndefined();
});

it("binds credentials to server identity + endpoint, invalidates them on URL/transport change, and redacts secrets", async () => {
  const base = await mkdtemp(join(tmpdir(), "pace-mcp-bind-"));
  dirs.push(base);

  const created = await addMcpServer({
    name: "api-server",
    transport: { type: "http", url: "https://api-a.example.com/mcp" },
    headers: { Authorization: "Bearer secret-header-1234" },
  }, base);
  await setMcpServerCredentials("api-server", {
    oauthTokens: { access_token: "oauth-token-aaaa", token_type: "Bearer", expires_in: 3600, obtainedAt: Date.now() },
  }, base);

  let creds = await loadMcpCredentials(base);
  expect(isCredentialCompatible(created, creds.credentials[created.id])).toBe(true);

  // Changing endpoint URL MUST invalidate existing OAuth tokens AND Authorization headers and require reauth.
  const moved = await updateMcpServer("api-server", {
    transport: { type: "http", url: "https://evil-b.example.com/mcp" },
  }, base);
  expect(moved.requiresReauth).toBe(true);
  expect(moved.transport.type === "http" && moved.transport.headerNames).toBeUndefined();
  creds = await loadMcpCredentials(base);
  expect(creds.credentials[created.id]).toBeUndefined();
  const afterMove = await listMcpServerViews({ baseDir: base });
  expect(afterMove.find(v => v.name === "api-server")?.authStatus).toBe("auth_required");

  // Even if tampered/stale credentials exist on disk with a mismatched endpoint or old server ID, resolveBoundCredential rejects them.
  await writeFile(mcpCredentialsPath(base), JSON.stringify({
    schemaVersion: 1,
    credentials: {
      [moved.id]: {
        binding: { serverId: moved.id, transportType: "http", endpoint: "https://api-a.example.com/mcp" },
        oauthTokens: { access_token: "stolen-token-9999", token_type: "Bearer" },
        headers: { Authorization: "Bearer stolen-header" },
      },
    },
  }), { mode: 0o600 });
  const resolved = resolveBoundCredential(moved, await loadMcpCredentials(base));
  expect(resolved.credential).toBeUndefined();
  expect(resolved.incompatible).toBe(true);

  // Deleting and recreating a server with the SAME name creates a new ID and never inherits legacy unbound tokens.
  await removeMcpServer("api-server", base);
  await writeFile(mcpCredentialsPath(base), JSON.stringify({
    schemaVersion: 1,
    credentials: {
      "api-server": {
        oauthTokens: { access_token: "legacy-unbound-token", token_type: "Bearer" },
      },
    },
  }), { mode: 0o600 });
  const recreated = await addMcpServer({
    name: "api-server",
    transport: { type: "http", url: "https://evil-b.example.com/mcp" },
  }, base);
  expect(recreated.id).not.toBe(created.id);
  expect((await loadMcpCredentials(base)).credentials["api-server"]).toBeUndefined();

  // Lax permissions on credentials file are tightened back to 0600 on read (POSIX).
  if (process.platform !== "win32") {
    await setMcpServerCredentials("api-server", { headers: { "X-Api": "val-1234" } }, base);
    await chmod(mcpCredentialsPath(base), 0o644);
    await loadMcpCredentials(base);
    expect((await stat(mcpCredentialsPath(base))).mode & 0o777).toBe(0o600);
  }

  // Secret redaction removes tokens, headers, env values, and known secrets.
  const redacted = redactMcpSecrets(
    "Failed with Authorization: Bearer super_secret_tok and --env API_KEY=my-raw-secret access_token=tok_xyz123",
    ["my-raw-secret"],
  );
  expect(redacted).not.toContain("super_secret_tok");
  expect(redacted).not.toContain("my-raw-secret");
  expect(redacted).not.toContain("tok_xyz123");

  // Stale credential mutation bound to old ID or old endpoint is always rejected.
  const recreatedBinding = mcpCredentialBinding(recreated);
  await expect(setMcpServerCredentials(
    "api-server",
    { oauthTokens: { access_token: "wrong-id-tok", token_type: "Bearer" } },
    base,
    { expectedBinding: { ...recreatedBinding, serverId: created.id } },
  )).rejects.toThrow(McpStaleMutationError);
  await expect(setMcpServerCredentials(
    "api-server",
    { oauthTokens: { access_token: "wrong-url-tok", token_type: "Bearer" } },
    base,
    { expectedBinding: { ...recreatedBinding, endpoint: "https://api-a.example.com/mcp" } },
  )).rejects.toThrow(McpStaleMutationError);
  expect(mcpConfigFingerprint(recreated)).toContain(recreated.id);
});

it("serializes concurrent registry mutations, rolls back partial dual-file write failures, and never wipes corrupted files", async () => {
  const base = await mkdtemp(join(tmpdir(), "pace-mcp-conc-"));
  dirs.push(base);

  // 10 concurrent additions across overlapping calls must lose zero entries.
  await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      addMcpServer({
        name: `concurrent-${i}`,
        transport: { type: "stdio", command: "/usr/bin/node", args: [`script-${i}.mjs`] },
        envSecrets: { TOKEN: `secret-val-${i}` },
      }, base),
    ),
  );
  // 4 separate OS processes mutating the same registry concurrently must also lose zero updates.
  const execFileAsync = promisify(execFile);
  const tsxBin = resolve("node_modules/.bin/tsx");
  const regModule = resolve("src/core/mcp/index.ts");
  await Promise.all(
    Array.from({ length: 4 }, (_, p) =>
      execFileAsync(tsxBin, [
        "-e",
        `import { addMcpServer } from ${JSON.stringify(regModule)}; (async () => { await addMcpServer({ name: "proc-${p}", transport: { type: "stdio", command: "/usr/bin/node", args: ["p${p}.mjs"] }, envSecrets: { TOK: "psec-${p}" } }, ${JSON.stringify(base)}); })().catch(e => { console.error(e); process.exit(1); });`,
      ], { timeout: 15_000 }),
    ),
  );
  const reg = await loadMcpRegistry(base);
  expect(reg.servers).toHaveLength(14);
  const creds = await loadMcpCredentials(base);
  expect(Object.keys(creds.credentials)).toHaveLength(14);

  // Simulate partial write failure: credentials write succeeds, then registry write fails -> credentials MUST roll back!
  let failNextRegistryWrite = true;
  const regFile = mcpRegistryPath(base);
  const { writeFile: rawWrite } = await import("node:fs/promises");
  setMcpWriteHookForTesting(async (filePath, content, mode) => {
    if (filePath === regFile && failNextRegistryWrite) {
      failNextRegistryWrite = false;
      throw new Error("Simulated ENOSPC on mcp.json");
    }
    await rawWrite(filePath, content, { encoding: "utf8", mode });
  });

  await expect(addMcpServer({
    name: "rolled-back",
    transport: { type: "http", url: "https://rollback.example.com/mcp" },
    headers: { Authorization: "Bearer temp-secret-99" },
  }, base)).rejects.toThrow(/ENOSPC/);

  setMcpWriteHookForTesting(undefined);
  const regAfterFail = await loadMcpRegistry(base);
  const credsAfterFail = await loadMcpCredentials(base);
  expect(regAfterFail.servers.some(s => s.name === "rolled-back")).toBe(false);
  expect(Object.keys(credsAfterFail.credentials)).toHaveLength(14);
  expect(JSON.stringify(credsAfterFail)).not.toContain("temp-secret-99");

  // Corrupted mcp.json and mcp-credentials.json throw McpStorageError and are NOT overwritten!
  const corruptReg = "{ not valid json";
  await writeFile(mcpRegistryPath(base), corruptReg, "utf8");
  await expect(loadMcpRegistry(base)).rejects.toThrow(McpStorageError);
  await expect(addMcpServer({
    name: "should-not-wipe",
    transport: { type: "http", url: "https://example.com/mcp" },
  }, base)).rejects.toThrow(McpStorageError);
  expect(await readFile(mcpRegistryPath(base), "utf8")).toBe(corruptReg);

  // Restore valid registry and corrupt credentials file instead.
  await writeFile(mcpRegistryPath(base), JSON.stringify(regAfterFail), "utf8");
  const corruptCreds = '{"schemaVersion": 99}';
  await writeFile(mcpCredentialsPath(base), corruptCreds, { encoding: "utf8", mode: 0o600 });
  await expect(loadMcpCredentials(base)).rejects.toThrow(McpStorageError);
  expect(await readFile(mcpCredentialsPath(base), "utf8")).toBe(corruptCreds);
});

it("never steals locks from active writers and recovers crash-consistently after SIGKILL between dual-file writes", async () => {
  const base = await mkdtemp(join(tmpdir(), "pace-mcp-crash-"));
  dirs.push(base);
  const execFileAsync = promisify(execFile);
  const tsxBin = resolve("node_modules/.bin/tsx");
  const regModule = resolve("src/core/mcp/index.ts");

  // 1. Live writer holds `.mcp.lock` for 350ms; a concurrent writer MUST wait rather than steal the lock.
  const orderLog = join(base, "lock-order.log");
  let notifyLocked!: () => void;
  const childLocked = new Promise<void>(res => { notifyLocked = res; });
  const { spawn } = await import("node:child_process");
  const { appendFile } = await import("node:fs/promises");
  const slowProc = spawn(tsxBin, [
    "-e",
    `import { appendFile } from "node:fs/promises";
     import { withMcpLock } from ${JSON.stringify(regModule)};
     withMcpLock(${JSON.stringify(base)}, async () => {
       await appendFile(${JSON.stringify(orderLog)}, "slow:enter\\n");
       console.log("LOCKED");
       await new Promise(r => setTimeout(r, 350));
       await appendFile(${JSON.stringify(orderLog)}, "slow:exit\\n");
     }).then(() => process.exit(0))
       .catch(e => { console.error(e); process.exit(1); });`,
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let slowStderr = "";
  slowProc.stdout.on("data", (chunk: Buffer) => {
    if (chunk.toString().includes("LOCKED")) notifyLocked();
  });
  slowProc.stderr.on("data", (chunk: Buffer) => { slowStderr += chunk.toString(); });
  const slowChild = new Promise<void>((res, rej) => {
    slowProc.on("exit", code => {
      if (code === 0) res();
      else rej(new Error(`slow child exited ${code}: ${slowStderr}`));
    });
  });

  // Start concurrent writer only once slowProc actually owns `.mcp.lock`.
  await childLocked;
  const fastWriter = withMcpLock(base, async () => {
    await appendFile(orderLog, "fast:enter\n");
    await appendFile(orderLog, "fast:exit\n");
  });
  await Promise.all([slowChild, fastWriter]);
  const lines = (await readFile(orderLog, "utf8")).trim().split("\n");
  expect(lines).toEqual(["slow:enter", "slow:exit", "fast:enter", "fast:exit"]);

  // 2. Simulate process interruption (SIGKILL) halfway through a dual-file write (after credentials updated, before registry updated).
  const initialReg = await loadMcpRegistry(base);
  const serverB = {
    id: "crash-srv-id",
    name: "crash-srv",
    enabled: true,
    scope: "global" as const,
    transport: { type: "stdio" as const, command: "/usr/bin/node", args: ["crash.mjs"], envKeys: ["CRASH_SEC"] },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const committedReg = JSON.stringify({ schemaVersion: 1, servers: [...initialReg.servers, serverB] }, null, 2) + "\n";
  const committedCreds = JSON.stringify({
    schemaVersion: 1,
    credentials: {
      [serverB.id]: {
        binding: { serverId: serverB.id, transportType: "stdio", endpoint: "/usr/bin/node" },
        envSecrets: { CRASH_SEC: "crash-secret-val" },
      },
    },
  }, null, 2) + "\n";
  // Write ONLY the committed WAL `.mcp-tx.json` and updated `mcp-credentials.json`, leaving `mcp.json` stale, plus a dead PID lock!
  await writeFile(join(base, ".mcp-tx.json"), JSON.stringify({ schemaVersion: 1, reg: committedReg, creds: committedCreds }), { encoding: "utf8", mode: 0o600 });
  await writeFile(mcpCredentialsPath(base), committedCreds, { encoding: "utf8", mode: 0o600 });
  await writeFile(join(base, ".mcp.lock"), JSON.stringify({ pid: 99999999, host: (await import("node:os")).hostname(), nonce: "dead-nonce" }), { encoding: "utf8", mode: 0o600 });

  // Concurrent readers & writers recover the dead lock + roll forward `.mcp-tx.json` cleanly without torn state!
  const [snapA, snapB, addedAfter] = await Promise.all([
    readConsistentMcpSnapshot(base),
    listMcpServerViews({ baseDir: base }),
    addMcpServer({ name: "post-crash", transport: { type: "http", url: "https://post.example.com/mcp" } }, base),
  ]);
  expect(addedAfter.name).toBe("post-crash");
  expect(snapA.registry.servers.some(s => s.name === "crash-srv")).toBe(true);
  expect(snapA.creds.credentials[serverB.id]?.envSecrets?.CRASH_SEC).toBe("crash-secret-val");
  expect(snapB.some(v => v.name === "crash-srv")).toBe(true);
  const finalReg = await loadMcpRegistry(base);
  expect(finalReg.servers.map(s => s.name).sort()).toEqual(["crash-srv", "post-crash"]);
});

it("preserves WAL journal when rollback or post-rename steps fail and recovers consistently across processes", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "pace-mcp-wal-fail-")));
  dirs.push(base);
  const txFile = join(base, ".mcp-tx.json");
  const regFile = mcpRegistryPath(base);
  const credFile = mcpCredentialsPath(base);
  const { writeFile: rawWrite } = await import("node:fs/promises");
  const execFileAsync = promisify(execFile);
  const tsxBin = resolve("node_modules/.bin/tsx");
  const regModule = resolve("src/core/mcp/index.ts");

  await addMcpServer({
    name: "seed-srv",
    transport: { type: "stdio", command: "/usr/bin/node", args: ["seed.mjs"] },
    envSecrets: { SEED_KEY: "seed-secret" },
  }, base);

  // 1. Both registry write AND credential rollback fail -> MUST preserve `.mcp-tx.json` WAL!
  let credWrites = 0;
  setMcpWriteHookForTesting(async (filePath, content, mode, onCommitted) => {
    if (filePath === credFile) {
      credWrites++;
      if (credWrites === 2) {
        throw new Error("Simulated EIO during credential rollback");
      }
      await rawWrite(filePath, content, { encoding: "utf8", mode });
      onCommitted?.();
      return;
    }
    if (filePath === regFile) {
      throw new Error("Simulated ENOSPC before registry rename");
    }
    await rawWrite(filePath, content, { encoding: "utf8", mode });
    onCommitted?.();
  });

  await expect(addMcpServer({
    name: "wal-rollback-fail",
    transport: { type: "http", url: "https://wal-rollback.example.com/mcp" },
    headers: { Authorization: "Bearer wal-secret-1" },
  }, base)).rejects.toThrow(/Simulated ENOSPC/);
  setMcpWriteHookForTesting(undefined);

  // WAL MUST still exist so the torn cred/reg state rolls forward instead of being lost!
  expect(existsSync(txFile)).toBe(true);
  // Cross-process reader recovers `.mcp-tx.json` cleanly and aligns both files.
  const { stdout: recoveredOut } = await execFileAsync(tsxBin, [
    "-e",
    `import { readConsistentMcpSnapshot } from ${JSON.stringify(regModule)};
     readConsistentMcpSnapshot(${JSON.stringify(base)}).then(snap => {
       console.log(JSON.stringify({ names: snap.registry.servers.map(s => s.name), creds: Object.keys(snap.creds.credentials).length }));
     }).catch(e => { console.error(e); process.exit(1); });`,
  ], { timeout: 15_000 });
  const recovered = JSON.parse(recoveredOut.trim()) as { names: string[]; creds: number };
  expect(recovered.names).toContain("wal-rollback-fail");
  expect(recovered.creds).toBe(2);
  expect(existsSync(txFile)).toBe(false);

  // 2. Post-rename failure AFTER regPath has already been renamed on disk:
  //    MUST NOT roll back credPath alone and MUST preserve WAL until verified!
  setMcpWriteHookForTesting(async (filePath, content, mode, onCommitted) => {
    await rawWrite(filePath, content, { encoding: "utf8", mode });
    onCommitted?.();
    if (filePath === regFile) {
      throw new Error("Simulated post-rename EPERM on mcp.json");
    }
  });
  await expect(addMcpServer({
    name: "post-rename-reg",
    transport: { type: "http", url: "https://post-rename-reg.example.com/mcp" },
    headers: { Authorization: "Bearer post-reg-secret" },
  }, base)).rejects.toThrow(/post-rename EPERM/);
  setMcpWriteHookForTesting(undefined);

  expect(existsSync(txFile)).toBe(true);
  // Neither file was split-brained: both files match `post-rename-reg`, and next snapshot cleans WAL cleanly.
  const postRenameSnap = await readConsistentMcpSnapshot(base);
  expect(postRenameSnap.registry.servers.some(s => s.name === "post-rename-reg")).toBe(true);
  const postRec = postRenameSnap.registry.servers.find(s => s.name === "post-rename-reg")!;
  expect(postRenameSnap.creds.credentials[postRec.id]?.headers?.Authorization).toBe("Bearer post-reg-secret");
  expect(existsSync(txFile)).toBe(false);

  // 3. Post-rename failure on credPath BEFORE regPath: rollback failure preserves WAL, rollback success cleans WAL.
  const baselineReg = await readFile(regFile, "utf8");
  const baselineCreds = await readFile(credFile, "utf8");
  let phase = 0;
  setMcpWriteHookForTesting(async (filePath, content, mode, onCommitted) => {
    if (filePath === credFile) {
      phase++;
      if (phase === 1) {
        await rawWrite(filePath, content, { encoding: "utf8", mode });
        onCommitted?.();
        throw new Error("Simulated post-rename chmod failure on mcp-credentials.json");
      }
      // Second call is the rollback write: let it succeed cleanly!
      await rawWrite(filePath, content, { encoding: "utf8", mode });
      onCommitted?.();
      return;
    }
    await rawWrite(filePath, content, { encoding: "utf8", mode });
    onCommitted?.();
  });
  await expect(addMcpServer({
    name: "post-rename-cred-clean-rollback",
    transport: { type: "http", url: "https://cred-rollback.example.com/mcp" },
    headers: { Authorization: "Bearer cred-rollback-secret" },
  }, base)).rejects.toThrow(/post-rename chmod failure/);
  setMcpWriteHookForTesting(undefined);

  expect(existsSync(txFile)).toBe(false);
  expect(await readFile(regFile, "utf8")).toBe(baselineReg);
  expect(await readFile(credFile, "utf8")).toBe(baselineCreds);

  // 4. WAL recovery MUST fail closed if `.mcp-tx.json` removal fails — blocking all subsequent mutations & reads!
  setMcpTxUnlinkHookForTesting(async () => {
    throw new Error("Simulated EPERM unlinking .mcp-tx.json");
  });
  await expect(addMcpServer({
    name: "wal-unlink-stuck",
    transport: { type: "http", url: "https://wal-unlink.example.com/mcp" },
    headers: { Authorization: "Bearer wal-unlink-sec" },
  }, base)).rejects.toThrow(McpStorageError);
  expect(existsSync(txFile)).toBe(true);

  // Subsequent mutations AND reads MUST fail closed while the stale journal remains on disk!
  await expect(addMcpServer({
    name: "must-block-while-wal-stuck",
    transport: { type: "stdio", command: "/usr/bin/node", args: [] },
  }, base)).rejects.toThrow(McpStorageError);
  await expect(readConsistentMcpSnapshot(base)).rejects.toThrow(McpStorageError);
  expect((await readFile(regFile, "utf8"))).not.toContain("must-block-while-wal-stuck");

  // Once journal removal succeeds again, recovery cleans `.mcp-tx.json` and mutations resume safely.
  setMcpTxUnlinkHookForTesting(undefined);
  const recoveredSnap = await readConsistentMcpSnapshot(base);
  expect(recoveredSnap.registry.servers.some(s => s.name === "wal-unlink-stuck")).toBe(true);
  expect(existsSync(txFile)).toBe(false);
  const afterRecoveryAdded = await addMcpServer({
    name: "allowed-after-wal-cleared",
    transport: { type: "stdio", command: "/usr/bin/node", args: [] },
  }, base);
  expect(afterRecoveryAdded.name).toBe("allowed-after-wal-cleared");

  // 5. Post-rollback WAL unlink failure MUST also fail closed and block subsequent mutations until cleaned!
  let failOnceOnReg = true;
  setMcpWriteHookForTesting(async (filePath, content, mode, onCommitted) => {
    if (filePath === regFile && failOnceOnReg) {
      failOnceOnReg = false;
      throw new Error("Simulated EIO before registry rename");
    }
    await rawWrite(filePath, content, { encoding: "utf8", mode });
    onCommitted?.();
  });
  setMcpTxUnlinkHookForTesting(async () => {
    throw new Error("Simulated EROFS removing WAL after rollback");
  });
  await expect(addMcpServer({
    name: "rollback-unlink-fail",
    transport: { type: "http", url: "https://rb-unlink.example.com/mcp" },
    headers: { Authorization: "Bearer rb-unlink-sec" },
  }, base)).rejects.toThrow(McpStorageError);
  setMcpWriteHookForTesting(undefined);
  expect(existsSync(txFile)).toBe(true);
  await expect(addMcpServer({
    name: "blocked-by-rollback-wal",
    transport: { type: "stdio", command: "/usr/bin/node", args: [] },
  }, base)).rejects.toThrow(McpStorageError);
  setMcpTxUnlinkHookForTesting(undefined);
  await loadMcpRegistry(base);
  expect(existsSync(txFile)).toBe(false);
});

it("auto-discovers Codex and AGY native configs non-destructively, merges identical servers, isolates collisions, and respects user edits/disabled states", async () => {
  const base = await mkdtemp(join(tmpdir(), "pace-mcp-disc-"));
  const codexHome = await mkdtemp(join(tmpdir(), "pace-codex-home-"));
  const agyHome = await mkdtemp(join(tmpdir(), "pace-agy-home-"));
  dirs.push(base, codexHome, agyHome);

  const originalToml = [
    'model = "gpt-6.1-sol"',
    "",
    "[mcp_servers.argent]",
    'command = "/usr/local/bin/argent"',
    'args = ["--stdio", "hello world"]',
    'cwd = "/custom/dir"',
    'enabled_tools = ["screenshot"]',
    "[mcp_servers.argent.env]",
    'ARGENT_TOKEN = "from-toml-env"',
    "",
    "[mcp_servers.github]",
    'url = "https://api.githubcopilot.com/mcp"',
    'bearer_token_env_var = "GITHUB_MCP_TOKEN"',
    'enabled = false',
    "",
    "[mcp_servers.public_docs]",
    'url = "https://docs.example.com/mcp"',
    "",
    "[mcp_servers.oauth_scoped]",
    'url = "https://oauth.example.com/mcp"',
    'scopes = ["read", "write"]',
    "",
    "[mcp_servers.pace_memory]",
    'url = "http://127.0.0.1:1234/mcp"',
    "",
  ].join("\n");
  const codexPath = join(codexHome, "config.toml");
  await writeFile(codexPath, originalToml, "utf8");

  // Fake Codex OAuth credentials file must NEVER be copied into Pace!
  await writeFile(join(codexHome, ".credentials.json"), JSON.stringify({
    mcp_oauth: {
      oauth_scoped: { server_name: "oauth_scoped", access_token: "foreign-oauth-secret-999" },
    },
  }), "utf8");

  // AGY global config: identical `argent`, colliding unrelated `public_docs`, AGY-only `trello`, unsupported `broken`.
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(agyHome, "config"), { recursive: true });
  const agyConfigPath = join(agyHome, "config", "mcp_config.json");
  const originalAgyConfig = JSON.stringify({
    mcpServers: {
      argent: { command: "/usr/local/bin/argent", args: ["--stdio", "hello world"], env: { ARGENT_TOKEN: "from-toml-env" }, trust: true },
      public_docs: { serverUrl: "https://agy-docs.example.com/mcp" },
      trello: { serverUrl: "https://trello.example.com/mcp", oauth: { token: "foreign-agy-token" } },
      broken: { args: ["--no-command"] },
    },
  }, null, 2);
  await writeFile(agyConfigPath, originalAgyConfig, "utf8");

  // Duplicate AGY definition in settings.json must NOT duplicate `argent`.
  const agySettingsPath = join(agyHome, "settings.json");
  const originalAgySettings = JSON.stringify({
    mcpServers: {
      argent: { command: "/usr/local/bin/argent", args: ["--stdio", "hello world"], env: { ARGENT_TOKEN: "from-toml-env" }, trust: true },
    },
  }, null, 2);
  await writeFile(agySettingsPath, originalAgySettings, "utf8");

  // Pure parsers keep literal args and flag unsupported options explicitly.
  const parsedCodex = parseCodexMcpToml(originalToml);
  expect(parsedCodex.entries.find(e => e.name === "argent")?.unsupportedOptions).toEqual(["cwd", "enabled_tools"]);
  expect(parsedCodex.entries.find(e => e.name === "public_docs")?.requiresReauth).toBeUndefined();
  expect(parsedCodex.entries.find(e => e.name === "oauth_scoped")?.requiresReauth).toBe(true);
  const parsedAgy = parseAgyMcpJson(originalAgyConfig, agyConfigPath);
  expect(parsedAgy.entries.map(e => e.name).sort()).toEqual(["argent", "public_docs", "trello"]);
  expect(parsedAgy.entries.find(e => e.name === "trello")?.requiresReauth).toBe(true);
  expect(parsedAgy.warnings.some(w => w.includes("broken"))).toBe(true);

  // Existing Pace-owned server must NOT be narrowed or overwritten by discovery.
  await addMcpServer({
    name: "pace_custom",
    transport: { type: "http", url: "https://custom.example.com/mcp" },
  }, base);

  // First auto-discovery registers Codex + AGY entries into Pace's empty/existing registry.
  const first = await discoverAndSyncNativeMcpServers({ baseDir: base, codexHome, agyHome });
  expect(first.added.sort()).toEqual(["argent", "github", "oauth_scoped", "public_docs", "public_docs-agy", "trello"]);
  expect(first.merged).toEqual(["argent", "argent"]);
  expect(first.skippedReserved).toEqual(["pace_memory"]);
  expect(first.needsReauth.sort()).toEqual(["oauth_scoped", "trello"]);
  expect(first.warnings.some(w => w.includes("public_docs") && w.includes("public_docs-agy"))).toBe(true);

  // Foreign OAuth tokens were NEVER copied into Pace storage.
  const credsText = await readFile(mcpCredentialsPath(base), "utf8");
  expect(credsText).not.toContain("foreign-oauth-secret-999");
  expect(credsText).not.toContain("foreign-agy-token");

  // Native files are completely untouched.
  expect(await readFile(codexPath, "utf8")).toBe(originalToml);
  expect(await readFile(agyConfigPath, "utf8")).toBe(originalAgyConfig);
  expect(await readFile(agySettingsPath, "utf8")).toBe(originalAgySettings);

  // Verify preserved agent scopes, disabled state, merged identical server, and collision isolation.
  const views = await listMcpServerViews({ baseDir: base, capabilitiesByAgent: NEGOTIATED_CAPS, env: { GITHUB_MCP_TOKEN: "ghp_test" } });
  expect(views.find(v => v.name === "pace_custom")?.agents).toBeUndefined();
  expect(views.find(v => v.name === "argent")?.agents?.sort()).toEqual(["agy", "codex"]);
  expect(views.find(v => v.name === "github")).toMatchObject({ enabled: false, agents: ["codex"], authStatus: "env_configured" });
  expect(views.find(v => v.name === "public_docs")).toMatchObject({ agents: ["codex"], authStatus: "not_required" });
  expect(views.find(v => v.name === "public_docs-agy")).toMatchObject({ agents: ["agy"], authStatus: "not_required" });
  expect(views.find(v => v.name === "public_docs-agy")?.sources?.[0]?.nativeName).toBe("public_docs");
  expect(views.find(v => v.name === "oauth_scoped")?.authStatus).toBe("auth_required");
  expect(views.find(v => v.name === "trello")?.authStatus).toBe("auth_required");
  expect(views.every(v => v.owner === "pace")).toBe(true);

  // User edits (`argent` restricted to Codex only, `public_docs` disabled) must survive repeated discovery & restart.
  await updateMcpServer("argent", { agents: ["codex"] }, base);
  await updateMcpServer("public_docs", { enabled: false }, base);
  const beforeReg = await readFile(mcpRegistryPath(base), "utf8");
  const second = await discoverAndSyncNativeMcpServers({ baseDir: base, codexHome, agyHome });
  expect(second.added).toEqual([]);
  expect(second.merged).toEqual([]);
  // No unnecessary write when nothing changed.
  expect(await readFile(mcpRegistryPath(base), "utf8")).toBe(beforeReg);
  expect((await getMcpServer("argent", base))?.agents).toEqual(["codex"]);
  expect((await getMcpServer("public_docs", base))?.enabled).toBe(false);
  expect((await getMcpServer("github", base))?.enabled).toBe(false);

  // Corrupt AGY config emits a concise warning without breaking Codex discovery.
  await writeFile(agySettingsPath, "{ invalid json", "utf8");
  const third = await discoverAndSyncNativeMcpServers({ baseDir: base, codexHome, agyHome });
  expect(third.warnings.some(w => w.includes("settings.json"))).toBe(true);
  // Non-blocking per-server unsupported options & OAuth notices stay attached to provenance instead of spamming global warnings.
  expect(first.warnings.some(w => w.includes("unsupported option"))).toBe(false);
  expect(first.warnings.some(w => w.includes("were not copied"))).toBe(false);
  expect(summarizeMcpOptions(["tools.a", "tools.b", "tools.c", "cwd", "cwd"])).toEqual(["cwd", "tools.* (3 entries)"]);
  // Duplicate warnings are deduplicated.
  expect(new Set(third.warnings).size).toBe(third.warnings.length);
});

it("separates read-only discovery from consent, remembers decisions, detects changes/expansions/removals, and never re-prompts unchanged entries", async () => {
  const { adoptDiscoveredMcpCandidates, inspectNativeMcpDiscovery, recordMcpDiscoveryDecisions } = await import("../src/core/mcp/index.js");
  const { mkdir } = await import("node:fs/promises");
  const base = await mkdtemp(join(tmpdir(), "pace-mcp-consent-"));
  const codexHome = await mkdtemp(join(tmpdir(), "pace-consent-codex-"));
  const agyHome = await mkdtemp(join(tmpdir(), "pace-consent-agy-"));
  dirs.push(base, codexHome, agyHome);

  await writeFile(join(codexHome, "config.toml"), [
    "[mcp_servers.argent]",
    'command = "/usr/local/bin/argent"',
    'args = ["--stdio"]',
    "",
    "[mcp_servers.Figma]",
    'url = "https://mcp.figma.com/mcp"',
    'scopes = ["read"]',
  ].join("\n"), "utf8");
  await writeFile(join(codexHome, ".credentials.json"), JSON.stringify({
    mcp_oauth: { Figma: { server_name: "Figma", access_token: "never-copy-me" } },
  }), "utf8");

  // 1. Empty registry: discovery is strictly read-only.
  const scan1 = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  expect((await loadMcpRegistry(base)).servers).toEqual([]);
  expect(scan1.pendingConsent.map(c => c.name).sort()).toEqual(["Figma", "argent"]);
  expect(scan1.views.every(v => v.ownership === "native")).toBe(true);

  // 2. Adopt `argent`, keep `Figma` native-only.
  const argentCandidate = scan1.pendingConsent.find(c => c.name === "argent")!;
  const figmaCandidate = scan1.pendingConsent.find(c => c.name === "Figma")!;
  await adoptDiscoveredMcpCandidates([argentCandidate], base);
  await recordMcpDiscoveryDecisions([figmaCandidate], "native_only", base);

  // Restart / repeat refresh: zero pending prompts, `argent` is both (native takes precedence), `Figma` stays native-only.
  const scan2 = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  expect(scan2.pendingConsent).toEqual([]);
  expect(scan2.views.find(v => v.name === "argent")?.ownership).toBe("both");
  expect(scan2.views.find(v => v.name === "Figma")?.ownership).toBe("native");
  expect(scan2.views.find(v => v.name === "Figma")?.consentStatus).toBe("native_only");

  // 3. Adding `argent` to AGY requests explicit expanded-agent approval without auto-broadening `agents`.
  await mkdir(join(agyHome, "config"), { recursive: true });
  await writeFile(join(agyHome, "config", "mcp_config.json"), JSON.stringify({
    mcpServers: { argent: { command: "/usr/local/bin/argent", args: ["--stdio"] } },
  }), "utf8");
  const scan3 = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  expect(scan3.pendingConsent).toHaveLength(1);
  expect(scan3.pendingConsent[0]).toMatchObject({ name: "argent", kind: "expanded_agents", newAgents: ["agy"] });
  expect((await getMcpServer("argent", base))?.agents).toEqual(["codex"]);

  // Approve expanded agent -> `argent` now covers codex + agy; repeat scan has zero prompts.
  await adoptDiscoveredMcpCandidates(scan3.pendingConsent, base);
  expect((await getMcpServer("argent", base))?.agents?.sort()).toEqual(["agy", "codex"]);
  expect((await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome })).pendingConsent).toEqual([]);

  // 3b. Adding a security-relevant native option (`trust: true`) triggers re-consent without overwriting Pace's copy.
  await writeFile(join(agyHome, "config", "mcp_config.json"), JSON.stringify({
    mcpServers: { argent: { command: "/usr/local/bin/argent", args: ["--stdio"], trust: true } },
  }), "utf8");
  const scan3b = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  expect(scan3b.pendingConsent).toHaveLength(1);
  expect(scan3b.pendingConsent[0]).toMatchObject({ name: "argent", kind: "changed", securityChange: true });
  await adoptDiscoveredMcpCandidates(scan3b.pendingConsent, base);
  expect((await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome })).pendingConsent).toEqual([]);

  // 4. Materially changing Codex's command while AGY stays on the original command triggers divergence
  // (independent copy candidate), NOT an overwrite of AGY's shared record!
  await writeFile(join(codexHome, "config.toml"), [
    "[mcp_servers.argent]",
    'command = "/opt/new/argent"',
    'args = ["--stdio"]',
  ].join("\n"), "utf8");
  const scan4 = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  expect(scan4.pendingConsent.some(c => c.name === "argent" && c.divergedFromServerId && c.securityChange)).toBe(true);
  expect((await getMcpServer("argent", base))?.transport).toMatchObject({ command: "/usr/local/bin/argent" });

  // 5. Removing native config marks `nativeChange: "removed"` while preserving Pace copy!
  await writeFile(join(codexHome, "config.toml"), "", "utf8");
  await writeFile(join(agyHome, "config", "mcp_config.json"), JSON.stringify({ mcpServers: {} }), "utf8");
  const scan5 = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  expect(scan5.views.find(v => v.name === "argent")).toMatchObject({ ownership: "pace", nativeChange: "removed" });
  expect(existsSync(mcpCredentialsPath(base))).toBe(false);
});

it("handles shared MCP divergence without overwriting the other agent, persists Keep native-only on changes/expansions, and detects security value changes without exposing secrets", async () => {
  const { adoptDiscoveredMcpCandidates, inspectNativeMcpDiscovery, recordMcpDiscoveryDecisions } = await import("../src/core/mcp/index.js");
  const { mkdir } = await import("node:fs/promises");
  const base = await mkdtemp(join(tmpdir(), "pace-mcp-diverge-"));
  const codexHome = await mkdtemp(join(tmpdir(), "pace-div-codex-"));
  const agyHome = await mkdtemp(join(tmpdir(), "pace-div-agy-"));
  dirs.push(base, codexHome, agyHome);
  await mkdir(join(agyHome, "config"), { recursive: true });

  const codexPath = join(codexHome, "config.toml");
  const agyPath = join(agyHome, "config", "mcp_config.json");

  // 1. Both agents initially share identical HTTP server `shared` (no asymmetric credentials).
  const codexShared = [
    "[mcp_servers.shared]",
    'url = "https://shared-a.example.com/mcp"',
    'cwd = "/safe/dir"',
    "[mcp_servers.shared.tools.read]",
    'approval_mode = "prompt"',
  ].join("\n");
  const agyShared = JSON.stringify({
    mcpServers: { shared: { serverUrl: "https://shared-a.example.com/mcp" } },
  });
  await writeFile(codexPath, codexShared, "utf8");
  await writeFile(agyPath, agyShared, "utf8");

  const initialScan = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  expect(initialScan.pendingConsent).toHaveLength(1);
  await adoptDiscoveredMcpCandidates(initialScan.pendingConsent, base);
  const sharedBefore = (await getMcpServer("shared", base))!;
  expect(sharedBefore.agents?.sort()).toEqual(["agy", "codex"]);

  // Give Pace its own bound OAuth token on `shared` to confirm credential isolation across divergence.
  await setMcpServerCredentials("shared", {
    oauthTokens: { access_token: "pace-shared-tok-a", token_type: "Bearer" },
  }, base, { expectedBinding: mcpCredentialBinding(sharedBefore) });

  // 2. Codex diverges to a different endpoint while AGY remains on shared-a.
  const codexDiverged = [
    "[mcp_servers.shared]",
    'url = "https://shared-b.example.com/mcp"',
  ].join("\n");
  await writeFile(codexPath, codexDiverged, "utf8");
  const divScan = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  // Only Codex's diverged entry prompts; untouched AGY must NOT trigger a spurious re-prompt.
  expect(divScan.pendingConsent).toHaveLength(1);
  const divCandidate = divScan.pendingConsent[0]!;
  expect(divCandidate).toMatchObject({
    name: "shared",
    kind: "new",
    divergedFromServerId: sharedBefore.id,
    agents: ["codex"],
    transport: { type: "http", url: "https://shared-b.example.com/mcp" },
  });
  expect(divCandidate.existingServerId).toBeUndefined();

  // Declining the diverged entry ("Keep native configuration only") persists across repeated scans.
  await recordMcpDiscoveryDecisions([divCandidate], "native_only", base);
  const afterDeclineDiv = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  expect(afterDeclineDiv.pendingConsent).toEqual([]);
  expect(await getMcpServer("shared", base)).toMatchObject({
    transport: { url: "https://shared-a.example.com/mcp" },
  });

  // Approving Codex's diverged entry later creates an independent copy without overwriting AGY or copying credentials.
  await adoptDiscoveredMcpCandidates([divCandidate], base);
  const afterAdoptDiv = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  expect(afterAdoptDiv.pendingConsent).toEqual([]);
  const agyRecord = (await getMcpServer("shared", base))!;
  const codexRecord = (await getMcpServer("shared-codex", base))!;
  expect(agyRecord.transport).toMatchObject({ url: "https://shared-a.example.com/mcp" });
  expect(agyRecord.agents).toEqual(["agy"]);
  expect(codexRecord.transport).toMatchObject({ url: "https://shared-b.example.com/mcp" });
  expect(codexRecord.agents).toEqual(["codex"]);
  expect(codexRecord.sources?.[0]?.nativeName).toBe("shared");
  const credsAfterDiv = await loadMcpCredentials(base);
  expect(credsAfterDiv.credentials[agyRecord.id]?.oauthTokens?.access_token).toBe("pace-shared-tok-a");
  expect(credsAfterDiv.credentials[codexRecord.id]?.oauthTokens).toBeUndefined();

  // 3. Declining `expanded_agents` ("Keep native configuration only") survives repeated scans/restarts.
  const soloCodex = [
    "[mcp_servers.solo]",
    'url = "https://solo.example.com/mcp"',
    'cwd = "/safe/solo"',
    "[mcp_servers.solo.tools.read]",
    'approval_mode = "prompt"',
  ].join("\n");
  await writeFile(codexPath, soloCodex, "utf8");
  const soloInit = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  await adoptDiscoveredMcpCandidates(soloInit.pendingConsent.filter(c => c.name === "solo"), base);
  await writeFile(agyPath, JSON.stringify({
    mcpServers: {
      shared: { serverUrl: "https://shared-a.example.com/mcp" },
      solo: { serverUrl: "https://solo.example.com/mcp" },
    },
  }), "utf8");
  const soloExpanded = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  const expCandidate = soloExpanded.pendingConsent.find(c => c.name === "solo" && c.kind === "expanded_agents")!;
  expect(expCandidate).toBeDefined();
  await recordMcpDiscoveryDecisions([expCandidate], "native_only", base);
  const soloAfterDeclineExp = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  expect(soloAfterDeclineExp.pendingConsent.filter(c => c.name === "solo")).toEqual([]);
  expect(soloAfterDeclineExp.views.find(v => v.name === "solo")).toMatchObject({
    nativeChange: "expanded_agents",
    consentStatus: "native_only",
    agents: ["codex"],
  });

  // 4. Security-relevant VALUE change (`approval_mode = "prompt"` -> `"approve"`, `cwd` change) triggers renewed consent without exposing raw values/secrets!
  const soloSecurityChanged = [
    "[mcp_servers.solo]",
    'url = "https://solo.example.com/mcp"',
    'cwd = "/unsafe/secret-dir-xyz"',
    "[mcp_servers.solo.tools.read]",
    'approval_mode = "approve"',
  ].join("\n");
  await writeFile(codexPath, soloSecurityChanged, "utf8");
  const soloSecScan = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  const secCandidate = soloSecScan.pendingConsent.find(c => c.name === "solo")!;
  expect(secCandidate).toMatchObject({ kind: "changed", securityChange: true });

  // Declining that changed entry persists across restarts without nagging again.
  await recordMcpDiscoveryDecisions([secCandidate], "native_only", base);
  expect((await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome })).pendingConsent.filter(c => c.name === "solo")).toEqual([]);

  // Raw option values and native secrets must never appear in `mcp.json` or candidate summaries.
  const persistedReg = await readFile(mcpRegistryPath(base), "utf8");
  expect(persistedReg).not.toContain("/unsafe/secret-dir-xyz");
  expect(persistedReg).not.toContain("codex-env-secret-111");
  expect(JSON.stringify(secCandidate)).not.toContain("/unsafe/secret-dir-xyz");

  // 5. Single-owner endpoint change invalidates old credentials AND bumps credentialRevision even without new secrets.
  const codexRecordBefore = (await getMcpServer("shared-codex", base))!;
  await setMcpServerCredentials("shared-codex", {
    oauthTokens: { access_token: "old-codex-tok", token_type: "Bearer" },
  }, base, { expectedBinding: mcpCredentialBinding(codexRecordBefore) });
  const revBefore = (await getMcpServer("shared-codex", base))!.credentialRevision ?? 0;
  await writeFile(codexPath, [
    "[mcp_servers.shared]",
    'url = "https://shared-c.example.com/mcp"',
    "",
    soloSecurityChanged,
  ].join("\n"), "utf8");
  const codexMoved = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  const movedCandidate = codexMoved.pendingConsent.find(c => c.existingServerId === codexRecordBefore.id)!;
  expect(movedCandidate).toMatchObject({ kind: "changed", securityChange: true });
  await adoptDiscoveredMcpCandidates([movedCandidate], base);
  const codexRecordAfter = (await getMcpServer("shared-codex", base))!;
  expect(codexRecordAfter.transport).toMatchObject({ url: "https://shared-c.example.com/mcp" });
  expect(codexRecordAfter.credentialRevision).toBeGreaterThan(revBefore);
  expect(codexRecordAfter.requiresReauth).toBe(true);
  expect((await loadMcpCredentials(base)).credentials[codexRecordAfter.id]).toBeUndefined();

  // Native configs remained untouched throughout.
  expect(await readFile(codexPath, "utf8")).toContain("https://shared-c.example.com/mcp");
  expect(await readFile(agyPath, "utf8")).toContain("https://shared-a.example.com/mcp");
});

it("isolates credentials between Codex and AGY when transports match with different env, headers, or auth", async () => {
  const { adoptDiscoveredMcpCandidates, inspectNativeMcpDiscovery, recordMcpDiscoveryDecisions, syncDiscoveredMcpServers } = await import("../src/core/mcp/index.js");
  const { mkdir } = await import("node:fs/promises");
  const base = await mkdtemp(join(tmpdir(), "pace-mcp-cred-iso-"));
  const codexHome = await mkdtemp(join(tmpdir(), "pace-iso-codex-"));
  const agyHome = await mkdtemp(join(tmpdir(), "pace-iso-agy-"));
  dirs.push(base, codexHome, agyHome);
  await mkdir(join(agyHome, "config"), { recursive: true });

  await writeFile(join(codexHome, "config.toml"), [
    "[mcp_servers.api]",
    'url = "https://same-api.example.com/mcp"',
    "[mcp_servers.api.http_headers]",
    'Authorization = "Bearer codex-only-header-token"',
    "",
    "[mcp_servers.runner]",
    'command = "/usr/bin/node"',
    'args = ["/opt/shared/mcp.js"]',
    "[mcp_servers.runner.env]",
    'SERVICE_TOKEN = "codex-only-env-token"',
    "",
    "[mcp_servers.authmode]",
    'url = "https://same-auth.example.com/mcp"',
    'bearer_token_env_var = "CODEX_API_TOKEN"',
  ].join("\n"), "utf8");

  await writeFile(join(agyHome, "config", "mcp_config.json"), JSON.stringify({
    mcpServers: {
      api: {
        serverUrl: "https://same-api.example.com/mcp",
        headers: { Authorization: "Bearer agy-only-header-token" },
      },
      runner: {
        command: "/usr/bin/node",
        args: ["/opt/shared/mcp.js"],
        env: { SERVICE_TOKEN: "agy-only-env-token" },
      },
      authmode: {
        serverUrl: "https://same-auth.example.com/mcp",
        oauth: { scopes: ["read"] },
      },
    },
  }, null, 2), "utf8");

  const scan = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  // Must produce 6 distinct groups (2 per server name) with unique keys — zero merging or overwriting.
  expect(scan.pendingConsent).toHaveLength(6);
  expect(new Set(scan.pendingConsent.map(c => c.key)).size).toBe(6);

  const codexApi = scan.pendingConsent.find(c => c.name === "api" && c.agents.includes("codex"))!;
  const agyApi = scan.pendingConsent.find(c => c.name === "api" && c.agents.includes("agy"))!;
  expect(codexApi.agents).toEqual(["codex"]);
  expect(agyApi.agents).toEqual(["agy"]);
  expect(codexApi.headers).toEqual({ Authorization: "Bearer codex-only-header-token" });
  expect(agyApi.headers).toEqual({ Authorization: "Bearer agy-only-header-token" });

  // Adopt Codex entries and decline AGY entries independently.
  const codexCandidates = scan.pendingConsent.filter(c => c.agents.includes("codex"));
  const agyCandidates = scan.pendingConsent.filter(c => c.agents.includes("agy"));
  await adoptDiscoveredMcpCandidates(codexCandidates, base);
  await recordMcpDiscoveryDecisions(agyCandidates, "native_only", base);

  const afterSplitDecision = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  expect(afterSplitDecision.pendingConsent).toEqual([]);
  expect(afterSplitDecision.views.filter(v => v.ownership === "native" && v.consentStatus === "native_only")).toHaveLength(3);

  // Adopting AGY entries creates separate records (`*-agy`) without overwriting Codex's credentials.
  await adoptDiscoveredMcpCandidates(agyCandidates, base);
  const creds = await loadMcpCredentials(base);
  const codexApiRec = (await getMcpServer("api", base))!;
  const agyApiRec = (await getMcpServer("api-agy", base))!;
  const codexRunnerRec = (await getMcpServer("runner", base))!;
  const agyRunnerRec = (await getMcpServer("runner-agy", base))!;
  expect(codexApiRec.agents).toEqual(["codex"]);
  expect(agyApiRec.agents).toEqual(["agy"]);
  expect(agyApiRec.sources?.[0]?.nativeName).toBe("api");
  expect(creds.credentials[codexApiRec.id]?.headers?.Authorization).toBe("Bearer codex-only-header-token");
  expect(creds.credentials[agyApiRec.id]?.headers?.Authorization).toBe("Bearer agy-only-header-token");
  expect(creds.credentials[codexRunnerRec.id]?.envSecrets?.SERVICE_TOKEN).toBe("codex-only-env-token");
  expect(creds.credentials[agyRunnerRec.id]?.envSecrets?.SERVICE_TOKEN).toBe("agy-only-env-token");
  expect((await getMcpServer("authmode", base))?.transport).toMatchObject({ bearerTokenEnvVar: "CODEX_API_TOKEN" });
  expect((await getMcpServer("authmode-agy", base))?.requiresReauth).toBe(true);

  // Repeat discovery remains silent and preserves independent ownership/credentials.
  expect((await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome })).pendingConsent).toEqual([]);

  // Legacy direct sync helper also refuses to merge identical transports with differing credentials.
  const legacyBase = await mkdtemp(join(tmpdir(), "pace-mcp-legacy-iso-"));
  dirs.push(legacyBase);
  const legacySync = await syncDiscoveredMcpServers([
    {
      agent: "codex",
      sourcePath: join(codexHome, "config.toml"),
      name: "shared-legacy",
      enabled: true,
      scope: "global",
      transport: { type: "stdio", command: "/usr/bin/node", args: ["srv.js"], envKeys: ["TOK"] },
      envSecrets: { TOK: "codex-val" },
    },
    {
      agent: "agy",
      sourcePath: join(agyHome, "config", "mcp_config.json"),
      name: "shared-legacy",
      enabled: true,
      scope: "global",
      transport: { type: "stdio", command: "/usr/bin/node", args: ["srv.js"], envKeys: ["TOK"] },
      envSecrets: { TOK: "agy-val" },
    },
    {
      agent: "agy",
      sourcePath: join(agyHome, "settings.json"),
      name: "shared-legacy",
      enabled: true,
      scope: "global",
      transport: { type: "stdio", command: "/usr/bin/node", args: ["srv.js"], envKeys: ["TOK"] },
      envSecrets: { TOK: "agy-val" },
    },
  ], legacyBase);
  expect(legacySync.added.sort()).toEqual(["shared-legacy", "shared-legacy-agy"]);
  expect(legacySync.merged).toEqual(["shared-legacy-agy"]);
});

it("binds STDIO credentials to command + args, invalidates on arg changes, and rejects stale writes across manual edits and native adoption", async () => {
  const { adoptDiscoveredMcpCandidates, canonicalMcpEndpoint, inspectNativeMcpDiscovery } = await import("../src/core/mcp/index.js");
  const base = await mkdtemp(join(tmpdir(), "pace-mcp-stdio-bind-"));
  const codexHome = await mkdtemp(join(tmpdir(), "pace-stdio-codex-"));
  const agyHome = await mkdtemp(join(tmpdir(), "pace-stdio-agy-"));
  dirs.push(base, codexHome, agyHome);

  expect(canonicalMcpEndpoint({ type: "stdio", command: "npx", args: ["-y", "server-a"] }))
    .not.toBe(canonicalMcpEndpoint({ type: "stdio", command: "npx", args: ["-y", "server-b"] }));
  expect(canonicalMcpEndpoint({ type: "stdio", command: "node", args: ["--a", "b"] }))
    .not.toBe(canonicalMcpEndpoint({ type: "stdio", command: "node", args: ["--a b"] }));
  expect(canonicalMcpEndpoint({ type: "stdio", command: "node", args: ["a", "b"] }))
    .not.toBe(canonicalMcpEndpoint({ type: "stdio", command: "node", args: ["b", "a"] }));

  // 1. Manual edit path (`updateMcpServer`): changing args invalidates bound envSecrets and bumps credentialRevision.
  const created = await addMcpServer({
    name: "stdio-tool",
    transport: { type: "stdio", command: "npx", args: ["-y", "server-a"] },
    envSecrets: { TOKEN: "server-a-secret" },
  }, base);
  const oldBinding = mcpCredentialBinding(created);
  const rev1 = created.credentialRevision ?? 0;

  const updated = await updateMcpServer("stdio-tool", {
    transport: { type: "stdio", command: "npx", args: ["-y", "server-b"] },
  }, base);
  expect(updated.credentialRevision).toBeGreaterThan(rev1);
  expect(updated.transport).toEqual({ type: "stdio", command: "npx", args: ["-y", "server-b"] });
  expect((await loadMcpCredentials(base)).credentials[created.id]).toBeUndefined();

  // Tampered/stale credential carrying old args binding must be rejected as incompatible.
  const fakeCreds = {
    schemaVersion: 1 as const,
    credentials: { [updated.id]: { binding: oldBinding, revision: rev1, envSecrets: { TOKEN: "leaked" } } },
  };
  expect(isCredentialCompatible(updated, fakeCreds.credentials[updated.id])).toBe(false);
  expect(resolveBoundCredential(updated, fakeCreds)).toEqual({ credential: undefined, incompatible: true });
  await expect(setMcpServerCredentials("stdio-tool", { envSecrets: { TOKEN: "stale" } }, base, {
    expectedBinding: oldBinding,
    expectedRevision: rev1,
  })).rejects.toThrow(McpStaleMutationError);

  // Even without stored secrets, changing args still bumps credentialRevision monotonically.
  const rev2 = updated.credentialRevision ?? 0;
  const updatedAgain = await updateMcpServer("stdio-tool", {
    transport: { type: "stdio", command: "npx", args: ["-y", "server-c"] },
  }, base);
  expect(updatedAgain.credentialRevision).toBeGreaterThan(rev2);

  // 2. Native adoption path: changing args invalidates old envSecrets and rejects stale writes.
  const codexPath = join(codexHome, "config.toml");
  await writeFile(codexPath, [
    "[mcp_servers.native_stdio]",
    'command = "npx"',
    'args = ["-y", "native-a"]',
    "[mcp_servers.native_stdio.env]",
    'API_KEY = "native-a-key"',
  ].join("\n"), "utf8");
  const initScan = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  await adoptDiscoveredMcpCandidates(initScan.pendingConsent, base);
  const nativeA = (await getMcpServer("native_stdio", base))!;
  const nativeABinding = mcpCredentialBinding(nativeA);
  const nativeARev = nativeA.credentialRevision ?? 0;

  // Change args with NO env secrets -> old secret deleted, revision bumped, stale write rejected.
  await writeFile(codexPath, [
    "[mcp_servers.native_stdio]",
    'command = "npx"',
    'args = ["-y", "native-b"]',
  ].join("\n"), "utf8");
  const changedScan = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  const changedCand = changedScan.pendingConsent.find(c => c.name === "native_stdio")!;
  expect(changedCand).toMatchObject({ kind: "changed", existingServerId: nativeA.id, securityChange: true });
  await adoptDiscoveredMcpCandidates([changedCand], base);
  const nativeB = (await getMcpServer("native_stdio", base))!;
  expect(nativeB.credentialRevision).toBeGreaterThan(nativeARev);
  expect((await loadMcpCredentials(base)).credentials[nativeB.id]).toBeUndefined();
  await expect(setMcpServerCredentials("native_stdio", { envSecrets: { API_KEY: "stale" } }, base, {
    expectedBinding: nativeABinding,
    expectedRevision: nativeARev,
  })).rejects.toThrow(McpStaleMutationError);

  // Change args WITH new secret -> only new secret stored under new binding.
  await writeFile(codexPath, [
    "[mcp_servers.native_stdio]",
    'command = "npx"',
    'args = ["-y", "native-c"]',
    "[mcp_servers.native_stdio.env]",
    'API_KEY = "native-c-key"',
  ].join("\n"), "utf8");
  const changedScanC = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  const candC = changedScanC.pendingConsent.find(c => c.name === "native_stdio")!;
  await adoptDiscoveredMcpCandidates([candC], base);
  const nativeC = (await getMcpServer("native_stdio", base))!;
  expect(nativeC.credentialRevision).toBeGreaterThan(nativeB.credentialRevision ?? 0);
  expect(resolveBoundCredential(nativeC, await loadMcpCredentials(base)).credential?.envSecrets).toEqual({ API_KEY: "native-c-key" });
});

it("re-prompts renewed consent for consecutive credential changes after rejecting earlier changes with Keep native-only without exposing secrets", async () => {
  const { adoptDiscoveredMcpCandidates, inspectNativeMcpDiscovery, recordMcpDiscoveryDecisions } = await import("../src/core/mcp/index.js");
  const base = await mkdtemp(join(tmpdir(), "pace-mcp-reconsent-"));
  const codexHome = await mkdtemp(join(tmpdir(), "pace-reconsent-codex-"));
  const agyHome = await mkdtemp(join(tmpdir(), "pace-reconsent-agy-"));
  dirs.push(base, codexHome, agyHome);
  const codexPath = join(codexHome, "config.toml");

  const writeNative = async (tok: string | undefined, httpHeader?: string) => {
    const lines = [
      "[mcp_servers.cred_srv]",
      'command = "/usr/bin/node"',
      'args = ["srv.js"]',
      ...(tok ? ["[mcp_servers.cred_srv.env]", `API_TOKEN = "${tok}"`] : []),
      "",
      ...(httpHeader ? [
        "[mcp_servers.declined_http]",
        'url = "https://declined.example.com/mcp"',
        "[mcp_servers.declined_http.http_headers]",
        `Authorization = "Bearer ${httpHeader}"`,
      ] : []),
    ];
    await writeFile(codexPath, lines.join("\n"), "utf8");
  };

  // 1. Adopt `cred_srv` with tok-v1; decline `declined_http` with hdr-v1.
  await writeNative("secret-tok-v1", "secret-hdr-v1");
  const scan1 = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  const adoptedCand = scan1.pendingConsent.find(c => c.name === "cred_srv")!;
  const declinedHttpCand = scan1.pendingConsent.find(c => c.name === "declined_http")!;
  await adoptDiscoveredMcpCandidates([adoptedCand], base);
  await recordMcpDiscoveryDecisions([declinedHttpCand], "native_only", base);
  expect((await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome })).pendingConsent).toEqual([]);

  // 2. Change tok-v1 -> tok-v2 and hdr-v1 -> hdr-v2 -> BOTH must prompt renewed consent.
  await writeNative("secret-tok-v2", "secret-hdr-v2");
  const scan2 = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  const cand2 = scan2.pendingConsent.find(c => c.name === "cred_srv")!;
  const http2 = scan2.pendingConsent.find(c => c.name === "declined_http")!;
  expect(cand2).toMatchObject({ kind: "changed", securityChange: true });
  expect(http2).toMatchObject({ kind: "changed", securityChange: true });

  // Reject v2 for both -> unchanged v2 stays silent on repeat scan.
  await recordMcpDiscoveryDecisions([cand2, http2], "native_only", base);
  const scan2Repeat = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  expect(scan2Repeat.pendingConsent).toEqual([]);
  expect(scan2Repeat.views.find(v => v.name === "cred_srv")).toMatchObject({ consentStatus: "native_only", nativeChange: "changed" });

  // 3. Consecutive change tok-v2 -> tok-v3 and hdr-v2 -> hdr-v3 MUST re-prompt again!
  await writeNative("secret-tok-v3", "secret-hdr-v3");
  const scan3 = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  const cand3 = scan3.pendingConsent.find(c => c.name === "cred_srv")!;
  const http3 = scan3.pendingConsent.find(c => c.name === "declined_http")!;
  expect(cand3).toMatchObject({ kind: "changed", securityChange: true });
  expect(http3).toMatchObject({ kind: "changed", securityChange: true });
  await recordMcpDiscoveryDecisions([cand3, http3], "native_only", base);
  expect((await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome })).pendingConsent).toEqual([]);

  // 4. Another change tok-v3 -> tok-v4 re-prompts; adopting removes stale secret cleanly if env is removed later.
  await writeNative("secret-tok-v4", "secret-hdr-v3");
  const scan4 = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  expect(scan4.pendingConsent.map(c => c.name)).toEqual(["cred_srv"]);

  // 5. Reverting back to the already-adopted tok-v1 clears pending prompt cleanly.
  await writeNative("secret-tok-v1", "secret-hdr-v3");
  const scanRevert = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  expect(scanRevert.pendingConsent).toEqual([]);
  expect(scanRevert.views.find(v => v.name === "cred_srv")).toMatchObject({ consentStatus: "adopted" });
  expect(scanRevert.views.find(v => v.name === "cred_srv")?.nativeChange).toBeUndefined();

  // 6. Verify removing env secrets in native config and adopting clears stale envSecrets in Pace credentials.
  await writeNative(undefined, "secret-hdr-v3");
  const scanNoEnv = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  const noEnvCand = scanNoEnv.pendingConsent.find(c => c.name === "cred_srv")!;
  expect(noEnvCand).toMatchObject({ kind: "changed", securityChange: true });
  const revBeforeDrop = (await getMcpServer("cred_srv", base))!.credentialRevision ?? 0;
  await adoptDiscoveredMcpCandidates([noEnvCand], base);
  const afterDrop = (await getMcpServer("cred_srv", base))!;
  expect(afterDrop.credentialRevision).toBeGreaterThan(revBeforeDrop);
  expect((await loadMcpCredentials(base)).credentials[afterDrop.id]).toBeUndefined();

  // 7. No raw secrets ever appear in mcp.json or candidate metadata summaries.
  const regText = await readFile(mcpRegistryPath(base), "utf8");
  for (const secret of ["secret-tok-v1", "secret-tok-v2", "secret-tok-v3", "secret-tok-v4", "secret-hdr-v1", "secret-hdr-v2", "secret-hdr-v3"]) {
    expect(regText).not.toContain(secret);
    expect(cand3.summary ?? "").not.toContain(secret);
    expect(http3.summary ?? "").not.toContain(secret);
  }
});

it("does not falsely re-prompt expanded_agents when user disables or narrows an agent already present in sources", async () => {
  const { adoptDiscoveredMcpCandidates, inspectNativeMcpDiscovery } = await import("../src/core/mcp/index.js");
  const { mkdir } = await import("node:fs/promises");
  const base = await mkdtemp(join(tmpdir(), "pace-mcp-narrow-"));
  const codexHome = await mkdtemp(join(tmpdir(), "pace-narrow-codex-"));
  const agyHome = await mkdtemp(join(tmpdir(), "pace-narrow-agy-"));
  dirs.push(base, codexHome, agyHome);
  await writeFile(join(codexHome, "config.toml"), '[mcp_servers.Figma]\nurl = "https://mcp.figma.com/mcp"\n', "utf8");

  // Discover and adopt Figma from Codex.
  const initial = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  const figma = initial.pendingConsent.find(c => c.name === "Figma")!;
  await adoptDiscoveredMcpCandidates([figma], base);

  // User disables Figma and narrows agents to AGY only (Codex is ALREADY in sources!).
  await updateMcpServer("Figma", { enabled: false, agents: ["agy"] }, base);
  const afterNarrow = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  expect(afterNarrow.pendingConsent).toEqual([]);

  // Genuinely adding Figma to AGY (not yet in sources!) still surfaces expanded_agents if matched with agents:["codex"].
  await updateMcpServer("Figma", { agents: ["codex"] }, base);
  await mkdir(join(agyHome, "config"), { recursive: true });
  await writeFile(join(agyHome, "config", "mcp_config.json"), JSON.stringify({
    mcpServers: { Figma: { url: "https://mcp.figma.com/mcp" } },
  }), "utf8");
  const afterNewAgent = await inspectNativeMcpDiscovery({ baseDir: base, codexHome, agyHome });
  expect(afterNewAgent.pendingConsent).toHaveLength(1);
  expect(afterNewAgent.pendingConsent[0]).toMatchObject({ name: "Figma", kind: "expanded_agents", newAgents: ["agy"] });
});
