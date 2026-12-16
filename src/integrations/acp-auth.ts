import { spawn, type ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { client, methods, ndJsonStream, PROTOCOL_VERSION, type AuthAccount } from "@agentclientprotocol/sdk/unstable";
import { classifyAcpError } from "../core/acp-resilience.js";
import type { AgentAuthMethod, AgentAuthSnapshot, AgentAuthState } from "../shared/acp-contracts.js";
import { acpLaunchSpec, AgentNotInstalledError, checkAcpInitCompatibility, reserveAcpWorker, spawnAcp, stopAcp, type AcpAgent, type AcpProcessFactory } from "./acp-process.js";
import { resolveAgentLaunchDescriptorSync } from "./install/descriptors.js";
import { normalizeAuthMethods, normalizeAuthState } from "./models.js";

export type AcpAuthInspection = {
  agent: AcpAgent;
  installed: boolean;
  version?: string;
  compatiblePlatform?: boolean;
  compatibleProtocol?: boolean;
  compatibleVersion?: boolean;
  auth: AgentAuthSnapshot;
  detail?: string;
};

export type AcpAuthResult = {
  ok: boolean;
  outcome: "authenticated" | "cancelled" | "failed" | "unsupported";
  method?: AgentAuthMethod;
  authState?: AgentAuthState;
  message?: string;
  exitCode?: number;
};

export type AcpLogoutResult = {
  ok: boolean;
  outcome: "logged_out" | "unsupported" | "failed";
  message?: string;
};

export type TerminalAuthLauncher = (
  executable: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
  signal?: AbortSignal,
) => Promise<number>;

async function defaultTerminalAuthLauncher(
  executable: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
  signal?: AbortSignal,
): Promise<number> {
  if (signal?.aborted) return 130;
  const child = spawn(executable, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: "inherit",
    windowsHide: false,
  });
  const onAbort = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, sig) => resolve(code ?? (sig ? 130 : 1)));
    });
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

function createAbortRace(timeoutMs: number, child: ChildProcess, signal?: AbortSignal) {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("ACP authentication request timed out")), timeoutMs);
  });
  let onAbort: (() => void) | undefined;
  const aborted = signal
    ? new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(new Error("ACP authentication cancelled"));
        signal.addEventListener("abort", onAbort, { once: true });
      })
    : undefined;
  const exited = new Promise<never>((_resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, sig) => reject(new Error(`ACP process exited (${code ?? sig ?? "unknown"})`)));
  });
  void exited.catch(() => {});
  void aborted?.catch(() => {});
  const race = <T>(promise: Promise<T>) => Promise.race(aborted ? [promise, timeout, exited, aborted] : [promise, timeout, exited]);
  const dispose = () => {
    if (timer) clearTimeout(timer);
    if (onAbort && signal) signal.removeEventListener("abort", onAbort);
  };
  return { race, dispose };
}

