# Test evidence

`npm test` runs deterministic core/UI suites plus process contracts. Fake runners and synthetic Ink input make state, failure, cancellation, rendering and keyboard regressions repeatable; they do not prove model behavior or a physical terminal's keyboard encoding.

`tests/vex-contract.test.ts` starts the installed MCP process. Its decision test uses a loopback provider stub. It tests discovery, tool arguments and decision validation, without live credentials, routing-quality claims or model tool use. The benchmark driver smoke likewise substitutes inference.

`tests/session-ownership.test.ts` uses real Node processes and IPC barriers before transactions. It checks revision serialization, foreign active attempts, conflicting admission, dead owners, surviving registered child processes and queue mutations. Linux additionally checks process start identity. Other platforms preserve a live or unverifiable PID rather than guessing that its lease expired; unsupported start identity does not disable serialization or dead-owner tests.

## ACP P0 regression coverage

`tests/acp-progress.test.ts` exercises the production runner with a JSON-RPC fixture process: cumulative answer chunks, reasoning lifecycle on completion/cancellation/process exit, tool diffs on initial and partial reports, plans replaced by ID and representation, removal, and replayed task/tool/context state with transcript suppression. `tests/acp-content.test.ts` checks rendered hunk coordinates for edits, additions, deletions and trailing-newline changes.

`tests/streaming-transcript.test.ts` and `tests/acp-message-history.test.ts` cover the runner-to-TUI path, mutable drafts, message boundaries, interruption, session isolation and saved history without duplicate drafts. `tests/acp-tool-presentation.test.ts` verifies diff rendering before and after a store round trip. Native terminal tests protect scrollback behavior while tools remain pending. These are deterministic protocol and Ink tests, not live Codex/AGY inference evidence. P1 updates and P2 history controls are outside this P0 change.

## Continuous integration

The [CI workflow](../.github/workflows/ci.yml) runs `npm run release:check` (build, benchmark type check, and the full CLI test suite) on Linux with Node.js 22 and 24, and on macOS with Node.js 22. Linux jobs install Bubblewrap for the memory isolation tests; those Linux-only tests are skipped on macOS. Each job also checks CLI startup and the missing-prompt exit status. These checks use mocks, local stubs, and local process probes, without live model credentials.

A separate CI job builds and tests the VS Code extension and packages its VSIX. The extension release workflow repeats its tests before packaging and publishing. Automated CLI coverage currently targets Linux (Node.js 22 and 24) and macOS (Node.js 22); no Windows CI job is configured.

## Opt-in live inference

Live calls are excluded from `npm test` and release gates:

```bash
npm run test:live -- --codex
npm run test:live -- --vex
npm run test:live -- --acp --agent=codex
npm run test:live -- --acp --agent=agy
npm run test:live -- --acp --agent=codex --imported
npm run test:live -- --acp --agent=codex --features
npm run test:live -- --acp --agent=agy --features
```

Select one path per run. `--codex` now uses production `AcpRunner` with an isolated Codex profile and the configured Codex ACP model (`PACE_LIVE_MODEL` and `PACE_LIVE_EFFORT` may override it). It checks a tool-written fixture and question, reload/resume, cancellation, metadata and undo. Profiles live in disposable owner-only directories beneath `~/.pace/benchmark-profiles/`, because native helper aliases cannot be created beneath `/tmp`; profiles are removed on completion or setup failure. Deterministic native sandbox CLI probes check denied host/auth/symlink reads, denied network, workspace writes and read-only history before inference. No App Server is launched.

The `--acp` paths exercise production `Orchestrator`/`PaceStore`/`AgentRuntime`/`AcpRunner` against the pinned `codex-acp` adapter or local `agy acp` binary (`--mode=<modeId>` can override the native mode). The default `--acp` run verifies a project file write and structured question, session reload and native resume without duplicate replay, and cancellation of an active command verified past its original deadline. `--imported` seeds a native Codex session through ACP, encodes the synthetic saved history in the legacy format, imports it on demand into v2, and verifies continuation through ACP with unchanged source bytes. It does not launch the removed backend. `--features` verifies PNG image input, mid-turn steering (`_session/steering` on Codex; concurrent prompt with incomplete accounting on AGY), and on Codex ACP native `/compact` lifecycle completion followed by marker recall. Missing authentication, quota or model access is unavailable evidence, not a pass.

