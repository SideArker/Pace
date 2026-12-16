# 00A / 00B — Repository Architecture Audit, Target Map & Rules

Audited at commit `9099c96` (`overhaul/p00-baseline`).

## 1. Repository Inventory

| Area | Files | Notes |
| --- | --- | --- |
| `src/components/` | 53 direct + 27 TS/TSX (plus `README.md`) in `src/components/app/` (80 code files) | Flat component & panel directory; 12 separate `useInput` calls; `PanelFrame` used in only 6 panels |
| `src/core/` | 35 direct + 20 in `memory/`, `routing/`, `system/`, `vex/` (55 total) | `orchestrator.ts` (695 LOC), `sessions.ts` (648 LOC), `session-record.ts` (514 LOC), `file-edits.ts` (338 LOC) |
| `src/integrations/` | 15 | ACP runner/state/semantics/content/process + legacy native CLI modules (`codex-cli.ts`, `codex-events.ts`, `agent-login.ts`, `usage.ts`, `image-input.ts`) |
| `src/remote/` | 8 | `domain.ts` (533 LOC), `server.ts`, `session-projection.ts`, `protocol.ts`, `security.ts`, `push.ts`, `interaction-history.ts`, `pairing-link.ts` |
| `src/benchmark/` | 17 | Catalog, drivers (`fresh-completion`, `memory`), isolation, storage, results, worker |
| `src/entrypoints/` | 8 | `cli.ts`, `cli-app.tsx`, `startup-setup.tsx`, `benchmark-cli.tsx`, `benchmark-provenance.ts`, `terminal-options.ts`, plus 2 dead routing files |
| `src/shared/` | 6 | `types.ts` (297 LOC), `config.ts`, `colors.ts`, `agents.ts`, `usage.ts`, `version.ts` |
| `tests/` | 124 test suites + 2 helpers + 7 files in `tests/fixtures/` (133 total) | Flat directory; needs domain grouping in `P11` |
| `extensions/vscode/` | 4 src + 3 tests | Independent package (`pace-plan-reader`); reads Markdown plans/artifacts only |
| `scripts/`, `bin/` | 4 scripts, 2 bins | `live-smoke.ts`, `acp-live-smoke.ts`, `routing-live-smoke.ts`, `rules-smoke.ts`; `bin/vex.js`, `bin/jev.js` |

### Production Entrypoints & Dynamic Paths

- `package.json` `"bin"`: `pace` → `dist/entrypoints/cli.js`, `vex` → `bin/vex.js`, `jev` → `bin/jev.js`
- `src/entrypoints/cli.ts`: dispatches `benchmark` (dynamic `benchmark-cli.js`), `mcp` (dynamic `codex-cli.js`), or `cli-app.js`
- `src/entrypoints/cli-app.tsx`: handles `--version`, `--help`, `set-key`, `setup`, `doctor`, `sessions`, `reconnect`, `remote [start|status]`, `exec`, `--setup`, or interactive Ink `<App />`
- Dynamic subprocess spawns in `src/`:
  - `src/benchmark/service.ts` spawns `dist/benchmark/worker.js` (runtime-reachable worker)
  - `src/integrations/acp-process.ts` spawns `@agentclientprotocol/codex-acp` (via `createRequire`) and `agy acp --stdio --process-per-session`
  - `src/core/vex/client.ts` spawns `@sidearker/vex-mcp` (via `createRequire` or `VEX_SERVER_PATH`)
  - `src/integrations/basic-memory.ts` spawns `basic-memory`

## 2. Dependency Graph, Cycles & Boundary Violations

Reproducing the dependency analysis against emitted runtime JS (`dist/**/*.js`) and TypeScript source (`import` / `export` / dynamic `import()`, distinguishing `import type` from emitted runtime edges) across all 189 TypeScript/TSX modules in `src/` revealed:

