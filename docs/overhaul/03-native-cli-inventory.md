# A06 — Direct Native CLI & App Server Inventory

Audited at commit `9099c96` across `src/`, `scripts/`, `bin/`, `benchmark/`, `extensions/vscode/`, and `package.json`.

## 1. Prohibited Direct Native Agent Paths (Must Be Eliminated Before Final Release)

| File / Dependency | Native Mechanism Used | Production Callers | Target Stage | Replacement & Exit Criteria |
| --- | --- | --- | --- | --- |
| `src/integrations/codex-cli.ts` (`codexCommand`) | **Removed in P04** — file and `tests/codex-cli-resolution.test.ts` deleted. All MCP functions migrated in P03; `benchmark/isolation.ts` `isolatedAcp()` now fails closed cleanly rather than invoking native `codex sandbox`. | **0 callers** | `P04` (**Done**) | Static guard in `tests/external-mcp.test.ts` enforces file removal and zero `codexCommand` / `@openai/codex` / `codex sandbox` references. |
| `src/integrations/agent-login.ts` (`agentLoginStatus`, `runAgentLogin`, `runAgentLogout`, `inspectAgentInstallation`) | **Migrated in P02 to strict ACP; P04 catalog integrated** (`acp-auth.ts`: `initialize`, `auth/status`, `authenticate`, negotiated ACP terminal auth `agy acp --login`, `logout`, plus `resolveAgentLaunchDescriptorSync` & `verifyAgentHandshake` in `src/integrations/install/`). Zero native `--version`/`login`/`usage` CLI calls remain. | `src/entrypoints/startup-setup.tsx`, `src/components/app/info-commands.ts` (`/agents`), `src/integrations/usage.ts` (`readInstalledUsage`) | `P02` (**Done**) / `P04` (**Done**) | Static guards in `tests/acp-auth.test.ts` and `tests/agent-installer.test.ts` enforce zero direct native CLI spawns or `--version` probes. |
| `src/integrations/usage.ts` (`readUsageLimits` for `agy`) | **Migrated in P03 to strict ACP `/usage`** (`agent-status.ts` `readAgyUsage()` + `parseAgyAcpUsage()`). Zero `execFile('agy', ['usage', '--json'])` calls remain. | `src/components/app/useUsage.ts`, `src/remote/domain.ts`, `src/integrations/agent-runtime.ts` | `P03` (**Done**) | Static guard in `tests/agent-usage.test.tsx` enforces zero `child_process`/`execFile`/`agy usage --json` in `usage.ts`. |
| `package.json` `"@openai/codex"` & `"@agentclientprotocol/codex-acp"` | **Detached in P04** — removed both from `package.json` and `package-lock.json`; `@agentclientprotocol/codex-acp@2.13.0` is now installed optionally into `<PACE_HOME>/agents/codex` via `S01` (`pace agents install codex`) or detected when user-managed. | None (`tests/npm-package.test.ts` enforces absence) | `P04` (**Done**) | Verified clean `npm pack` + isolated sandbox `npm install` excludes both packages and boots cleanly with zero unselected agents. |
| `src/integrations/codex-events.ts` | Legacy App Server JSON-RPC item/diff/plan parser | **0 production callers**; only `tests/file-change-render.test.tsx`, `tests/tasks.test.ts` | `P05` / `P06` / `P11` | Migrate tests to ACP fixtures (`acp-content.ts` / `acp-runner.ts`), delete `codex-events.ts`. |
| `src/integrations/image-input.ts` | Legacy App Server `{ type: "localImage" }` input builder | **0 production callers**; only `tests/pasted-images.test.ts` | `P09` / `P11` | Migrate test to `acp-runner.ts` / `acp-content.ts`, delete `image-input.ts`. |
| `src/entrypoints/cli-app.tsx` (lines 37, 94) & `src/components/app/info-commands.ts` (lines 72, 91-92) | Stale `"Codex App Server"` text in `--help` / `doctor` and native `agy mcp` advice | CLI `--help`, `pace doctor`, `/mcp`, `/context` | `P10` (`S03`) | Update copy to reflect ACP architecture and Pace-owned MCP/context views. |

## 2. Special Boundary Item (Benchmark Infrastructure)

| File | Mechanism | Classification & Plan |
| --- | --- | --- |
| `src/benchmark/isolation.ts` | `isolatedCommand()` uses Linux `bwrap` (`--unshare-pid --unshare-ipc --unshare-net`); `isolatedAcp()` fails closed with `ACP_BENCHMARK_ISOLATION_BLOCKED_REASON` (`codexCommand()` removed in `P04`). | **Resolved in P04.** Removed `codexCommand()` and `codex sandbox --permission-profile`; `isolatedCommand()` remains on Linux `bwrap`, while `isolatedAcp()` and memory benchmark `preflight()` fail closed until an agent-independent per-tool sandbox exists. |

## 3. Permitted ACP Transport & Transitional Data-Only Compatibility

