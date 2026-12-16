import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  McpStaleMutationError,
  addMcpServer,
  getMcpServer,
  listMcpServerViews,
  loadMcpCredentials,
  mcpCredentialBinding,
  removeMcpServer,
  resolveBoundCredential,
  serverCredentialRevision,
  setMcpServerCredentials,
  updateMcpServer,
} from "../src/core/mcp/index.js";
import {
  buildSessionMcpServers,
  ensureFreshMcpOAuthTokens,
  loginMcpServer,
  logoutMcpServer,
  testMcpServer,
} from "../src/integrations/mcp-service.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => {});
});

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

async function startOAuthMcpFixture() {
  const state = {
    validTokens: new Set<string>(),
    authCodes: new Map<string, { codeChallenge: string; redirectUri: string; clientId: string }>(),
    refreshTokens: new Map<string, { clientId: string; revoked?: boolean }>(),
    tokenCounter: 0,
    refreshCalls: 0,
    rejectRefreshWithInvalidGrant: false,
    expiresIn: 3600,
    issueRefreshToken: true,
    mcpAuthHeadersSeen: [] as string[],
  };

  let baseUrl = "";
  const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", baseUrl || "http://127.0.0.1");

    if (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        resource: `${baseUrl}/mcp`,
        authorization_servers: [baseUrl],
      }));
      return;
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        issuer: baseUrl,
        authorization_endpoint: `${baseUrl}/authorize`,
        token_endpoint: `${baseUrl}/token`,
        registration_endpoint: `${baseUrl}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      }));
      return;
    }
    if (url.pathname === "/register" && req.method === "POST") {
      const body = JSON.parse(await readBody(req) || "{}") as Record<string, unknown>;
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({
        client_id: "pace-fixture-client",
        token_endpoint_auth_method: "none",
        redirect_uris: body.redirect_uris ?? [],
      }));
      return;
    }
    if (url.pathname === "/token" && req.method === "POST") {
      const params = new URLSearchParams(await readBody(req));
      const grantType = params.get("grant_type");
      if (grantType === "authorization_code") {
        const code = params.get("code") ?? "";
        const verifier = params.get("code_verifier") ?? "";
        const stored = state.authCodes.get(code);
        if (!stored || pkceChallenge(verifier) !== stored.codeChallenge) {
          res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }
        state.authCodes.delete(code);
        const access = `access-tok-${++state.tokenCounter}`;
        const refresh = state.issueRefreshToken ? `refresh-tok-${state.tokenCounter}` : undefined;
        state.validTokens.add(access);
        if (refresh) state.refreshTokens.set(refresh, { clientId: stored.clientId });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          access_token: access,
          token_type: "Bearer",
          expires_in: state.expiresIn,
          ...(refresh ? { refresh_token: refresh } : {}),
        }));
        return;
      }
      if (grantType === "refresh_token") {
        state.refreshCalls++;
        const rt = params.get("refresh_token") ?? "";
        const entry = state.refreshTokens.get(rt);
        if (state.rejectRefreshWithInvalidGrant || !entry || entry.revoked) {
          res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "invalid_grant", error_description: "Refresh token expired or revoked" }));
          return;
        }
        const access = `refreshed-tok-${++state.tokenCounter}`;
        const nextRefresh = `refresh-tok-${state.tokenCounter}`;
        state.validTokens.add(access);
        state.refreshTokens.delete(rt);
        state.refreshTokens.set(nextRefresh, { clientId: entry.clientId });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          access_token: access,
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: nextRefresh,
        }));
        return;
      }
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "unsupported_grant_type" }));
      return;
    }
    if (url.pathname === "/mcp") {
      const authHeader = req.headers.authorization ?? "";
      state.mcpAuthHeadersSeen.push(authHeader);
      const token = authHeader.replace(/^Bearer\s+/i, "");
      if (!state.validTokens.has(token)) {
        res.writeHead(401, {
          "content-type": "application/json",
          "www-authenticate": `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/mcp"`,
        }).end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const mcp = new Server({ name: "oauth-fixture", version: "1.0.0" }, { capabilities: { tools: {} } });
      mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{ name: "oauth_ping", description: "Authenticated ping", inputSchema: { type: "object", properties: {} } }],
      }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
      await mcp.close();
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>(resolve => httpServer.listen(0, "127.0.0.1", resolve));
  const addr = httpServer.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind OAuth fixture");
  baseUrl = `http://127.0.0.1:${addr.port}`;
  cleanups.push(async () => {
    httpServer.closeAllConnections?.();
    await new Promise<void>(resolve => httpServer.close(() => resolve()));
  });

  return { baseUrl, mcpUrl: `${baseUrl}/mcp`, state };
}