The Vex path requires an explicitly configured provider, makes one bounded decision with a 45-second timeout, and checks its contract and membership in the supplied choices. Usage/billing are unknown because its contract does not expose them. No subjective routing-quality assertion is made.

`npx tsx scripts/rules-smoke.ts` checks real instruction loading with a disposable Codex profile and project. Its two bounded model calls verify global guidance plus project override precedence, then an edit saved by the Rules service on a fresh thread. See [Rules and memory](rules.md). Mounted Rules/Memory navigation and editor tests remain deterministic and do not call a model.

## Terminal evidence

Keyboard, Markdown/Unicode rendering, viewport, and cross-process ownership regressions run with the full CLI suite on Linux and macOS. Synthetic streams verify the application contract; they do not validate physical keyboard or ConPTY behavior.

Manual terminal checks should cover Ctrl+J and modified Enter, Ctrl+Left/Right question navigation, Shift+Tab conversation switching, approval priority, Ctrl+O inline entry expansion with the composer and dock still available, native terminal scrollback, resize, and narrow Unicode tables. Use 40×10, 80×24 and 120×40. Record platform, terminal, gesture and observed behavior separately from automated test results. A Linux PTY exercise is real TTY input/render evidence, but is not physical Windows/macOS terminal evidence.

## Agent contract, ACP runtime and persistence

Codex ACP is the default backend; AGY ACP is available for manual and automatic routing. App Server remains only a historical backend label in compatibility data.
For runner, ACP protocol/replay/ownership, remote host v2, persistence, older-conversation compatibility and workflow changes, run:

```bash
npm run build
npm run benchmark:check
npm test -- tests/sessions.test.ts tests/session-revisions.test.ts tests/workflow-session.test.ts tests/durable-workflow.test.ts tests/conversation-metadata.test.ts tests/legacy-conversations.test.ts
npm test -- tests/router.test.ts tests/routing-selection.test.ts tests/execution.test.ts tests/acp-progress.test.ts tests/acp-runner.test.ts tests/compact.test.ts tests/usage-attribution.test.ts tests/models.test.ts tests/agent-format.test.ts
npm test -- tests/acp-runner.test.ts tests/acp-routing.test.ts tests/pace-memory-mcp.test.ts tests/functions-menu.test.tsx tests/exec-cli.test.ts tests/planning.test.ts tests/checkpoint.test.ts tests/compaction-accounting.test.ts tests/question-interactions.test.tsx tests/global-memory.test.ts tests/remote-domain.test.ts tests/remote-host.test.ts tests/remote-projection.test.ts tests/session-ownership.test.ts tests/routing-prompts.test.ts tests/manifest.test.ts
```

The format and metadata tests cover explicit delegation/native defaults, schema
validation, colliding identities, cache rebuild, unload/reload, concurrent writes and
role attribution. Older-conversation tests check normal continuation, saved routes,
native resume, artifact/file-history access, unchanged source files and repeated
loads without duplicate import. Synthetic harness tests do not prove real
cross-provider authentication, tools, native modes or ACP behavior.

## Stage 3 routing and removal gate

```bash
cd /home/SideArker/Projects/Vex
npm run build
npm run check
npm test
npm pack --dry-run
cd /home/SideArker/Projects/Pace
export VEX_SERVER_PATH=/home/SideArker/Projects/Vex/dist/index.js
npm run build
npm run benchmark:check
npm run test:live:check
npm test
rg -n 'AppServerRunner|CodexRunner|CodexRunError|app-server-|app-server' src scripts tests
```