/** Inspect agent installation, version, and negotiated ACP auth state without native CLI calls. */
export async function inspectAcpAuth(
  agent: AcpAgent,
  cwd = process.cwd(),
  options: {
    checkAuth?: boolean;
    processFactory?: AcpProcessFactory;
    signal?: AbortSignal;
    timeoutMs?: number;
  } = {},
): Promise<AcpAuthInspection> {
  const { checkAuth = true, processFactory = spawnAcp, signal, timeoutMs = 15_000 } = options;
  if (signal?.aborted) {
    return {
      agent,
      installed: false,
      auth: { state: "unknown", accounts: [], methods: [], canCheckStatus: false, canLogout: false },
      detail: "Inspection aborted",
    };
  }
  let release: (() => void) | undefined;
  let child: ChildProcess;
  try {
    release = reserveAcpWorker();
    child = processFactory(agent, cwd);
  } catch (error) {
    release?.();
    return {
      agent,
      installed: false,
      auth: { state: "unknown", accounts: [], methods: [], canCheckStatus: false, canLogout: false },
      detail: String(error instanceof Error ? error.message : error),
    };
  }
  child.stderr?.resume();
  const observed = { state: "unknown" as AgentAuthState, accounts: [] as AuthAccount[] };
  const connection = client({ name: "pace-acp-auth" })
    .onNotification(methods.client.auth.statusUpdate, ({ params }) => {
      observed.state = normalizeAuthState(params.state);
      if (Array.isArray(params.accounts)) observed.accounts = params.accounts;
    })
    .connect(ndJsonStream(
      Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>,
    ));
  const { race, dispose } = createAbortRace(timeoutMs, child, signal);
  try {
    const init = await race(connection.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        auth: { terminal: true },
        elicitation: { form: {}, url: {} },
      },
    }));
    const fallbackVersion = processFactory === spawnAcp
      ? resolveAgentLaunchDescriptorSync(agent).packageVersion
      : undefined;
    const compat = checkAcpInitCompatibility(agent, init.protocolVersion, init.agentInfo?.version || undefined, { fallbackVersion });
    const version = compat.version;
    if (!compat.ok) {
      return {
        agent,
        installed: true,
        ...(version ? { version } : {}),
        compatiblePlatform: compat.compatiblePlatform,
        compatibleProtocol: compat.compatibleProtocol,
        compatibleVersion: compat.compatibleVersion,
        auth: { state: "unknown", accounts: [], methods: [], canCheckStatus: false, canLogout: false },
        detail: compat.error,
      };
    }
    const authMethods = normalizeAuthMethods(init.authMethods);
    const canCheckStatus = Boolean(init.agentCapabilities?.auth?.status);
    const canLogout = Boolean(init.agentCapabilities?.auth?.logout);

    if (checkAuth && canCheckStatus) {
      try {
        const initial = await race(connection.agent.request(methods.agent.auth.status, {}));
        observed.state = normalizeAuthState(initial.state);
        if (Array.isArray(initial.accounts)) observed.accounts = initial.accounts;
      } catch { /* Keep unknown if initial status probe fails. */ }

      // Codex ACP resolves auth/status lazily during session/new (without running any model prompt).
      if (observed.state === "unknown") {
        try {
          await race(connection.agent.request(methods.agent.session.new, { cwd, mcpServers: [] }));
        } catch (error) {
          if (classifyAcpError(error) === "auth_required") observed.state = "unauthenticated";
        }
        try {
          const after = await race(connection.agent.request(methods.agent.auth.status, {}));
          const normalized = normalizeAuthState(after.state);
          if (normalized !== "unknown") observed.state = normalized;
          if (Array.isArray(after.accounts) && after.accounts.length) observed.accounts = after.accounts;
        } catch { /* Retain status observed from session/new or statusUpdate. */ }
      }
    }

    return {
      agent,
      installed: true,
      ...(version ? { version } : {}),
      compatiblePlatform: true,
      compatibleProtocol: true,
      compatibleVersion: true,
      auth: {
        state: observed.state,
        accounts: observed.accounts,
        methods: authMethods,
        canCheckStatus,
        canLogout,
      },
    };
  } catch (error) {
    return {
      agent,
      installed: false,
      auth: { state: "unknown", accounts: [], methods: [], canCheckStatus: false, canLogout: false },
      detail: String(error),
    };
  } finally {
    dispose();
    connection.close();
    try { await stopAcp(child, true); } finally { release(); }
  }
}

function selectAuthMethod(methodsList: readonly AgentAuthMethod[], requestedId?: string): AgentAuthMethod | undefined {
  if (requestedId) return methodsList.find(item => item.id === requestedId);
  const terminal = methodsList.find(item => item.type === "terminal");
  if (terminal) return terminal;
  const interactive = methodsList.find(item => /^(?:chat-gpt|oauth-personal|chat-gpt-device-code)$/i.test(item.id));
  return interactive ?? methodsList[0];
}

/**
 * Authenticate an agent strictly via ACP:
 * - For negotiated `type: "terminal"` methods (e.g. AGY `terminal-login` -> `agy acp --login`),
 *   launches the configured ACP invocation with negotiated args/env per ACP AuthMethodTerminal spec.
 * - For `type: "agent"` methods (e.g. Codex `chat-gpt` / `chat-gpt-device-code` / `api-key`),
 *   invokes ACP `authenticate` and handles request-scoped URL/form elicitations without logging secrets.
 */