1. **12-file runtime Strongly Connected Component (cycle)** (compared to the 44-file combined source+type SCC reported in initial P00 static regex):
   - Emitted runtime cycle: `core/checkpoint.ts`, `core/legacy-conversations.ts`, `core/memory/{access,config,global,resolved}.ts`, `core/operations.ts`, `core/routing/pricing.ts`, `core/session-record.ts`, `core/sessions.ts`, `core/task-execution.ts`, `integrations/basic-memory.ts`.
   - Driven by `sessions.ts` ↔ `session-record.ts` (via `checkpoint.ts` / `operations.ts` / `legacy-conversations.ts`) and `core/memory/access.ts` ↔ `integrations/basic-memory.ts` (`basic-memory.ts` imports `sessions.ts` & `memory/config.ts`).
2. **UI cycle check**: `src/components/Transcript.tsx` ↔ `src/components/shell-runner.ts` is **type-only** (`shell-runner.ts` uses `import type { Line } from "./Transcript.js"`), **not** an emitted runtime cycle.
3. **15 cross-layer boundary violations** (**7 emitted runtime** + **8 type-only**):
   - **Runtime (`core -> integrations`, 7 edges)**: `core/exec.ts` → `integrations/agent-runtime.ts`, `core/exec.ts` → `integrations/usage.ts`, `core/memory/{access,setup,snapshot}.ts` → `integrations/basic-memory.ts`, `core/orchestrator.ts` → `integrations/usage.ts`, `core/workflow-stages.ts` → `integrations/usage.ts`.
   - **Type-only (8 edges)**: 6 in `shared/types.ts` (`core/{agent,orchestrator,process-lock,prompt-trace,routing/pricing}.ts`, `integrations/acp-state.ts`), 1 in `core/agent.ts` → `integrations/acp-state.ts`, 1 in `core/usage-retry.ts` → `integrations/usage.ts`.
4. **UI fragmentation**:
   - `PanelFrame` is used by only 6 screens (`BenchmarkManager`, `McpManager`, `MemoryManager`, `RulesManager`, `StartupSetup`, `ThemeManager`), while 10+ other panels/menus (`FileDiffPanel`, `PlanReaderPanel`, `RemoteManager`, `QuestionPanel`, `ApprovalPanel`, `BottomPanel`, `ConversationPicker`, `ModelMenu`, `UsageMenu`, `ResumeMenu`) roll their own framing.
   - `useInput` was registered in 12 separate files (migrated in P01 to a single central `FocusProvider` / `KeybindingRegistry`).
   - Hardcoded hex colors outside `src/shared/colors.ts` existed in `Composer.tsx` (`#000000`, `#D97706`) and `Header.tsx` (`#2DD4BF`, `#38BDF8`, `#4ADE80`, `#59E6A7`) — refactored to semantic tokens in P01.

## 3. Oversized / Mixed-Responsibility Modules (>= 300 LOC)

| File | LOC | Primary Mixed Responsibilities | Target Split Stage |
| --- | --- | --- | --- |
| `src/core/orchestrator.ts` | 695 | Turn lifecycle, routing setup, workflow orchestration, execution handoff, checkpoint trigger | `P02` / `P11` |
| `src/core/sessions.ts` | 648 | Store persistence, project listing, metadata cache, file locking, session mutations | `P02` / `P11` |
| `src/integrations/acp-runner.ts` | 569 | Connection setup, capability checks, event translation, chunk buffering, elicitation/approval | `P02` |
| `src/remote/domain.ts` | 533 | Remote RPC handlers, session control, approvals/questions, live subscriptions | `P07` |
| `src/core/session-record.ts` | 514 | Schema v2 parsing, validation, legacy route migration, normalization | `P02` |
| `src/integrations/usage.ts` | 449 | Quota parsing (`codex` status + `agy` JSON), filtering, caching, warnings | `P03` |
| `src/components/useAppInput.ts` | 433 | Global/composer/picker/menu/review keyboard dispatch mixed together | `P01` |
| `src/components/turn-runner.ts` | 415 | Progress-to-transcript mapping, retry timers, queue runner, usage refresh | `P05` / `P06` |
| `src/components/PlanReaderPanel.tsx` | 396 | Plan parsing/sections + fullscreen panel framing + inline comments + input | `P08` |
| `src/components/app/submit.ts` | 382 | Slash command parsing, routing dispatch, prompt enqueueing, mode switches | `P06` / `P10` |
| `src/components/Transcript.tsx` | 365 | Transcript line types, formatting, Ink rendering, activity display | `P05` |
| `src/core/file-edits.ts` | 338 | Git snapshots, diff generation, file review locking, accept/reject/undo | `P08` |
| `src/components/app/useModelRouting.ts` | 315 | Model catalog loading, manual wizard state, menu filtering, persistence | `P02` / `P07` |