The final search permits historical labels, migration fixtures and assertions rejecting the removed backend. An executable caller is a failed cleanup gate. Vex's ordinary bounded decisions remain at 2–12 options; routing accepts 1–64. `tests/stage3-routing.test.ts` covers executable v2 migration versus historical authorship, colliding identities, all 64 choices, cross-provider routing and raw session-path omission. `tests/vex-contract.test.ts` exercises 2/13/24/64 choices through the actual selected MCP process with a loopback provider stub. This is contract evidence, not live inference or routing-quality evidence.

New opt-in live routing path:

```bash
VEX_SERVER_PATH=/home/SideArker/Projects/Vex/dist/index.js npm run test:live -- --routing --allow-synthetic-transfer
```

Review account/workspace terms, enabled native tools and quota before invoking it. `PACE_LIVE_MODEL`/`PACE_LIVE_EFFORT` select Codex; `AGY_LIVE_MODEL`/`AGY_LIVE_EFFORT` select AGY. No unavailable model is silently substituted. The suite uses a disposable store/project, no Pace memory, at most 12 native runtime calls and 30 Vex decisions, a six-minute suite deadline and 90-second turn deadlines. It checks each agent through auto routing, a common-pool Vex choice without prescribing a winner, delegated AGY scout → Codex implementation → AGY verifier, and main-role A → B → A context/native-ID continuity after reload. Its synthetic opt-in does not modify user conversation consent. Unknown quota/account access and unavailable providers remain missing evidence, not pass. Codex ACP/AGY own native configuration still applies; this test is not a universal OS sandbox for AGY.

Pace depends on `@sidearker/vex-mcp` `^0.1.4` (locked to `0.1.4`), so `tests/vex-contract.test.ts` verifies 2/13/24/64 routing choices directly against the installed package without `VEX_SERVER_PATH`. The local development gate does not publish to npm or prove registry tags. Release policy preserves Stable/`latest`, isolates Dev, and keeps Legacy installation available; publication and deprecation are separate tasks.

Manager transitions (Themes, Remote, Rules/Memory and file review) retain a mounted terminal-history `Static` node at the root of AppView. Removing a parent containing Static can leave Ink referencing a freed Yoga node and cause invalid dimensions/OOM. The existing mounted composition and Remote tests exercise repeated open/close/resize transitions without excluding them from the full gate.

### ACP support coverage

The pinned SDK's ACP v1 unstable schema is the source for update fields and patch semantics. The following checks cover the remaining integration work after P0:

| Requested behavior | Evidence |
| --- | --- |
| Initial session updates | `acp-state.test.ts`: notifications before the new-session response retain metadata, commands, plans and reasoning. |
| Unsupported messages | Unknown notification methods and session update variants produce diagnostics; fixture payload secrets are absent from those diagnostics. |
| Config and mode updates | Snapshot assertions cover replacement options, current mode, and persistence through an actual orchestrator turn. |
| Tool call data | Full input/output, locations, names, terminal/session references survive partial updates and saved transcript reload. Existing tool/diff regression tests remain applicable. |
| Available commands | `acp-commands.test.ts`: autocomplete, description, argument hint, removal, and Pace command priority. Native command submission bypasses local command dispatch. |
| Compaction | Summary chunks, replacement/clear semantics, completed/failed/cancelled lifecycles; `compact.test.ts` also rejects prompt completion without a confirmed lifecycle. |
| Subagents and communication | Announced child traffic has separate message/tool identities and does not become the main answer; message chunks before participant upserts and nullable child metadata are retained. |
| Session metadata | Title patches and clears, timestamps, custom metadata, and durable session snapshots. Native titles are bounded to the local session title limit for display. |
| Multimodal content | Image/audio/resource-link output, embedded text resources, original binary data in saved history, capability-gated audio input and resource-link prompts. |
| History and authentication events | Cursor snapshots, user-message chunks, auth status checks/notifications and elicitation completion notifications are handled; existing load tests cover replay filtering. |

