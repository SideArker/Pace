import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { expect, it, vi } from "vitest";
import { authenticateAcpAgent, inspectAcpAuth, logoutAcpAgent } from "../src/integrations/acp-auth.js";
import { reserveAcpWorker } from "../src/integrations/acp-process.js";

function spawnMock(body: string) {
  const script = `
    let buf = "";
    const state = {};
    const send = obj => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
    const reply = (id, result) => send({ id, result });
    const fail = (id, code, message) => send({ id, error: { code, message } });
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => {
      buf += chunk;
      for (let i; (i = buf.indexOf("\\n")) >= 0;) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        const req = JSON.parse(line);
        if (req.id === undefined) continue;
        ${body}
      }
    });
  `;
  return spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
}

it("resolves lazy Codex ACP auth/status via session/new without fabricating status for AGY", async () => {
  const codex = await inspectAcpAuth("codex", process.cwd(), {
    processFactory: () => spawnMock(`
      if (req.method === "initialize") {
        reply(req.id, {
          protocolVersion: 1,
          agentInfo: { name: "codex-acp", version: "2.13.0" },
          authMethods: [{ id: "chat-gpt", name: "ChatGPT" }],
          agentCapabilities: { auth: { status: {}, logout: {} } },
        });
      } else if (req.method === "auth/status") {
        reply(req.id, state.seenSession ? { state: "authenticated", accounts: [{ label: "Plus", active: true }] } : { state: "unknown" });
      } else if (req.method === "session/new") {
        state.seenSession = true;
        send({ method: "auth/status_update", params: { state: "authenticated", accounts: [{ label: "Plus", active: true }] } });
        reply(req.id, { sessionId: "probe-1" });
      }
    `),
  });
  expect(codex).toMatchObject({
    agent: "codex",
    installed: true,
    version: "2.13.0",
    auth: { state: "authenticated", canCheckStatus: true, canLogout: true },
  });

  const unauth = await inspectAcpAuth("codex", process.cwd(), {
    processFactory: () => spawnMock(`
      if (req.method === "initialize") {
        reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, authMethods: [{ id: "chat-gpt", name: "ChatGPT" }], agentCapabilities: { auth: { status: {} } } });
      } else if (req.method === "auth/status") {
        reply(req.id, { state: "unknown" });
      } else if (req.method === "session/new") {
        fail(req.id, -32000, "Authentication required");
      }
    `),
  });
  expect(unauth).toMatchObject({ installed: true, auth: { state: "unauthenticated" } });

  const agy = await inspectAcpAuth("agy", process.cwd(), {
    processFactory: () => spawnMock(`
      if (req.method === "initialize") {
        reply(req.id, {
          protocolVersion: 1,
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.31" },
          authMethods: [
            { id: "oauth-personal", name: "Google" },
            { id: "terminal-login", name: "Terminal", type: "terminal", args: ["--login"] },
          ],
          agentCapabilities: { auth: { logout: {} } },
        });
      }
    `),
  });
  expect(agy).toMatchObject({
    agent: "agy",
    installed: true,
    version: "1.5.31",
    auth: { state: "unknown", canCheckStatus: false, canLogout: true },
  });
  expect(agy.auth.methods.find(m => m.id === "terminal-login")).toEqual({
    id: "terminal-login",
    name: "Terminal",
    type: "terminal",
    args: ["--login"],
  });
});