export async function authenticateAcpAgent(
  agent: AcpAgent,
  options: {
    cwd?: string;
    methodId?: string;
    processFactory?: AcpProcessFactory;
    terminalLauncher?: TerminalAuthLauncher;
    onUrl?: (info: { message: string; url: string; elicitationId: string }) => void | Promise<boolean | void>;
    onForm?: (info: { message: string; requestedSchema: Record<string, unknown> }) => Promise<{ action: "accept"; content: Record<string, string | number | boolean | string[]> } | { action: "cancel" | "decline" }>;
    signal?: AbortSignal;
    timeoutMs?: number;
  } = {},
): Promise<AcpAuthResult> {
  const {
    cwd = process.cwd(),
    methodId,
    processFactory = spawnAcp,
    terminalLauncher = defaultTerminalAuthLauncher,
    onUrl,
    onForm,
    signal,
    timeoutMs = 5 * 60_000,
  } = options;
  if (signal?.aborted) return { ok: false, outcome: "cancelled", message: "Authentication cancelled" };

  let release: (() => void) | undefined;
  let child: ChildProcess;
  try {
    release = reserveAcpWorker();
    child = processFactory(agent, cwd);
  } catch (error) {
    release?.();
    return { ok: false, outcome: "failed", message: String(error instanceof Error ? error.message : error) };
  }
  child.stderr?.resume();

  const observed = { state: "unknown" as AgentAuthState };
  const activeUrls = new Map<string, { complete: () => void }>();
  const connection = client({ name: "pace-acp-authenticate" })
    .onNotification(methods.client.auth.statusUpdate, ({ params }) => {
      observed.state = normalizeAuthState(params.state);
    })
    .onNotification(methods.client.elicitation.complete, ({ params }) => {
      activeUrls.get(params.elicitationId)?.complete();
    })
    .onRequest(methods.client.elicitation.create, async ({ params }) => {
      if (signal?.aborted) return { action: "cancel" as const };
      if (params.mode === "url" && typeof params.url === "string" && typeof params.elicitationId === "string") {
        const elicitationId = params.elicitationId;
        let accepted = true;
        if (onUrl) {
          const decision = await onUrl({ message: params.message, url: params.url, elicitationId });
          if (decision === false) accepted = false;
        } else {
          console.log(`\n${params.message}\n${params.url}\n`);
        }
        if (!accepted) return { action: "cancel" as const };
        return new Promise(resolve => {
          const done = () => {
            if (!activeUrls.delete(elicitationId)) return;
            signal?.removeEventListener("abort", onAbort);
            resolve({ action: "accept" as const });
          };
          const onAbort = () => {
            if (!activeUrls.delete(elicitationId)) return;
            resolve({ action: "cancel" as const });
          };
          activeUrls.set(elicitationId, { complete: done });
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      }
      if (params.mode === "form" && onForm && typeof params.requestedSchema === "object" && params.requestedSchema !== null) {
        return onForm({ message: params.message, requestedSchema: params.requestedSchema as Record<string, unknown> });
      }
      return { action: "decline" as const };
    })
    .connect(ndJsonStream(
      Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>,
    ));

  const { race, dispose } = createAbortRace(timeoutMs, child, signal);
  let terminalMethodToRun: AgentAuthMethod | undefined;
  let chosenMethod: AgentAuthMethod | undefined;
  try {
    const init = await race(connection.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        auth: { terminal: true },
        elicitation: { form: {}, url: {} },
      },
    }));
    const fallbackVersion = processFactory === spawnAcp
      ? resolveAgentLaunchDescriptorSync(agent).packageVersion
      : undefined;
    const compat = checkAcpInitCompatibility(agent, init.protocolVersion, init.agentInfo?.version || undefined, { fallbackVersion });
    if (!compat.ok) {
      return {
        ok: false,
        outcome: "failed",
        message: compat.error ?? `${agent} ACP compatibility check failed`,
      };
    }
    const authMethods = normalizeAuthMethods(init.authMethods);
    chosenMethod = selectAuthMethod(authMethods, methodId);
    if (!chosenMethod) {
      return {
        ok: false,
        outcome: "unsupported",
        message: methodId
          ? `ACP auth method "${methodId}" is not advertised by ${agent}`
          : `${agent} did not advertise any ACP authentication methods`,
      };
    }

    if (chosenMethod.type === "terminal") {
      // Per ACP AuthMethodTerminal: MUST NOT pass terminal methods to `authenticate`;
      // close the discovery worker and run the configured ACP command with negotiated args/env.
      terminalMethodToRun = chosenMethod;
    } else {
      await race(connection.agent.request(methods.agent.authenticate, { methodId: chosenMethod.id }));
      if (init.agentCapabilities?.auth?.status) {
        try {
          const status = await race(connection.agent.request(methods.agent.auth.status, {}));
          observed.state = normalizeAuthState(status.state);
        } catch { /* Keep observed state. */ }
      }
      if (observed.state === "unauthenticated") {
        return { ok: false, outcome: "failed", method: chosenMethod, authState: observed.state, message: "Agent remained unauthenticated after ACP authenticate" };
      }
      return { ok: true, outcome: "authenticated", method: chosenMethod, authState: observed.state === "unknown" ? "authenticated" : observed.state };
    }
  } catch (error) {
    const cancelled = Boolean(signal?.aborted) || /cancelled/i.test(String(error));
    return {
      ok: false,
      outcome: cancelled ? "cancelled" : "failed",
      method: chosenMethod,
      message: String(error instanceof Error ? error.message : error),
    };
  } finally {
    for (const item of [...activeUrls.values()]) item.complete();
    dispose();
    connection.close();
    try { await stopAcp(child, true); } finally { release(); }
  }

  // Execute negotiated ACP terminal authentication outside the discovery worker lease.
  let executable: string;
  let args: string[];
  try {
    [executable, args] = acpLaunchSpec(agent, terminalMethodToRun.args ?? []);
  } catch (error) {
    if (options.terminalLauncher && error instanceof AgentNotInstalledError && agent === "agy") {
      executable = "agy";
      args = ["acp", ...(terminalMethodToRun.args ?? [])];
    } else {
      return { ok: false, outcome: "failed", method: terminalMethodToRun, message: String(error) };
    }
  }
  try {
    const code = await terminalLauncher(
      executable,
      args,
      { cwd, env: { ...process.env, ...(terminalMethodToRun.env ?? {}) } },
      signal,
    );
    if (code === 0) return { ok: true, outcome: "authenticated", method: terminalMethodToRun, exitCode: 0 };
    const cancelled = Boolean(signal?.aborted) || code === 130;
    return {
      ok: false,
      outcome: cancelled ? "cancelled" : "failed",
      method: terminalMethodToRun,
      exitCode: code,
      message: cancelled ? "Terminal authentication cancelled" : `ACP terminal authentication exited with code ${code}`,
    };
  } catch (error) {
    return { ok: false, outcome: "failed", method: terminalMethodToRun, message: String(error) };
  }
}