## 4. Suspicious & Unreferenced Module Classification

Every module unreferenced from production CLI entrypoints (`cli.ts`, `benchmark-cli.tsx`, `bin/*`) was verified before classification:

| Module | LOC | Importers | Classification | Action & Stage |
| --- | --- | --- | --- | --- |
| `src/entrypoints/routing-summary.ts` | 65 | None (0 in `src/`, `tests/`, `scripts/`) | **Confirmed dead** | Delete in `P11` (or after confirming unused by external scripts) |
| `src/entrypoints/routing-types.ts` | 53 | Only `routing-summary.ts` | **Confirmed dead** | Delete with `routing-summary.ts` in `P11` |
| `src/integrations/codex-events.ts` | 90 | Only `tests/file-change-render.test.tsx`, `tests/tasks.test.ts` | **Confirmed dead legacy App Server** | Replace test dependencies with ACP fixtures, delete in `P05`/`P06`/`P11` |
| `src/integrations/image-input.ts` | 14 | Only `tests/pasted-images.test.ts` | **Confirmed dead legacy App Server** (`localImage`) | Migrate test to `acp-content.ts`, delete in `P09`/`P11` |
| `src/components/transcript-cache.ts` | 41 | Only `tests/transcript-cache.test.ts` | **Orphaned UI utility** | Evaluate in `P05` (`TranscriptViewport`); reuse or delete with test |
| `src/benchmark/worker.ts` | 55 | `tests/benchmark-driver-smoke.test.ts` | **Runtime dynamic** | Spawned as subprocess by `src/benchmark/service.ts` (`dist/benchmark/worker.js`) — keep |
| `src/benchmark/drivers/memory.ts` | 119 | `worker.ts`, `memory-benchmark.test.ts` | **Runtime dynamic** (via worker) | Keep |
| `src/benchmark/memory-prepare.ts` | 70 | `drivers/memory.ts`, `memory-benchmark.test.ts` | **Runtime dynamic** (via worker) | Keep |
| `src/benchmark/memory-agent.ts` | 25 | `drivers/memory.ts`, `memory-prepare.ts` | **Runtime dynamic** (via worker) | Keep |

## 5. Target Folder Map & Incremental Migration Sequence

### Target Structure (Incremental Adoption across `P01`–`P11`)

```text
src/
  shared/           # Pure contracts, semantic config/types/colors/version (imports shared/* only)
  core/
    sessions/       # Store, revisions, process locks, legacy import, session records
    execution/      # Orchestrator, task execution, checkpoints, file-edits, public-transcript
    routing/        # Router, pricing, routing-prompts, vex client/decisions
    memory/         # Access, config, global, resolved, setup, snapshot (via memory port)
    system/         # Artifacts, links, git, folders, keys, skills, command-protection
  integrations/
    acp/            # Process launcher, runner, state, semantics, content, capabilities, auth
    mcp/            # Pace-owned generic MCP config/auth/session wiring
    usage/          # Quota readers & cache
    install/        # Optional agent installer & catalog (S01)
    memory/         # basic-memory CLI adapter + pace-memory-mcp HTTP bridge
  ui/
    theme/          # Semantic tokens + 10 themes + capabilities (from shared/colors.ts)
    primitives/     # Panel, ManagerShell, Dialog, List, TextInput, StatusBadge, KeyHint, Toast, Divider, ProgressBar, DiffViewer, FileTree
    input/          # KeybindingRegistry, FocusManager, clipboard, mouse
    layouts/        # FullscreenShell, InlineShell, TranscriptViewport, AdaptiveDock
    features/       # Transcript, Composer, Dock (Conversations/Queue/Usage/Tasks), Settings, Review, PlanReader, Managers, Setup
    app/            # App controller, state, lifecycle, command registry
  remote/           # Protocol v2, server, domain, projection, security, push
  benchmark/        # Debug-only benchmark engine & drivers
  entrypoints/      # CLI dispatch, non-interactive exec, setup launcher, remote/doctor/sessions
tests/              # Grouped by domain/feature in P11 (unit, integration, ui, acp, remote, benchmark, fixtures)
```