it("completes OAuth 2.1 + PKCE authorization, refreshes expired tokens via MCP SDK, blocks expired tokens, and logs out cleanly", async () => {
  const base = await mkdtemp(join(tmpdir(), "pace-mcp-oauth-"));
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const fixture = await startOAuthMcpFixture();

  await addMcpServer({
    name: "oauth-srv",
    transport: { type: "http", url: fixture.mcpUrl },
  }, base);

  // 1. Successful authorization code + PKCE + exact state match.
  const msg = await loginMcpServer("oauth-srv", {
    baseDir: base,
    openBrowser: false,
    timeoutMs: 10_000,
    onAuthorizationUrl: async authUrl => {
      const code = "auth-code-1";
      fixture.state.authCodes.set(code, {
        codeChallenge: authUrl.searchParams.get("code_challenge") ?? "",
        redirectUri: authUrl.searchParams.get("redirect_uri") ?? "",
        clientId: authUrl.searchParams.get("client_id") ?? "",
      });
      const callback = new URL(authUrl.searchParams.get("redirect_uri")!);
      callback.searchParams.set("code", code);
      callback.searchParams.set("state", authUrl.searchParams.get("state")!);
      const res = await fetch(callback);
      expect(res.status).toBe(200);
    },
  });
  expect(msg).toContain("Authenticated");

  // Independent test uses the stored token and discovers oauth_ping.
  const verified = await testMcpServer("oauth-srv", { baseDir: base });
  expect(verified.status).toBe("verified_independent");
  expect(verified.tools).toEqual(["oauth_ping"]);

  // 2. Simulate token expiration: view MUST NOT report oauth_authenticated (must report oauth_expired).
  const record = (await getMcpServer("oauth-srv", base))!;
  const storedCreds = resolveBoundCredential(record, await loadMcpCredentials(base)).credential!;
  const expiredAt = Date.now() - 120_000;
  await setMcpServerCredentials("oauth-srv", {
    oauthTokens: { ...storedCreds.oauthTokens!, obtainedAt: expiredAt - 60_000, expires_in: 60, expiresAt: expiredAt },
  }, base);
  const expiredViews = await listMcpServerViews({ baseDir: base });
  expect(expiredViews.find(v => v.name === "oauth-srv")?.authStatus).toBe("oauth_expired");

  // 3. Automatic refresh via SDK when building session MCP servers!
  fixture.state.validTokens.clear(); // Old access token is rejected by resource server.
  const built = await buildSessionMcpServers({
    agent: "codex",
    capabilities: { http: true },
    project: process.cwd(),
    baseDir: base,
  });
  expect(fixture.state.refreshCalls).toBe(1);
  expect(built.servers).toHaveLength(1);
  const authHeader = built.servers[0]?.type === "http"
    ? built.servers[0].headers.find(h => h.name === "Authorization")?.value
    : undefined;
  expect(authHeader).toMatch(/^Bearer refreshed-tok-/);
  const refreshedViews = await listMcpServerViews({ baseDir: base });
  expect(refreshedViews.find(v => v.name === "oauth-srv")?.authStatus).toBe("oauth_authenticated");

  // 4. Failed refresh (invalid_grant) invalidates expired tokens and NEVER sends expired credentials.
  fixture.state.rejectRefreshWithInvalidGrant = true;
  const creds2 = resolveBoundCredential(record, await loadMcpCredentials(base)).credential!;
  await setMcpServerCredentials("oauth-srv", {
    oauthTokens: { ...creds2.oauthTokens!, expiresAt: Date.now() - 60_000 },
  }, base);
  const builtAfterRevoke = await buildSessionMcpServers({
    agent: "codex",
    capabilities: { http: true },
    project: process.cwd(),
    baseDir: base,
  });
  expect(builtAfterRevoke.servers).toHaveLength(0);
  expect(builtAfterRevoke.notices.some(n => /refresh failed|pace mcp login/i.test(n))).toBe(true);
  const viewsAfterRevoke = await listMcpServerViews({ baseDir: base });
  expect(viewsAfterRevoke.find(v => v.name === "oauth-srv")?.authStatus).toBe("auth_required");

  // 5. Expired token without refresh_token is never reported as authenticated and never sent.
  await setMcpServerCredentials("oauth-srv", {
    oauthTokens: { access_token: "stale-no-refresh", token_type: "Bearer", expiresAt: Date.now() - 60_000 },
  }, base);
  const checkNoRefresh = await ensureFreshMcpOAuthTokens(record, resolveBoundCredential(record, await loadMcpCredentials(base)).credential, { baseDir: base });
  expect(checkNoRefresh.status).toBe("auth_required");

  // 6. Logout clears all stored OAuth credentials cleanly.
  const logoutMsg = await logoutMcpServer("oauth-srv", base);
  expect(logoutMsg).toContain("Cleared");
  expect(resolveBoundCredential(record, await loadMcpCredentials(base)).credential).toBeUndefined();
}, 20_000);

