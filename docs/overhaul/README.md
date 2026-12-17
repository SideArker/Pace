# Pace UI Overhaul & Strict ACP Architecture — Stage P00 Artifacts

This directory holds the Stage P00 baseline, architecture audit, ACP protocol coverage matrix, and native-CLI removal inventory for the Pace overhaul.

## Documents

- [00 · Baseline & Gate Report (`P00`)](00-baseline-report.md) — Isolated build, typecheck, test suite, VS Code extension, tarball, CLI/PTY smoke, ACP capability probes, and workflow/test-to-stage mapping.
- [01 · Repository Architecture Audit, Target Map & Rules (`00A` / `00B`)](01-architecture-audit-and-plan.md) — Module inventory, dependency graph, cycle and boundary violations, suspicious/dead-code classification, target folder map, migration plan, and enforceable component-first rules.
- [02 · ACP Protocol-to-UI Coverage Matrix (`A01`)](02-acp-coverage-matrix.md) — Audited matrix across `@agentclientprotocol/sdk@2.12.1`, `@agentclientprotocol/codex-acp@2.13.0`, `agy acp@1.5.31`, runner, store, UI, remote, and tests.
- [03 · Direct Native CLI & App Server Inventory (`A06`)](03-native-cli-inventory.md) — Exhaustive inventory of subprocesses, native agent calls, package dependencies, transitional data-only migrations, and P02–P11 exit criteria.
- [04 · Quality Monitoring Baseline (`P05`–`P11`)](04-quality-baseline.md) — Blocking ESLint correctness rules, advisory ESLint/Knip/jscpd baseline counts, CI wiring, and tracked migration debt.

## Operational Guardrails

- **Local installation protection**: `<repo>/dist` backs the owner's active `<local-bin>/pace` symlink. All overhaul work runs in an isolated worktree (`<worktree>`) and isolated temporary `<test-home>` / sandbox paths until final release sign-off.
- **`AGENTS.md` ownership**: Repository `AGENTS.md` is not modified during the overhaul without explicit owner approval. Detailed overhaul architecture rules live in [01 · Architecture Audit & Rules](01-architecture-audit-and-plan.md).
- **Stage progression**: Stages follow `P00`–`P11`. Stage `N+1` does not begin implementation until Stage `N` passes its gate or has a documented owner-approved exception.

## Stage Checkpoints & Accepted Exceptions

- **`P03` (`6c2b57f`, merged fast-forward into `main` from `overhaul/p03-acp-services`)**:
  - **Accepted CI exception**: GitHub Actions Run #25 (`49898149998`) at `6c2b57f` passed `CLI / ubuntu-22.04 / Node 22`, `CLI / ubuntu-22.04 / Node 24`, and `VS Code extension`, while `CLI / macos-latest / Node 22` was cancelled by GitHub hosted runner shortage; prior Run #23 (`a92c152`) passed 4/4 including macOS.
  - **Accepted visual/screenshot exception**: Direct attachment downloads on Trello card `VKCUcCvc` return HTTP 403 (`x-slauth-result: forbidden`), and `D09` two-pane `McpManager` visual layout redesign is deferred to UI stages (`P05`–`P07`); `P04` remains non-visual per owner decision until reference screenshots are made locally accessible.
  - **Carried `P04` scope**: Decoupling `src/benchmark/isolation.ts` from `codexCommand()`, removing `src/integrations/codex-cli.ts`, detaching mandatory `@openai/codex` and `@agentclientprotocol/codex-acp` dependencies, and implementing the `S01` optional agent catalog/installer.
- **`P04` (`30e5327`, merged fast-forward into `main` from `overhaul/p04-optional-installer`)**:
  - **CI gate**: GitHub Actions Run `49927786815` passed 4/4 (`CLI / ubuntu-22.04 / Node 22`, `CLI / ubuntu-22.04 / Node 24`, `CLI / macos-latest / Node 22`, `VS Code extension`).
  - **Accepted benchmark exception**: `isolatedAcp()` in `src/benchmark/isolation.ts` and `memory` benchmark `preflight()` fail closed intentionally with `ACP_BENCHMARK_ISOLATION_BLOCKED_REASON` until an agent-independent sandbox equivalent exists (owner decision A2; `codexCommand()` removed and `isolatedCommand()` retained on Linux `bwrap`).
  - **Accepted visual & catalog carry-forward**: Full `D10`/`D11` visual redesign of `McpManager`/`AgentManager` and `StartupSetup` is deferred to `P07`/`P10` (`P04` kept non-visual per owner decision A1 after local screenshot access in `.agents/trello-screenshots/`). `claude-code` remains `unverified` and unselectable in `src/shared/agent-catalog.ts` until verified against an ACP adapter.
  - **Carried `P05` scope**: Continuous code-quality monitoring (ESLint correctness rules + advisory Knip/jscpd baseline & CI reporting before UI changes), bounded fullscreen viewport, shared inline/fullscreen transcript projection (`01`, `03`, `A04`), and separation of durable transcript from transient notices.
- **`P05` (`f8e3e68`, merged fast-forward into `origin/main` from `overhaul/p05-transcript-shell`)**:
  - **CI & local gates**: GitHub Actions Run `50068238657` passed 4/4 (`CLI / ubuntu-22.04 / Node 22`, `CLI / ubuntu-22.04 / Node 24`, `CLI / macos-latest / Node 22`, `VS Code extension`). Local `CI=true npm run release:check` passed (`139/139` test files, `1385/1385` tests), `npm run lint` (`0` errors), `npm --prefix extensions/vscode test` (`3/3`), and live ACP/routing/Vex smoke suites passed (`--acp --agent=codex`, `--acp --agent=agy`, `--features`, `--imported`, `--vex`, `--routing --allow-synthetic-transfer`; `--codex` returned `unavailable` rc=2 as expected per P04 benchmark isolation block).
  - **Owner-approved terminal compatibility deferrals to `P11`**: Real Linux PTY exit/restore (`Ctrl+C`, `SIGTERM`, error-exit, `SIGWINCH`, `--no-alt-screen`, session restart) and macOS CI (`macos-latest`) passed, while `tmux` (not installed on this Linux host), remote `SSH`, and Windows native ConPTY runtime verification are explicitly deferred to `P11` (`53` / `11`) per owner approval; card `01` checklist item 3 remains unchecked until `P11` closes that matrix.
  - **Visual & quality carry-forward**: Rendered `D01`–`D03` PNG evidence lives under `docs/overhaul/evidence/p05/`. Quality baseline delta (`f8e3e68` vs initial `30e5327`): `0` blocking ESLint errors (`src/ui/input/focus.tsx` `rules-of-hooks` baselined to `P11`), `835` advisory warnings across `379` files (vs `821` / `370`), Knip unchanged (`3` unused files, `28` exports, `21` types), jscpd `20` clones / `241` lines (`0.70%` vs `0.74%`).
  - **Carried `P06` scope**: Keyboard-first composer polish, contextual shortcut help (`D08`), consolidated single session-scoped live status bar + `A09` recovery display, adaptive dock (`auto`/`right`/`bottom`/`hidden`, `Conversations`/`Queued`/contextual `Tasks`/`Usage`), `A10` pinned-adapter task control research & evidence before task UI controls, and deduplicated host notification completion events (`04`, `05`, `A04`, `A10`).
