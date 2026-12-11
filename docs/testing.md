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
```

Select one path per run. Codex uses the configured default model (`PACE_LIVE_MODEL` and `PACE_LIVE_EFFORT` can explicitly override the native route), production AppServerRunner/PaceStore/Orchestrator and manual routing. It makes at most three invocations: a tool-written fixture plus a real question, a follow-up on the returned thread after reloading the v2 session with a new store, and cancellation of an active command. It also checks the metadata identity and undo/save/reload without additional inference. Each invocation has a 60-second timeout; the suite has a 180-second timeout. The existing Linux isolation helper verifies the filesystem sandbox and uses disposable fixture, profile and storage directories. It copies authentication only and removes the disposable directories afterward. It never writes the user's Codex/Pace configuration. Missing authentication, isolation or model access is unavailable evidence, not a pass. Output records observed IDs, status and usage; absent accounting stays unknown. It does not assert exact response prose.

The Vex path requires an explicitly configured provider, makes one bounded decision with a 45-second timeout, and checks its contract and membership in the supplied choices. Usage/billing are unknown because its contract does not expose them. No subjective routing-quality assertion is made.

`npx tsx scripts/rules-smoke.ts` checks real instruction loading with a disposable Codex profile and project. Its two bounded model calls verify global guidance plus project override precedence, then an edit saved by the Rules service on a fresh thread. See [Rules and memory](rules.md). Mounted Rules/Memory navigation and editor tests remain deterministic and do not call a model.

## Terminal evidence

Keyboard, Markdown/Unicode rendering, viewport, and cross-process ownership regressions run with the full CLI suite on Linux and macOS. Synthetic streams verify the application contract; they do not validate physical keyboard or ConPTY behavior.

Manual terminal checks should cover Ctrl+J and modified Enter, Ctrl+Left/Right question navigation, Shift+Tab conversation switching, approval priority, Ctrl+O inline entry expansion with the composer and dock still available, native terminal scrollback, resize, and narrow Unicode tables. Use 40×10, 80×24 and 120×40. Record platform, terminal, gesture and observed behavior separately from automated test results. A Linux PTY exercise is real TTY input/render evidence, but is not physical Windows/macOS terminal evidence.

## Agent migration Stage 1

Config and sessions now use schema 2 beneath `~/.pace/v2/`; legacy data remains
unchanged outside discovery. See [the data contract and caller map](agent-capabilities.md)
and [the unimplemented fallback backlog](agent-fallbacks.md). Codex App Server is
still the only production backend. These native tests do not establish ACP parity.

Stage 1 gates:

```bash
npm run build
npm run benchmark:check
npm test -- tests/sessions.test.ts tests/session-revisions.test.ts tests/workflow-session.test.ts tests/durable-workflow.test.ts tests/conversation-metadata.test.ts
npm test -- tests/router.test.ts tests/routing-selection.test.ts tests/execution.test.ts tests/app-server-progress.test.ts tests/app-server-steering.test.ts tests/compact.test.ts tests/usage-attribution.test.ts tests/models.test.ts
npm test -- tests/agent-format.test.ts
PACE_LIVE_MODEL=gpt-6-sol PACE_LIVE_EFFORT=low npm run test:live -- --codex
```

`agent-format` covers explicit delegation/native defaults, schema rejection, unchanged
legacy bytes, colliding model/session IDs, metadata cache version rebuild, unload/reload,
concurrent session registry writes, role attribution and synthetic A → B → A handoff.
Mock harnesses do not prove real cross-provider auth, tools, native modes or ACP.