/** Log out an agent strictly via ACP `logout` when advertised. */
export async function logoutAcpAgent(
  agent: AcpAgent,
  cwd = process.cwd(),
  options: { processFactory?: AcpProcessFactory; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<AcpLogoutResult> {
  const { processFactory = spawnAcp, signal, timeoutMs = 15_000 } = options;
  if (signal?.aborted) return { ok: false, outcome: "failed", message: "Logout cancelled" };
  let release: (() => void) | undefined;
  let child: ChildProcess;
  try {
    release = reserveAcpWorker();
    child = processFactory(agent, cwd);
  } catch (error) {
    release?.();
    return { ok: false, outcome: "failed", message: String(error instanceof Error ? error.message : error) };
  }
  child.stderr?.resume();
  const connection = client({ name: "pace-acp-logout" }).connect(ndJsonStream(
    Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>,
  ));
  const { race, dispose } = createAbortRace(timeoutMs, child, signal);
  try {
    const init = await race(connection.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }));
    const fallbackVersion = processFactory === spawnAcp
      ? resolveAgentLaunchDescriptorSync(agent).packageVersion
      : undefined;
    const compat = checkAcpInitCompatibility(agent, init.protocolVersion, init.agentInfo?.version || undefined, { fallbackVersion });
    if (!compat.ok) {
      return {
        ok: false,
        outcome: "failed",
        message: compat.error ?? `${agent} ACP compatibility check failed`,
      };
    }
    if (!init.agentCapabilities?.auth?.logout) {
      return { ok: false, outcome: "unsupported", message: `${agent} does not advertise ACP logout` };
    }
    await race(connection.agent.request(methods.agent.logout, {}));
    return { ok: true, outcome: "logged_out" };
  } catch (error) {
    return { ok: false, outcome: "failed", message: String(error instanceof Error ? error.message : error) };
  } finally {
    dispose();
    connection.close();
    try { await stopAcp(child, true); } finally { release(); }
  }
}
