# Test evidence

`npm test` runs deterministic core/UI suites plus process contracts. Fake runners and synthetic Ink input make state, failure, cancellation, rendering and keyboard regressions repeatable; they do not prove model behavior or a physical terminal's keyboard encoding.

`tests/vex-contract.test.ts` starts the installed MCP process. Its decision test uses a loopback provider stub. It tests discovery, tool arguments and decision validation, without live credentials, routing-quality claims or model tool use. The benchmark driver smoke likewise substitutes inference.

`tests/session-ownership.test.ts` uses real Node processes and IPC barriers before transactions. It checks revision serialization, foreign active attempts, conflicting admission, dead owners, surviving registered child processes and queue mutations. Linux additionally checks process start identity. Other platforms preserve a live or unverifiable PID rather than guessing that its lease expired; unsupported start identity does not disable serialization or dead-owner tests.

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

Select one path per run. Native `--codex` uses the configured default model (`PACE_LIVE_MODEL` and `PACE_LIVE_EFFORT` can explicitly override the route), production `AppServerRunner`/`PaceStore`/`Orchestrator` and manual routing. It makes at most three invocations: a tool-written fixture plus a real question, a follow-up on the returned thread after reloading the v2 session with a new store, and cancellation of an active command. It also checks metadata identity and undo/save/reload without additional inference. The existing Linux isolation helper verifies the filesystem sandbox and uses disposable fixture, profile and storage directories.

The `--acp` paths exercise production `Orchestrator`/`PaceStore`/`AgentRuntime`/`AcpRunner` against the pinned `codex-acp` adapter or local `agy acp` binary (`--mode=<modeId>` can override the native mode). The default `--acp` run verifies a project file write and structured question, session reload and native resume without duplicate replay, and cancellation of an active command verified past its original deadline. `--imported` creates a v1 Codex App Server conversation, imports it on demand into v2, switches the route to Codex ACP, and verifies native thread continuation with unchanged source bytes. `--features` verifies PNG image input, mid-turn steering (`_session/steering` on Codex; concurrent prompt with incomplete accounting on AGY), and on Codex ACP native `/compact` lifecycle completion followed by marker recall. Missing authentication, quota or model access is unavailable evidence, not a pass.

The Vex path requires an explicitly configured provider, makes one bounded decision with a 45-second timeout, and checks its contract and membership in the supplied choices. Usage/billing are unknown because its contract does not expose them. No subjective routing-quality assertion is made.

`npx tsx scripts/rules-smoke.ts` checks real instruction loading with a disposable Codex profile and project. Its two bounded model calls verify global guidance plus project override precedence, then an edit saved by the Rules service on a fresh thread. See [Rules and memory](rules.md). Mounted Rules/Memory navigation and editor tests remain deterministic and do not call a model.

## Terminal evidence

Keyboard, Markdown/Unicode rendering, viewport, and cross-process ownership regressions run with the full CLI suite on Linux and macOS. Synthetic streams verify the application contract; they do not validate physical keyboard or ConPTY behavior.

Manual terminal checks should cover Ctrl+J and modified Enter, Ctrl+Left/Right question navigation, Shift+Tab conversation switching, approval priority, Ctrl+O inline entry expansion with the composer and dock still available, native terminal scrollback, resize, and narrow Unicode tables. Use 40×10, 80×24 and 120×40. Record platform, terminal, gesture and observed behavior separately from automated test results. A Linux PTY exercise is real TTY input/render evidence, but is not physical Windows/macOS terminal evidence.

## Agent contract, ACP runtime and persistence

Codex App Server remains the default backend and automatic routing pool in Stage 2; Codex ACP and AGY ACP are manually selectable. Native App Server tests do not establish ACP parity.
For runner, ACP protocol/replay/ownership, remote host v2, persistence, older-conversation compatibility and workflow changes, run:

```bash
npm run build
npm run benchmark:check
npm test -- tests/sessions.test.ts tests/session-revisions.test.ts tests/workflow-session.test.ts tests/durable-workflow.test.ts tests/conversation-metadata.test.ts tests/legacy-conversations.test.ts
npm test -- tests/router.test.ts tests/routing-selection.test.ts tests/execution.test.ts tests/app-server-progress.test.ts tests/app-server-steering.test.ts tests/compact.test.ts tests/usage-attribution.test.ts tests/models.test.ts tests/agent-format.test.ts
npm test -- tests/acp-runner.test.ts tests/acp-routing.test.ts tests/pace-memory-mcp.test.ts tests/functions-menu.test.tsx tests/exec-cli.test.ts tests/planning.test.ts tests/checkpoint.test.ts tests/compaction-accounting.test.ts tests/question-interactions.test.tsx tests/global-memory.test.ts tests/remote-domain.test.ts tests/remote-host.test.ts tests/remote-projection.test.ts tests/session-ownership.test.ts tests/routing-prompts.test.ts tests/manifest.test.ts
```

The format and metadata tests cover explicit delegation/native defaults, schema
validation, colliding identities, cache rebuild, unload/reload, concurrent writes and
role attribution. Older-conversation tests check normal continuation, saved routes,
native resume, artifact/file-history access, unchanged source files and repeated
loads without duplicate import. Synthetic harness tests do not prove real
cross-provider authentication, tools, native modes or ACP behavior.