### Migration Sequence

- **P01**: Add `src/ui/{theme,primitives,input,features}` (`KeybindingRegistry`, `FocusProvider`, semantic theme tokens, shared primitives, `ShortcutHelpModal`) and migrate all 12 `useInput` owners through one keyboard/focus dispatch model. Activate automated architecture checker (`npm run arch:check` in `release:check` & CI) with explicit baseline exceptions (`scripts/arch-baseline.json`) and zero exceptions allowed for `src/ui/`. Existing inline `AppView` keeps working.
- **P02**: Consolidate `src/integrations/acp/` (`AgentCapabilityService`, ACP auth/config/mode/commands); decouple `core` from `integrations` via service interfaces (`AgentRunner`, `UsageProvider`, `MemoryBackend`).
- **P03**: Migrate MCP, usage/quotas, memory services behind `integrations/{mcp,usage,memory}`.
- **P04**: Add `integrations/install/` optional agent installer & catalog; detach mandatory `@openai/codex` / `@agentclientprotocol/codex-acp` install coupling when verified.
- **P05–P09**: Build `ui/layouts/` & `ui/features/` incrementally (`Transcript` → `Composer` & `Dock` → `ManagerShell` + `Settings` + `Dialogs` → `Review` & `PlanReader` → `Attachments` + `Clipboard` + `Mouse`), deleting replaced UI code as each screen migrates.
- **P10**: Build `Setup 2.0` on shared primitives + unified command registry (`S03`).
- **P11**: Final repository restructuring (`components/` → `ui/`, `tests/` domain folders), remove confirmed dead modules (`routing-summary.ts`, `routing-types.ts`, `codex-events.ts`, `image-input.ts`), enable CI architecture & quality gates.

## 6. Enforceable Architecture Rules (`00B` Foundation)

*(Detailed rules live here rather than modifying repository `AGENTS.md`.)*

1. **Dependency Direction**:
   - `shared/` MUST NOT import from `core/`, `integrations/`, `ui/`, `components/`, `remote/`, or `benchmark/`.
   - `core/` MUST NOT import from `ui/`, `components/`, `entrypoints/`, `remote/`, or `benchmark/`; `core/` accesses `integrations/` only through core-defined interfaces/ports.
   - `integrations/` MUST NOT import from `ui/`, `components/`, `entrypoints/`, or `benchmark/`.
   - `ui/primitives/` and `ui/theme/` MUST NOT import feature state or `core/` persistence.
2. **Component-First & Single Source of Truth**:
   - Fullscreen and inline layouts MUST share feature components, selectors, transcript projection, settings store, keybinding registry, and ACP services — only layout/viewport strategies differ.
   - Every new screen/panel MUST compose shared primitives (`PanelFrame`/`ManagerShell`, `Dialog`, `KeyHint`, `StatusBadge`, `Toast`) rather than registering standalone `useInput` handlers or hardcoding hex colors.
3. **Strict ACP Boundary**:
   - No direct agent CLI invocations (`codex`, `agy` non-ACP subcommands) or App Server RPC in production paths; unsupported agent capabilities are surfaced explicitly via capability state.
4. **Verification Gate**:
   - Run `npm run arch:check` (`tsx scripts/arch-check.ts`) on every stage and in CI (`npm run release:check`). It parses runtime vs type-only dependencies in `src/`, verifies against `scripts/arch-baseline.json` (each baseline exception lists its owning stage `P02`/`P03` and removal criterion), and fails on any new runtime cycle, new prohibited edge, zero-exception violation in `src/ui/`, or stale retired baseline entry.
   - Every stage PR must verify typechecks, `arch:check`, full regression suite, isolated build/pack smoke, and zero unapproved regressions.
