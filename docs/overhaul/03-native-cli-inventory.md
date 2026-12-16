# A06 — Direct Native CLI & App Server Inventory

Audited at commit `9099c96` across `src/`, `scripts/`, `bin/`, `benchmark/`, `extensions/vscode/`, and `package.json`.

## 1. Prohibited Direct Native Agent Paths (Must Be Eliminated Before Final Release)

| File / Dependency | Native Mechanism Used | Production Callers | Target Stage | Replacement & Exit Criteria |
| --- | --- | --- | --- | --- |
| `src/integrations/codex-cli.ts` (`codexCommand` only; MCP functions removed in P03) | **Migrated in P03** — `runMcpCommand`, `listMcpServers`, `executeMcpCommand`, `readMcpServers` removed; production MCP now uses Pace-owned `src/core/mcp/` + `src/integrations/mcp-service.ts`. Only `codexCommand()` remains for `benchmark/isolation.ts` (`P04`). | `src/benchmark/isolation.ts` only | `P03` (**Done** for MCP) / `P04` (`codexCommand`) | Static guard in `tests/external-mcp.test.ts` enforces zero `codex mcp` / `agy mcp` calls in production; remove `codexCommand()` in `P04`. |
| `src/integrations/agent-login.ts` (`agentLoginStatus`, `runAgentLogin`, `runAgentLogout`, `inspectAgentInstallation`) | **Migrated in P02 to strict ACP** (`acp-auth.ts`: `initialize`, `auth/status`, `authenticate`, negotiated ACP terminal auth `agy acp --login`, `logout`). Zero native `--version`/`login`/`usage` CLI calls remain. | `src/entrypoints/startup-setup.tsx`, `src/components/app/info-commands.ts` (`/agents`), `src/integrations/usage.ts` (`readInstalledUsage`) | `P02` (**Done**) / `P04` (`S01` catalog) | Static guard in `tests/acp-auth.test.ts` enforces zero direct native CLI spawns; optional installer catalog refactor remains for `P04`. |
| `src/integrations/usage.ts` (`readUsageLimits` for `agy`) | **Migrated in P03 to strict ACP `/usage`** (`agent-status.ts` `readAgyUsage()` + `parseAgyAcpUsage()`). Zero `execFile('agy', ['usage', '--json'])` calls remain. | `src/components/app/useUsage.ts`, `src/remote/domain.ts`, `src/integrations/agent-runtime.ts` | `P03` (**Done**) | Static guard in `tests/agent-usage.test.tsx` enforces zero `child_process`/`execFile`/`agy usage --json` in `usage.ts`. |
| `package.json` `"@openai/codex": "0.160.0"` + `"@agentclientprotocol/codex-acp": "2.13.0"` | Direct npm dependency coupling | `codex-cli.ts`, `agent-login.ts`, `acp-process.ts`, `isolation.ts` | `P04` (`S01`) / `P11` | Remove direct `@openai/codex` dependency; move `@agentclientprotocol/codex-acp` to optional verified installer catalog (`S01`) once `codexCommand()` callers are migrated. |
| `src/integrations/codex-events.ts` | Legacy App Server JSON-RPC item/diff/plan parser | **0 production callers**; only `tests/file-change-render.test.tsx`, `tests/tasks.test.ts` | `P05` / `P06` / `P11` | Migrate tests to ACP fixtures (`acp-content.ts` / `acp-runner.ts`), delete `codex-events.ts`. |
| `src/integrations/image-input.ts` | Legacy App Server `{ type: "localImage" }` input builder | **0 production callers**; only `tests/pasted-images.test.ts` | `P09` / `P11` | Migrate test to `acp-runner.ts` / `acp-content.ts`, delete `image-input.ts`. |
| `src/entrypoints/cli-app.tsx` (lines 37, 94) & `src/components/app/info-commands.ts` (lines 72, 91-92) | Stale `"Codex App Server"` text in `--help` / `doctor` and native `agy mcp` advice | CLI `--help`, `pace doctor`, `/mcp`, `/context` | `P10` (`S03`) | Update copy to reflect ACP architecture and Pace-owned MCP/context views. |

## 2. Special Boundary Item (Benchmark Infrastructure)

| File | Mechanism | Classification & Plan |
| --- | --- | --- |
| `src/benchmark/isolation.ts` (lines 8, 41, 58-59) | Imports `codexCommand()` from `codex-cli.ts` to run `codex sandbox --permission-profile ...` for deterministic Linux benchmark sandbox probes (no model call, no agent session). | **Disapproved as a long-term exception (P00 review).** In `P04`, audit every caller of `codexCommand` and decouple benchmark isolation from native Codex before removing `@openai/codex` using an agent-independent isolation mechanism with equivalent enforced safety (e.g., `bwrap`), or block the benchmark cleanly rather than weakening sandboxing. `P11` requires zero direct native agent CLI/App Server invocations, including benchmark/debug paths. |

## 3. Permitted ACP Transport & Transitional Data-Only Compatibility

| File | Mechanism | Classification | Status |
| --- | --- | --- | --- |
| `src/integrations/acp-process.ts` | Spawns `@agentclientprotocol/codex-acp` (Node) or `agy acp --stdio --process-per-session` | **Permitted ACP transport launcher** | Refactor in `P04` (`S01`) to consume verified launch descriptors from optional agent catalog. |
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