| File | Mechanism | Classification | Status |
| --- | --- | --- | --- |
| `src/integrations/acp-process.ts` | Spawns verified launch descriptor from `src/integrations/install/descriptors.ts` (Pace-managed `<PACE_HOME>/agents/codex`, user-managed `codex-acp`, or `agy acp --stdio --process-per-session`) | **Permitted ACP transport launcher** | Refactored in `P04` (`S01`) to consume declarative catalog descriptors with explicit ownership and platform/version checks. |
| `src/integrations/agent-status.ts` | Runs ACP `initialize` → `session/new` → verifies `available_commands_update` → `session/prompt("/status" | "/usage")` (never prompts if command unadvertised) | **ACP transport** (agent-specific local slash command; zero model inference) | Verified in `P03`: neither `codex-acp@2.13.0` nor `agy acp@1.5.32` exposes a typed quota RPC; retain command-gated slash-command parsing. |
| `src/integrations/agent-runtime.ts` (`resumeReference`) | Maps stored `codex/app-server` ref to `codex/acp` ref | **Data-only migration** (never launches App Server) | Retain as pure data compatibility. |
| `src/shared/config.ts` (`migrateCodexRoute`), `src/core/session-record.ts`, `src/core/legacy-conversations.ts`, `src/core/routing/pricing.ts` | Migrates/attributes historical `app-server` records | **Data-only compatibility** | Retain as pure data compatibility. |

## 4. Permitted Pace-Owned Subprocesses (Outside A06 Agent Prohibition)

These invoke local OS/user/Pace-owned tools rather than coding-agent CLIs:
- `src/components/shell-runner.ts` — user `!` Bash mode
- `src/core/file-edits.ts`, `src/core/rules.ts`, `src/core/task-execution.ts` — `git` operations
- `src/core/system/links.ts`, `src/components/pasted-images.ts`, `src/entrypoints/cli-app.tsx` (`clear`/`cls`) — OS desktop/clipboard/terminal helpers
- `src/remote/security.ts` — `openssl` self-signed cert generation
- `src/core/vex/client.ts`, `bin/vex.js`, `bin/jev.js` — Pace-owned `@sidearker/vex-mcp` process
- `src/integrations/basic-memory.ts` — Pace project memory backend (`basic-memory`)
- `src/benchmark/{service,worker,isolation,memory-dataset,drivers/fresh-completion}.ts`, `src/entrypoints/benchmark-provenance.ts` — `bwrap`, `git`, benchmark workers
- `src/core/network/monitor.ts` + `src/core/usage-retry.ts` — provider-neutral shared `NetworkMonitor` (`os.networkInterfaces()` + bounded single-flight reachability probe replacing the legacy Codex-only `api.openai.com` probe).

## 5. Identified Protocol Blockers & Escalation Points

1. **AGY & Codex Account Quotas (`agy usage --json` removed in P03)**: Probed live `codex-acp@2.13.0` and `agy acp@1.5.32` — neither advertises a typed account quota RPC (`agy` `_meta.antigravity` exposes `turnUsage` and `tier` only). Both advertise `/status` / `/usage` via `available_commands_update` and serve local zero-inference quota output over ACP. `agent-status.ts` gates prompt dispatch on `available_commands_update` to prevent accidental model inference, and `usage.ts` enforces strict timezone parsing and stale-data retention.
2. **AGY Auth Status (`auth/status`) — Resolved in P02**: Verified live that `agy acp@1.5.31`+ advertises `terminal-login` (`type: "terminal"`, `args: ["--login"]`) when client advertises `auth: { terminal: true }`, plus `logout` and `agent` auth methods, while omitting `auth.status`. `acp-auth.ts` launches `agy acp --login` via ACP `AuthMethodTerminal` spec and keeps pre-prompt auth state honestly `"unknown"`.
3. **External MCP OAuth, CRUD, Codex Discovery & Reconciliation (`A03` / `P03`) — Resolved & Hardened in P03**: Implemented Pace-owned generic MCP registry (`~/.pace/mcp.json`) + server-ID/endpoint-bound `0600` credentials store (`~/.pace/mcp-credentials.json`) with cross-process locking, dual-file rollback, strict storage errors, and secret redaction; explicit non-destructive idempotent Codex `config.toml` migration (preserving public HTTP servers and auditing unsupported TOML options); Codex-native `config.toml` collision avoidance in `buildSessionMcpServers` (verified live that `codex-acp@2.13.0` loads `config.toml` directly and shadows same-named ACP entries); OAuth 2.1/PKCE with exact `state`, bounded timeout, and SDK `refreshAuthorization`; negotiated-capability `McpManager.tsx` with masked `PasswordInput`, keyboard editing/scope/agents, verification invalidation, and live in-session status; and ACP `mcpServers[]` wiring across `session/new`, `session/load`, and `reconcileSession()`. Verified live tool calls on both Codex `2.13.0` and AGY `1.5.32`.
