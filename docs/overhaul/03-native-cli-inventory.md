# A06 — Direct Native CLI & App Server Inventory

Audited at commit `9099c96` across `src/`, `scripts/`, `bin/`, `benchmark/`, `extensions/vscode/`, and `package.json`.

## 1. Prohibited Direct Native Agent Paths (Must Be Eliminated Before Final Release)

| File / Dependency | Native Mechanism Used | Production Callers | Target Stage | Replacement & Exit Criteria |
| --- | --- | --- | --- | --- |
| `src/integrations/codex-cli.ts` (`runMcpCommand`, `listMcpServers`, `executeMcpCommand`, `readMcpServers`) | Spawns `@openai/codex/bin/codex.js mcp ...` | `src/entrypoints/cli.ts` (`pace mcp`), `src/components/McpManager.tsx`, `src/components/app/info-commands.ts` (`/mcp list`) | `P03` (`A03`) | Replace with Pace-owned generic MCP config/auth service passing `mcpServers` over ACP `session/new` & `session/load`. Zero calls to `codex mcp`. |
| `src/integrations/agent-login.ts` (`agentLoginStatus`, `runAgentLogin`, `runAgentLogout`, `inspectAgentInstallation`) | **Migrated in P02 to strict ACP** (`acp-auth.ts`: `initialize`, `auth/status`, `authenticate`, negotiated ACP terminal auth `agy acp --login`, `logout`). Zero native `--version`/`login`/`usage` CLI calls remain. | `src/entrypoints/startup-setup.tsx`, `src/components/app/info-commands.ts` (`/agents`), `src/integrations/usage.ts` (`readInstalledUsage`) | `P02` (**Done**) / `P04` (`S01` catalog) | Static guard in `tests/acp-auth.test.ts` enforces zero direct native CLI spawns; optional installer catalog refactor remains for `P04`. |
| `src/integrations/usage.ts` (`readUsageLimits` for `agy`) | `execFile('agy', ['usage', '--json'])` | `src/components/app/useUsage.ts`, `src/remote/domain.ts`, `src/core/orchestrator.ts` | `P03` (`A07`) | **Blocker check in P03**: verify whether `agy acp` exposes quota via ACP extension or report gap to owner; remove direct `agy usage --json`. *(Note: Codex path uses ACP `/status` via `agent-status.ts`, which is ACP transport, though text-parsed.)* |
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
| `src/integrations/agent-status.ts` | Runs ACP `initialize` → `session/new` → `session/prompt("/status")` | **ACP transport** (agent-specific text parse) | Keep until `P03`/`A07` evaluates typed ACP quota/account alternatives. |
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

1. **AGY Quota (`agy usage --json`)**: `agy acp@1.5.31` does not currently advertise a standard or `_meta` quota RPC during `initialize` / `session/new`. Needs verification against `agy acp` internals or owner decision before `P03` removes `usage.ts`'s `execFile('agy', ['usage', '--json'])`.
2. **AGY Auth Status (`auth/status`) — Resolved in P02**: Verified live that `agy acp@1.5.31` advertises `terminal-login` (`type: "terminal"`, `args: ["--login"]`) when client advertises `auth: { terminal: true }`, plus `logout` and `agent` auth methods, while omitting `auth.status`. `acp-auth.ts` launches `agy acp --login` via ACP `AuthMethodTerminal` spec and keeps pre-prompt auth state honestly `"unknown"`.
3. **Codex External MCP OAuth, CRUD & Reconciliation (`A03` / `P03`)**: `codex-acp@2.13.0` supports `mcpCapabilities: { acp: true, http: true }` and `agy acp@1.5.31` supports `{ http: true }` on `session/new`/`session/load`, while existing Pace `McpManager` writes Codex's native config via `codex mcp`. Additionally, `AcpRunner.reconcileSession()` currently passes `mcpServers: []` on recovery `session/load` (`src/integrations/acp-runner.ts`). `P03` (`A03`) must define the Pace-owned generic MCP config/auth store, migration path for existing Codex MCP entries, and pass applicable MCP server descriptors across `session/new`, `session/load`, and recovery/reconciliation.
