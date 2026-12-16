# Pace UI Overhaul & Strict ACP Architecture — Stage P00 Artifacts

This directory holds the Stage P00 baseline, architecture audit, ACP protocol coverage matrix, and native-CLI removal inventory for the Pace overhaul.

## Documents

- [00 · Baseline & Gate Report (`P00`)](00-baseline-report.md) — Isolated build, typecheck, test suite, VS Code extension, tarball, CLI/PTY smoke, ACP capability probes, and workflow/test-to-stage mapping.
- [01 · Repository Architecture Audit, Target Map & Rules (`00A` / `00B`)](01-architecture-audit-and-plan.md) — Module inventory, dependency graph, cycle and boundary violations, suspicious/dead-code classification, target folder map, migration plan, and enforceable component-first rules.
- [02 · ACP Protocol-to-UI Coverage Matrix (`A01`)](02-acp-coverage-matrix.md) — Audited matrix across `@agentclientprotocol/sdk@2.12.1`, `@agentclientprotocol/codex-acp@2.13.0`, `agy acp@1.5.31`, runner, store, UI, remote, and tests.
- [03 · Direct Native CLI & App Server Inventory (`A06`)](03-native-cli-inventory.md) — Exhaustive inventory of subprocesses, native agent calls, package dependencies, transitional data-only migrations, and P02–P11 exit criteria.

## Operational Guardrails

- **Local installation protection**: `/home/SideArker/Projects/Pace/dist` backs the owner's active `/home/SideArker/.local/bin/pace` symlink. All overhaul work runs in an isolated worktree (`/home/SideArker/Projects/Pace-overhaul`) and isolated temporary `HOME` / sandbox paths until final release sign-off.
- **`AGENTS.md` ownership**: Repository `AGENTS.md` is not modified during the overhaul without explicit owner approval. Detailed overhaul architecture rules live in [01 · Architecture Audit & Rules](01-architecture-audit-and-plan.md).
- **Stage progression**: Stages follow `P00`–`P11`. Stage `N+1` does not begin implementation until Stage `N` passes its gate or has a documented owner-approved exception.