it("rejects missing state, mismatched state, error callbacks, and honors bounded timeouts cleanly", async () => {
  const base = await mkdtemp(join(tmpdir(), "pace-mcp-oauth-rej-"));
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const fixture = await startOAuthMcpFixture();

  await addMcpServer({
    name: "csrf-srv",
    transport: { type: "http", url: fixture.mcpUrl },
  }, base);

  // Missing state MUST be rejected with HTTP 400.
  await expect(loginMcpServer("csrf-srv", {
    baseDir: base,
    openBrowser: false,
    timeoutMs: 5_000,
    onAuthorizationUrl: async authUrl => {
      const callback = new URL(authUrl.searchParams.get("redirect_uri")!);
      callback.searchParams.set("code", "code-no-state");
      const res = await fetch(callback);
      expect(res.status).toBe(400);
    },
  })).rejects.toThrow(/missing or mismatched state/i);

  // Mismatched state MUST be rejected with HTTP 400.
  await expect(loginMcpServer("csrf-srv", {
    baseDir: base,
    openBrowser: false,
    timeoutMs: 5_000,
    onAuthorizationUrl: async authUrl => {
      const callback = new URL(authUrl.searchParams.get("redirect_uri")!);
      callback.searchParams.set("code", "code-bad-state");
      callback.searchParams.set("state", "wrong-state-value");
      const res = await fetch(callback);
      expect(res.status).toBe(400);
    },
  })).rejects.toThrow(/missing or mismatched state/i);

  // OAuth error callback MUST reject cleanly.
  await expect(loginMcpServer("csrf-srv", {
    baseDir: base,
    openBrowser: false,
    timeoutMs: 5_000,
    onAuthorizationUrl: async authUrl => {
      const callback = new URL(authUrl.searchParams.get("redirect_uri")!);
      callback.searchParams.set("error", "access_denied");
      const res = await fetch(callback);
      expect(res.status).toBe(400);
    },
  })).rejects.toThrow(/access_denied/i);

  // Bounded authorization timeout closes callback server and rejects without hanging.
  await expect(loginMcpServer("csrf-srv", {
    baseDir: base,
    openBrowser: false,
    timeoutMs: 120,
    onAuthorizationUrl: async () => { /* Never send callback */ },
  })).rejects.toThrow(/timed out/i);
}, 20_000);