it("runs negotiated ACP terminal auth (agy acp --login) without calling authenticate or leaking workers", async () => {
  const calls: { exe: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
  let sawAuthenticate = false;
  const mockFactory = () => {
    const child = spawnMock(`
      if (req.method === "initialize") {
        reply(req.id, {
          protocolVersion: 1,
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.32" },
          authMethods: [{ id: "terminal-login", name: "Terminal", type: "terminal", args: ["--login"], env: { ACP_TERMINAL: "1" } }],
          agentCapabilities: { auth: { logout: {} } },
        });
      } else if (req.method === "authenticate") {
        process.stderr.write("BAD_AUTHENTICATE\\n");
      }
    `);
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => { if (chunk.includes("BAD_AUTHENTICATE")) sawAuthenticate = true; });
    return child;
  };

  const ok = await authenticateAcpAgent("agy", {
    processFactory: mockFactory,
    terminalLauncher: async (exe, args, opts) => {
      calls.push({ exe, args, env: opts.env });
      // Verify discovery worker was already released before terminal launcher ran.
      const leases = Array.from({ length: 4 }, () => reserveAcpWorker());
      leases.forEach(r => r());
      return 0;
    },
  });
  expect(sawAuthenticate).toBe(false);
  expect(ok).toMatchObject({ ok: true, outcome: "authenticated", exitCode: 0 });
  expect(calls[0]).toMatchObject({ exe: "agy", args: ["acp", "--login"] });
  expect(calls[0]?.env.ACP_TERMINAL).toBe("1");

  const cancelled = await authenticateAcpAgent("agy", {
    processFactory: mockFactory,
    terminalLauncher: async () => 130,
  });
  expect(cancelled).toMatchObject({ ok: false, outcome: "cancelled", exitCode: 130 });
});

it("runs ACP agent authenticate with URL elicitation/complete, cancellation, and logout", async () => {
  const seenUrls: string[] = [];
  const authOk = await authenticateAcpAgent("codex", {
    methodId: "chat-gpt",
    processFactory: () => spawnMock(`
      if (req.method === "initialize") {
        reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, authMethods: [{ id: "chat-gpt", name: "ChatGPT" }], agentCapabilities: { auth: { status: {}, logout: {} } } });
      } else if (req.method === "authenticate") {
        send({ id: "e1", method: "elicitation/create", params: { mode: "url", requestId: req.id, elicitationId: "auth-url-1", message: "Sign in", url: "https://example.invalid/device" } });
        setTimeout(() => {
          send({ method: "elicitation/complete", params: { elicitationId: "auth-url-1" } });
          state.loggedIn = true;
          send({ method: "auth/status_update", params: { state: "authenticated", accounts: [{ label: "Plus", active: true }] } });
          reply(req.id, {});
        }, 40);
      } else if (req.method === "auth/status") {
        reply(req.id, { state: state.loggedIn ? "authenticated" : "unauthenticated", accounts: [] });
      }
    `),
    onUrl: ({ url }) => { seenUrls.push(url); },
  });
  expect(authOk).toMatchObject({ ok: true, outcome: "authenticated", authState: "authenticated" });
  expect(seenUrls).toEqual(["https://example.invalid/device"]);

  // Abort cancels pending authenticate cleanly.
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 40);
  const authCancelled = await authenticateAcpAgent("codex", {
    methodId: "chat-gpt",
    signal: abort.signal,
    processFactory: () => spawnMock(`
      if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, authMethods: [{ id: "chat-gpt", name: "ChatGPT" }] });
      else if (req.method === "authenticate") { /* hangs until aborted */ }
    `),
  });
  expect(authCancelled).toMatchObject({ ok: false, outcome: "cancelled" });

  // Logout supported vs unsupported.
  const loggedOut = await logoutAcpAgent("codex", process.cwd(), {
    processFactory: () => spawnMock(`
      if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: { auth: { logout: {} } } });
      else if (req.method === "logout") reply(req.id, {});
    `),
  });
  expect(loggedOut).toEqual({ ok: true, outcome: "logged_out" });

  const noLogout = await logoutAcpAgent("codex", process.cwd(), {
    processFactory: () => spawnMock(`
      if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: {} });
    `),
  });
  expect(noLogout).toMatchObject({ ok: false, outcome: "unsupported" });
});

it("static A06 guard: agent-login.ts and acp-auth.ts contain zero direct native CLI auth/version spawns", async () => {
  const loginSrc = await readFile(new URL("../src/integrations/agent-login.ts", import.meta.url), "utf8");
  const authSrc = await readFile(new URL("../src/integrations/acp-auth.ts", import.meta.url), "utf8");
  for (const src of [loginSrc, authSrc]) {
    expect(src).not.toContain("@openai/codex");
    expect(src).not.toContain("codex.js");
    expect(src).not.toMatch(/["']--version["']/);
    expect(src).not.toMatch(/["']login["']/);
    expect(src).not.toMatch(/["']usage["']/);
  }
  vi.restoreAllMocks();
});