Run the focused ACP and persistence checks with:

```bash
npm test -- tests/acp-state.test.ts tests/acp-commands.test.ts tests/acp-content.test.ts tests/acp-progress.test.ts tests/acp-runner.test.ts tests/acp-routing.test.ts tests/acp-message-history.test.ts tests/acp-tool-presentation.test.ts tests/streaming-transcript.test.ts tests/compact.test.ts tests/compaction-accounting.test.ts
```

These are deterministic protocol fixtures and local persistence checks, not live Codex/AGY inference. They do not prove provider-specific emission of every optional event. The terminal describes media rather than playing audio or rendering image pixels. Native agent sign-in remains responsible for OAuth and credential storage. Client controls for child mutations, cursor navigation, fork/rewind and remote history editing are not added; announced child traffic is observational. ACP v1 has no rewind method. Prompt suggestions are not advertised and unknown extensions are diagnosed rather than interpreted.

### ACP P1/P2 semantic corrections

`acp-semantics.test.ts` checks the SDK v1 patch rules, shared main/child tool presentation, reusable child work states, interleaved session-message chunks and anonymous chunk boundaries. It also checks effective model configuration, cumulative session cost, all five prompt stop reasons, native JSON booleans, notice severity, account notifications and correlated URL elicitation completion. `streaming-transcript.test.ts` runs these events through the orchestrator and disk reload: plan priority/status, native user-message IDs, notice severity, cost and native cancellation survive; auth accounts remain ephemeral display data and are absent from stored conversations.

The model and effort have dedicated route fields; other current config options synchronize generic route settings. Boolean options are discovered as On/Off choices, accept boolean route values (also textual `true`/`false`), and use JSON booleans for `session/set_config_option`, including remote route validation. Subagent `idle` finishes a work activity without deleting the child association; resumed work gets a new activity ID. `null` state clears confirmed activity. A URL elicitation must have a matching pending ID before `elicitation/complete` can complete it; unknown IDs produce diagnostics. URL requests are presented for user action and do not automatically launch a browser. Stop reasons are retained on attempts; limits and refusal remain unsuccessful task outcomes, while native cancellation remains cancellation even without a local abort signal. Refusal explains ACP's native history exclusion in the displayed error.

The cumulative `usage_update.cost` is stored with session context and keeps its reported currency; it is not added as a per-turn charge. Tests use deterministic local ACP fixtures, not live inference or a live OAuth provider.

| P1/P2 correction | Direct evidence |
| --- | --- |
| Nullable and omitted tool fields | `mergeTool` tests require preserved name/title/content for null, replacement by `[]`, and raw JSON null. |
| Subagent work lifecycle | Running → idle → running → requires_action → null; new work activity ID, retained child association. |
| Session message chunks | Interleaved message IDs, adjacent text concatenation, participant upsert after chunks, explicit content clear. |
| Effective configuration | Native model update changes returned route/context; generic settings exclude dedicated model/effort; session route is synchronized. |
| Usage cost and model | Cumulative USD amount and changed model survive runner output and disk reload. |
| Prompt stop reasons | Parameterized checks cover end_turn, max_tokens, max_turn_requests, refusal and cancelled; cancellation also goes through the real turn path. |
| Shared tools | Identical calls and nullable/empty updates on the root and child assert the same category, payload and completion rules. |
| Notice severity | Warning remains present in progress and saved public transcript. |
| Plan metadata | Legacy and ID-based plans retain priority and complete status through task updates and reload. |
| Auth accounts | Typed notification includes display fields; saved conversations exclude the account's test email. |
| Elicitation completion | Matching URL request closes its question and activity, including request-scoped elicitation before session setup; unknown ID is diagnosed. |
| User history | Distinct message IDs and cumulative chunks become user entries and reload as user lines. |
| Boolean config | True/false reach the native setter as JSON booleans; catalog advertises both values; remote schema accepts them. |
