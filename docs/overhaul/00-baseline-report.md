# P00 — Baseline & Audit Report

- **Stage**: `P00 — Baseline & audit` (Stage 00/11)
- **Base commit**: `9099c96` (`Bugfix: correct ACP update semantics and session lifecycles`, 1 commit ahead of `origin/main` `c841d1f`)
- **Isolated worktree**: `/home/SideArker/Projects/Pace-overhaul` (branch `overhaul/p00-baseline`)
- **Live installation untouched**: `/home/SideArker/Projects/Pace/dist` and `~/.pace/v2` were not modified.

## 1. Baseline Checks & Results

| Check | Command (isolated worktree) | Outcome | Details |
| --- | --- | --- | --- |
| Build | `npm run build` | Pass | Compiled `src/` into worktree `dist/` via `tsc` |
| Benchmark typecheck | `npm run benchmark:check` | Pass | `tsc -p benchmark/tsconfig.json` |
| Live-smoke typecheck | `npm run test:live:check` | Pass | `tsc -p scripts/tsconfig.json` |
| Full CLI test suite | `npm test` | **124 passed / 124 files** (**1263 passed / 1263 tests**) | After fixing pre-existing stale `/usage` assertions in [tests/composer.test.ts](../../tests/composer.test.ts) (see §2) |
| VS Code extension | `npm --prefix extensions/vscode test` | Pass | `tsc -p .` + 3/3 tests in `extensions/vscode/tests/*.test.cjs` |
| Package tarball | `npm pack` (to temp dir) | Pass | 221 files, 1.2 MB compressed, 2.3 MB unpacked; `dist/`, `bin/`, `skills/`, `versions.json`, `routing-prompts.default.json` present |
| Non-TTY CLI smoke | `cli.js --version`, `--help`, `sessions`, `exec` (no prompt) | Pass | `pace 1.1.0`; `sessions` exits 0 (`No saved conversations.`); `exec` without prompt exits 2 |
| PTY inline baseline | `40x10`, `80x24`, `120x40` (valid `config.json`), `80x24` (empty `HOME`) | Pass | Renders inline composer/status/dock (`Codex Usage`) or `Pace setup · 1/6 · Agents`; `Ctrl+C` twice exits cleanly (`rc: 0`) |
| Isolated ACP handshake | `codex-acp@2.13.0` (unauthed + copied `auth.json`), `agy acp@1.5.31` | Pass | Both respond to `initialize` (`protocolVersion: 1`) and `session/new` when authenticated; see [02-acp-coverage-matrix.md](02-acp-coverage-matrix.md) |

### Unavailable / Not Run in P00

- Live model inference turns (`npm run test:live -- --acp ...` and `--routing`) were not executed in P00 to avoid unintended quota/network side effects; capability handshakes were verified instead.
- Physical Windows ConPTY and macOS terminal keyboard matrix were not run on this Linux host.
- `extensions/vscode` VSIX packaging (`vsce package`) was not run; `npm --prefix extensions/vscode test` (`tsc` + unit suite) passed.

## 2. Known Baseline Failure Classification