it("prevents OAuth TOCTOU races across concurrent edit/removal/recreation and single-use refresh rotation", async () => {
  const base = await mkdtemp(join(tmpdir(), "pace-mcp-toctou-"));
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const fixture = await startOAuthMcpFixture();

  const initial = await addMcpServer({
    name: "toctou-srv",
    transport: { type: "http", url: fixture.mcpUrl },
  }, base);

  // 1. Server endpoint is edited MID-LOGIN: stale login MUST fail without saving tokens to edited server!
  await expect(loginMcpServer("toctou-srv", {
    baseDir: base,
    openBrowser: false,
    timeoutMs: 10_000,
    onAuthorizationUrl: async authUrl => {
      await updateMcpServer("toctou-srv", {
        transport: { type: "http", url: "https://edited-other.example.com/mcp" },
      }, base);
      const code = "toctou-edit-code";
      fixture.state.authCodes.set(code, {
        codeChallenge: authUrl.searchParams.get("code_challenge") ?? "",
        redirectUri: authUrl.searchParams.get("redirect_uri") ?? "",
        clientId: authUrl.searchParams.get("client_id") ?? "",
      });
      const callback = new URL(authUrl.searchParams.get("redirect_uri")!);
      callback.searchParams.set("code", code);
      callback.searchParams.set("state", authUrl.searchParams.get("state")!);
      await fetch(callback);
    },
  })).rejects.toThrow(/changed|endpoint changed|stale|removed/i);

  const afterEdit = (await getMcpServer("toctou-srv", base))!;
  expect(resolveBoundCredential(afterEdit, await loadMcpCredentials(base)).credential?.oauthTokens).toBeUndefined();

  // 2. Server is removed & recreated with SAME name MID-LOGIN: stale login MUST fail without touching recreated server!
  await updateMcpServer("toctou-srv", { transport: { type: "http", url: fixture.mcpUrl }, requiresReauth: false }, base);
  await expect(loginMcpServer("toctou-srv", {
    baseDir: base,
    openBrowser: false,
    timeoutMs: 10_000,
    onAuthorizationUrl: async authUrl => {
      await removeMcpServer("toctou-srv", base);
      await addMcpServer({ name: "toctou-srv", transport: { type: "http", url: fixture.mcpUrl } }, base);
      const code = "toctou-recreate-code";
      fixture.state.authCodes.set(code, {
        codeChallenge: authUrl.searchParams.get("code_challenge") ?? "",
        redirectUri: authUrl.searchParams.get("redirect_uri") ?? "",
        clientId: authUrl.searchParams.get("client_id") ?? "",
      });
      const callback = new URL(authUrl.searchParams.get("redirect_uri")!);
      callback.searchParams.set("code", code);
      callback.searchParams.set("state", authUrl.searchParams.get("state")!);
      await fetch(callback);
    },
  })).rejects.toThrow(/removed or recreated|stale/i);
  const recreated = (await getMcpServer("toctou-srv", base))!;
  expect(recreated.id).not.toBe(initial.id);
  expect(resolveBoundCredential(recreated, await loadMcpCredentials(base)).credential?.oauthTokens).toBeUndefined();

  // 3. Concurrent refreshes coalesce cleanly on single-use refresh rotation AND a failing late refresh never wipes newer tokens!
  await loginMcpServer("toctou-srv", {
    baseDir: base,
    openBrowser: false,
    timeoutMs: 10_000,
    onAuthorizationUrl: async authUrl => {
      const code = "valid-code-for-concurrent";
      fixture.state.authCodes.set(code, {
        codeChallenge: authUrl.searchParams.get("code_challenge") ?? "",
        redirectUri: authUrl.searchParams.get("redirect_uri") ?? "",
        clientId: authUrl.searchParams.get("client_id") ?? "",
      });
      const callback = new URL(authUrl.searchParams.get("redirect_uri")!);
      callback.searchParams.set("code", code);
      callback.searchParams.set("state", authUrl.searchParams.get("state")!);
      await fetch(callback);
    },
  });
  const expiredCred = resolveBoundCredential(recreated, await loadMcpCredentials(base)).credential!;
  await setMcpServerCredentials("toctou-srv", {
    oauthTokens: { ...expiredCred.oauthTokens!, expiresAt: Date.now() - 60_000 },
  }, base, { expectedBinding: mcpCredentialBinding(recreated) });
  const staleCredSnapshot = resolveBoundCredential(recreated, await loadMcpCredentials(base)).credential!;

  const [r1, r2, r3] = await Promise.all([
    ensureFreshMcpOAuthTokens(recreated, staleCredSnapshot, { baseDir: base }),
    ensureFreshMcpOAuthTokens(recreated, staleCredSnapshot, { baseDir: base }),
    ensureFreshMcpOAuthTokens(recreated, staleCredSnapshot, { baseDir: base }),
  ]);
  expect(r1.status).toBe("refreshed");
  expect(r2.status).toBe("refreshed");
  expect(r3.status).toBe("refreshed");
  expect(fixture.state.refreshCalls).toBe(1);

  // Even if another caller fails refresh with stale credentials AFTER newer tokens were saved, newer tokens MUST remain intact!
  fixture.state.rejectRefreshWithInvalidGrant = true;
  const freshTokenBeforeStaleCall = resolveBoundCredential(recreated, await loadMcpCredentials(base)).credential!.oauthTokens!.access_token;
  const fakeStaleSnapshot = {
    ...staleCredSnapshot,
    oauthTokens: { ...staleCredSnapshot.oauthTokens!, access_token: "even-older-stale-tok" },
  };
  const adopted = await ensureFreshMcpOAuthTokens(recreated, fakeStaleSnapshot, { baseDir: base });
  expect(adopted.status).toBe("refreshed");
  expect(adopted.status === "refreshed" && adopted.tokens.access_token).toBe(freshTokenBeforeStaleCall);
}, 20_000);