| Failure | Location | Root Cause | Classification |
| --- | --- | --- | --- |
| `keeps ./clear as ordinary input while recognizing the supported command aliases` | [tests/composer.test.ts](../../tests/composer.test.ts#L32) | Stale negative assertions `expect(commands).not.toContain("/usage")` and `expect(isRegisteredCommand("/usage")).toBe(false)` left behind when commit `ae1aa46` intentionally added `"/usage"` to [src/components/app/commands.ts](../../src/components/app/commands.ts#L9) alongside `tests/usage-manager.test.tsx`. | **Resolved in P00** with owner approval: updated lines 32 and 35 in `tests/composer.test.ts` to assert `/usage` is registered; `/resume` and `/route` negative assertions retained. |

## 3. Terminal & Visual Baseline Observations

Captured in isolated Linux PTY (`TERM=xterm-256color`, `HOME` in `mkdtemp`) running `dist/entrypoints/cli.js`:
- **Empty `HOME` (`80x24`)**: Launches `Pace setup · 1/6 · Agents`, checks local agents/logins, presents `Log in to Codex`, `Log in to AGY`, `Continue setup`.
- **Valid `config.json` (`40x10`)**: Shows `❯ Ask Pace or type /` with narrow separator; hides wide hints/dock cleanly.
- **Valid `config.json` (`80x24`)**: Shows inline composer, two-line hints (`/ for commands · ← at start: review · Shift+Enter newline` / `! for shell`), status `○ Context ? · auto · Request Approval`, and `◈ Codex Usage` box (`Loading usage…`).
- **Valid `config.json` (`120x40`)**: Single-line hints + status above full-width `◈ Codex Usage` box.
- **Stale text observed**: `cli-app.tsx --help` still prints `"independent Codex App Server terminal client"` and `doctor` prints `"Codex App Server: installed..."`.

Owner visual design screenshots on Trello card `VKCUcCvc` (`D01`, `D02`, `D04`, `D06`, `D08`, `D11`, and `Tasks`) are cataloged as the target visual contract starting in Stage `P05` (no UI layout changes occur in `P00`).

## 4. Existing Workflow & Test-to-Stage Mapping (`P00`–`P11`)

All 124 test files (`*.test.ts(x)`) and 7 fixture/helper files under `tests/` are mapped to the primary overhaul stage that owns or validates their domain. Note: every stage gate runs the **full** `npm test` suite; this mapping identifies primary ownership and where tests will migrate structurally.

| Stage | Scope | Mapped Test Files (count) |
| --- | --- | --- |
| **P00** | Baseline, audit, package/manifest contracts | `manifest.test.ts`, `npm-package.test.ts`, `npm-version.test.ts`, `build-mode.test.ts` (4) |
| **P01** | Shared UI primitives, semantic tokens, keybindings, focus, layout | `appearance.test.tsx`, `keys.test.ts`, `terminal-input.test.tsx`, `app-input.test.tsx`, `native-scroll.test.tsx`, `foreground-viewport.test.tsx` (6) |
| **P02** | ACP core, agent lifecycle, auth, capabilities, session state, routing | `acp-runner.test.ts`, `acp-state.test.ts`, `acp-semantics.test.ts`, `acp-routing.test.ts`, `acp-commands.test.ts`, `acp-progress.test.ts`, `agent-format.test.ts`, `compact.test.ts`, `compaction-accounting.test.ts`, `conversation-metadata.test.ts`, `execution.test.ts`, `router.test.ts`, `routing-identity.test.ts`, `routing-prompts.test.ts`, `routing-selection.test.ts`, `stage3-routing.test.ts`, `sessions.test.ts`, `session-revisions.test.ts`, `session-ownership.test.ts`, `legacy-conversations.test.ts`, `durable-workflow.test.ts`, `workflow-session.test.ts`, `active-task.test.ts`, `task-assessment.test.ts`, `concurrency.test.ts`, `context.test.ts`, `deferred-retired.test.ts`, `offline-steering.test.ts`, `usage-retry.test.ts`, `vex-context.test.ts`, `vex-contract.test.ts`, `vex-decisions.test.ts`, `vex-mcp.test.ts`, `vex-role-isolation.test.ts`, `exec-cli.test.ts`, `models.test.ts` (36) |
| **P03** | ACP services: MCP, usage/quotas, memory | `external-mcp.test.ts`, `pace-memory-mcp.test.ts`, `global-memory.test.ts`, `memory.test.ts`, `memory-initialization.test.ts`, `agent-usage.test.tsx`, `usage-attribution.test.ts`, `usage-routing.test.ts`, `codex-cli-resolution.test.ts` (9) |
| **P04** | Optional agent installation & catalog | *(New tests to be added for installer/catalog; exercises `models.test.ts`, `startup-cli.test.tsx`)* (0 existing dedicated) |
| **P05** | Transcript projection, activity groups, fullscreen shell & inline | `acp-content.test.ts`, `acp-message-history.test.ts`, `acp-tool-presentation.test.ts`, `streaming-transcript.test.ts`, `history-retention.test.ts`, `markdown-tables.test.tsx`, `render.test.ts`, `transcript-cache.test.ts`, `app-composition.test.tsx`, `file-change-render.test.tsx` (10) |
| **P06** | Composer, status bar, adaptive dock, conversations, queue, tasks | `composer.test.ts`, `composer-memory.test.tsx`, `large-input.test.ts`, `bottom-panel.test.tsx`, `loaded-conversations.test.ts`, `convo.test.ts`, `prompt-queue.test.ts`, `queued-messages.test.ts`, `queue-steering.test.ts`, `working-status.test.tsx`, `shell-runner.test.ts`, `bash-mode.test.tsx`, `tasks.test.ts`, `turn-format.test.ts`, `turn-runner-retry.test.ts`, `turn-runner-workflow.test.ts` (16) |
| **P07** | Shared ManagerShell, Settings, MCP/Memory/Rules/Remote/Benchmark/Dialogs | `menus.test.ts`, `model-menu.test.tsx`, `functions-menu.test.tsx`, `routing-ux.test.tsx`, `usage-manager.test.tsx`, `mcp-manager.test.tsx`, `memory-manager.test.tsx`, `rules.test.ts`, `rules-manager.test.tsx`, `skills.test.ts`, `question-interactions.test.tsx`, `question-panel.test.tsx`, `user-questions.test.ts`, `remote-domain.test.ts`, `remote-host.test.ts`, `remote-logs-screen.test.tsx`, `remote-pairing-link.test.ts`, `remote-projection.test.ts`, `remote-push.test.ts`, `remote-screen.test.tsx`, `remote-stop-screen.test.tsx`, `remote-takeover-screen.test.tsx`, `benchmark-center.test.ts`, `benchmark-cli.test.ts`, `benchmark-debug-gate.test.ts`, `benchmark-driver-smoke.test.ts`, `benchmark-panel.test.tsx`, `benchmark-preferences.test.ts`, `benchmark-provenance.test.ts`, `benchmark-review.test.ts`, `benchmark-storage.test.ts`, `memory-benchmark.test.ts` (32) |
| **P08** | Review panel, file diff/undo, planning & artifacts | `file-diff-panel.test.tsx`, `file-edits.test.ts`, `git.test.ts`, `checkpoint.test.ts`, `planning.test.ts`, `plan-reader.test.tsx`, `artifacts.test.ts`, `artifact-ids.test.ts` (8) |
| **P09** | Attachments (image preview/chips), clipboard & mouse enhancement | `pasted-images.test.ts` (+ new clipboard/mouse/preview tests) (1) |
| **P10** | Setup 2.0, guided upgrade & command cleanup | `startup-cli.test.tsx`, `startup-setup.test.tsx` (2) |
| **P11** | Stabilization & cleanup | *(Cross-cutting release gate + `tests/fixtures/*`, `tests/acp-fixture.ts`, `tests/routing-fixture.ts`)* (2 fixtures/helpers + 5 fixture assets under `tests/fixtures/`) |

*(Total: 4 + 6 + 36 + 9 + 0 + 10 + 16 + 32 + 8 + 1 + 2 = 124 `.test.*` files, plus 2 root helpers `tests/acp-fixture.ts` & `tests/routing-fixture.ts` and 7 fixture files under `tests/fixtures/` = 133 total files in `tests/`.)*