it("enforces credential revision CAS across OAuth login, refresh, logout, and cross-process mutations without resurrecting cleared credentials", async () => {
  const fixture = await startOAuthMcpFixture();
  const base = await realpath(await mkdtemp(join(tmpdir(), "pace-mcp-cas-")));
  cleanups.push(async () => rm(base, { recursive: true, force: true }));

  await addMcpServer({
    name: "cas-srv",
    transport: { type: "http", url: fixture.mcpUrl },
  }, base);

  // Helper to complete an OAuth code callback for a given authorization URL.
  const completeAuthCallback = async (authUrl: URL, code: string) => {
    fixture.state.authCodes.set(code, {
      codeChallenge: authUrl.searchParams.get("code_challenge") ?? "",
      redirectUri: authUrl.searchParams.get("redirect_uri") ?? "",
      clientId: authUrl.searchParams.get("client_id") ?? "",
    });
    const callback = new URL(authUrl.searchParams.get("redirect_uri")!);
    callback.searchParams.set("code", code);
    callback.searchParams.set("state", authUrl.searchParams.get("state")!);
    await fetch(callback);
  };

  // Initial login establishes client/discovery/tokens cleanly.
  await loginMcpServer("cas-srv", {
    baseDir: base,
    openBrowser: false,
    timeoutMs: 10_000,
    onAuthorizationUrl: async authUrl => completeAuthCallback(authUrl, "cas-init-code"),
  });
  const afterInit = (await getMcpServer("cas-srv", base))!;
  const initCred = resolveBoundCredential(afterInit, await loadMcpCredentials(base)).credential!;
  expect(serverCredentialRevision(afterInit)).toBeGreaterThan(0);
  expect(initCred.oauthTokens?.access_token).toBeTruthy();

  // 1. Stale login interrupted by logout mid-callback MUST reject and NEVER resurrect cleared credentials.
  const expiredNoRefresh = { ...initCred.oauthTokens!, expiresAt: Date.now() - 60_000 };
  delete expiredNoRefresh.refresh_token;
  await setMcpServerCredentials("cas-srv", { oauthTokens: expiredNoRefresh }, base, { expectedBinding: mcpCredentialBinding(afterInit) });
  let authCallbackStarted = false;
  await expect(loginMcpServer("cas-srv", {
    baseDir: base,
    openBrowser: false,
    timeoutMs: 10_000,
    onAuthorizationUrl: async authUrl => {
      authCallbackStarted = true;
      await logoutMcpServer("cas-srv", base);
      await completeAuthCallback(authUrl, "cas-stale-after-logout");
    },
  })).rejects.toThrow(McpStaleMutationError);
  expect(authCallbackStarted).toBe(true);

  const afterStaleLogin = (await getMcpServer("cas-srv", base))!;
  expect(resolveBoundCredential(afterStaleLogin, await loadMcpCredentials(base)).credential?.oauthTokens).toBeUndefined();

  // 2. Concurrent logins on the same server: winner succeeds, stale loser fails without overwriting winner's token.
  let secondAuthUrl!: URL;
  const firstPromise = loginMcpServer("cas-srv", {
    baseDir: base,
    openBrowser: false,
    timeoutMs: 10_000,
    onAuthorizationUrl: async authUrl => {
      // Launch concurrent second login that completes first.
      await loginMcpServer("cas-srv", {
        baseDir: base,
        openBrowser: false,
        timeoutMs: 10_000,
        onAuthorizationUrl: async winnerUrl => {
          secondAuthUrl = winnerUrl;
          await completeAuthCallback(winnerUrl, "cas-concurrent-winner");
        },
      });
      await completeAuthCallback(authUrl, "cas-concurrent-loser-2");
    },
  });
  await expect(firstPromise).rejects.toThrow(McpStaleMutationError);
  expect(secondAuthUrl).toBeDefined();
  const winnerRec = (await getMcpServer("cas-srv", base))!;
  const winnerCred = resolveBoundCredential(winnerRec, await loadMcpCredentials(base)).credential!;
  const winnerAccessToken = winnerCred.oauthTokens!.access_token;
  const winnerRevision = serverCredentialRevision(winnerRec);

  // 3. Stale logout referencing an older revision MUST reject instead of deleting newer credentials.
  await expect(logoutMcpServer("cas-srv", base, { expectedRevision: winnerRevision - 1 }))
    .rejects.toThrow(McpStaleMutationError);
  expect(resolveBoundCredential(winnerRec, await loadMcpCredentials(base)).credential?.oauthTokens?.access_token)
    .toBe(winnerAccessToken);

  // 4. Stale refresh vs logout: in-flight `/token` HTTP refresh interrupted by logout MUST NOT resurrect cleared credentials!
  await setMcpServerCredentials("cas-srv", {
    oauthTokens: { ...winnerCred.oauthTokens!, expiresAt: Date.now() - 60_000 },
  }, base, { expectedBinding: mcpCredentialBinding(winnerRec) });
  const expiredBeforeRefresh = (await getMcpServer("cas-srv", base))!;
  const expiredCred = resolveBoundCredential(expiredBeforeRefresh, await loadMcpCredentials(base)).credential!;

  let pauseFetch = true;
  const wrappingFetch: typeof fetch = async (input, init) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (pauseFetch && urlStr.includes("/token")) {
      pauseFetch = false;
      // User logs out while the network refresh HTTP call is in flight.
      await logoutMcpServer("cas-srv", base);
    }
    return fetch(input, init);
  };
  const refreshAfterLogout = await ensureFreshMcpOAuthTokens(expiredBeforeRefresh, expiredCred, {
    baseDir: base,
    fetchFn: wrappingFetch,
  });
  expect(refreshAfterLogout.status).toBe("auth_required");
  expect(resolveBoundCredential(expiredBeforeRefresh, await loadMcpCredentials(base)).credential?.oauthTokens).toBeUndefined();

  // 5. Cross-process CAS: separate OS process wins credential write/logout, rejecting stale in-flight write cleanly.
  await loginMcpServer("cas-srv", {
    baseDir: base,
    openBrowser: false,
    timeoutMs: 10_000,
    onAuthorizationUrl: async authUrl => completeAuthCallback(authUrl, "cas-cross-proc-seed"),
  });
  const seeded = (await getMcpServer("cas-srv", base))!;
  const seededRev = serverCredentialRevision(seeded);
  const execFileAsync = promisify(execFile);
  const tsxBin = resolve("node_modules/.bin/tsx");
  const serviceMod = resolve("src/integrations/mcp-service.ts");
  await execFileAsync(tsxBin, [
    "-e",
    `import { logoutMcpServer } from ${JSON.stringify(serviceMod)};
     logoutMcpServer("cas-srv", ${JSON.stringify(base)}).then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });`,
  ], { timeout: 15_000 });

  await expect(setMcpServerCredentials("cas-srv", {
    oauthTokens: { access_token: "resurrected-by-stale-proc", token_type: "Bearer" },
  }, base, {
    expectedBinding: mcpCredentialBinding(seeded),
    expectedRevision: seededRev,
    adoptNewerValidTokens: true,
  })).rejects.toThrow(McpStaleMutationError);

  const afterCrossProcLogout = (await getMcpServer("cas-srv", base))!;
  expect(resolveBoundCredential(afterCrossProcLogout, await loadMcpCredentials(base)).credential?.oauthTokens).toBeUndefined();

  // 6. Logout MUST invalidate an in-flight login even BEFORE any OAuth credentials have been persisted yet!
  await addMcpServer({
    name: "fresh-logout-race",
    transport: { type: "http", url: fixture.mcpUrl },
  }, base);
  let loggedOutBeforeAnyPersist = false;
  await expect(loginMcpServer("fresh-logout-race", {
    baseDir: base,
    openBrowser: false,
    timeoutMs: 10_000,
    fetchFn: async (input, init) => {
      if (!loggedOutBeforeAnyPersist) {
        loggedOutBeforeAnyPersist = true;
        // Confirm zero OAuth credentials exist yet when logout fires mid-flight.
        const recNow = (await getMcpServer("fresh-logout-race", base))!;
        expect(resolveBoundCredential(recNow, await loadMcpCredentials(base)).credential).toBeUndefined();
        const revBeforeLogout = serverCredentialRevision(recNow);
        const logoutMsg = await logoutMcpServer("fresh-logout-race", base);
        expect(logoutMsg).toContain("No stored Pace OAuth credentials");
        expect(serverCredentialRevision((await getMcpServer("fresh-logout-race", base))!)).toBe(revBeforeLogout + 1);
      }
      return fetch(input, init);
    },
    onAuthorizationUrl: async authUrl => completeAuthCallback(authUrl, "fresh-after-empty-logout"),
  })).rejects.toThrow(McpStaleMutationError);
  expect(loggedOutBeforeAnyPersist).toBe(true);
  const freshAfterRace = (await getMcpServer("fresh-logout-race", base))!;
  expect(resolveBoundCredential(freshAfterRace, await loadMcpCredentials(base)).credential?.oauthTokens).toBeUndefined();

  // 7. Never rebase stale operations onto a concurrent writer's revision (stale refresh against newly stored expired token).
  await loginMcpServer("fresh-logout-race", {
    baseDir: base,
    openBrowser: false,
    timeoutMs: 10_000,
    onAuthorizationUrl: async authUrl => completeAuthCallback(authUrl, "rebase-seed-1"),
  });
  const snapAtR1 = (await getMcpServer("fresh-logout-race", base))!;
  const credAtR1 = resolveBoundCredential(snapAtR1, await loadMcpCredentials(base)).credential!;
  const expiredCredAtR1 = { ...credAtR1, oauthTokens: { ...credAtR1.oauthTokens!, expiresAt: Date.now() - 60_000 } };
  await setMcpServerCredentials("fresh-logout-race", {
    oauthTokens: expiredCredAtR1.oauthTokens,
  }, base, { expectedBinding: mcpCredentialBinding(snapAtR1), expectedRevision: serverCredentialRevision(snapAtR1) });
  const staleRec = (await getMcpServer("fresh-logout-race", base))!;
  const staleCred = resolveBoundCredential(staleRec, await loadMcpCredentials(base)).credential!;

  // Concurrent writer moves revision forward to another expired token (so adopting unexpired tokens does not apply).
  await setMcpServerCredentials("fresh-logout-race", {
    oauthTokens: { ...staleCred.oauthTokens!, access_token: "concurrent-expired-tok", expiresAt: Date.now() - 30_000 },
  }, base, { expectedBinding: mcpCredentialBinding(staleRec), expectedRevision: serverCredentialRevision(staleRec) });
  const revAfterConcurrent = serverCredentialRevision((await getMcpServer("fresh-logout-race", base))!);
  const refreshesBeforeStale = fixture.state.refreshCalls;

  const staleRefreshRes = await ensureFreshMcpOAuthTokens(staleRec, staleCred, { baseDir: base });
  expect(staleRefreshRes.status).toBe("auth_required");
  expect("stale" in staleRefreshRes && staleRefreshRes.stale).toBe(true);
  expect(fixture.state.refreshCalls).toBe(refreshesBeforeStale);
  expect(serverCredentialRevision((await getMcpServer("fresh-logout-race", base))!)).toBe(revAfterConcurrent);
}, 25_000);
