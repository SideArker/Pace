# Pace 1.1.0 — release preparation evidence

Checked on 2026-12-02, Linux, Node.js 22.23.3, npm 10.9.9. Source baseline: `aa7add1` plus the release-preparation working-tree changes. No commit, tag, npm publication, or GitHub release was created.

**Status: local preparation and functional checks pass; publication is blocked by the remaining Vex/Zod advisory.** Windows/macOS and live interactive acceptance checks remain outstanding.

## Completed scope and evidence

| Area | Work completed | Evidence and coverage |
| --- | --- | --- |
| Versioning | Set CLI/package/lock/manifest to `1.1.0`; share `package.json` version across CLI, UI, Codex and Vex handshakes | `tests/npm-package.test.ts` checks synchronized metadata; startup, model, App Server and Vex tests check the version exposed at those boundaries; installed CLI reports `pace 1.1.0` |
| Runtime requirement | Declare Node.js 22+, update README, `doctor`, Windows smoke configuration | Installed `doctor` passes on Node 22.23.3; Ink 7's installed manifest requires Node >=22; Windows execution itself is pending |
| Package contents | Clean `dist` before building; include changelog, release guide and MIT license; preserve bundled skill attribution | Package test verifies entrypoints/resources, rejects unexpected paths and compiled modules without a corresponding source; four obsolete compiled files were removed by the clean build |
| Dependencies | Upgrade SDK 1.32.2, Vex 0.1.2, ws 8.23.1 and vulnerable transitive packages within supported majors; remove standalone React DevTools/Electron | `npm ci --include=dev` succeeds; package/lock dependencies agree; clean installed package resolves those three versions; audit evidence below |
| Regression checks | Build, benchmark types, CLI/core/terminal component tests | `npm run release:check` passes: **1025/1025 tests**, no failed or skipped test files. Coverage includes execution and recovery, sessions/revisions, queues/steering, plans/artifacts, file review, Bash, usage, memory, Remote domain/transport and UI state. Model providers are mocked; passing tests do not establish live model behavior |
| Vex integration | Exercise the installed MCP process and its routing contract | `tests/vex-contract.test.ts` passes handshake plus a complete route decision through a loopback provider stub. The test verifies highest-probability selection despite a small lead and a conflicting returned choice, without a live provider request |
| VS Code compatibility | Build and test the separately versioned reader | `npm --prefix extensions/vscode test` passes **2/2 tests** for artifact handling and webview comments. Extension remains `0.1.7`; no new VSIX release was prepared |
| Production installation | Pack and install the tarball outside the checkout with `--omit=dev` and an isolated runtime home | All **9 smoke checks** below pass; checkout-only commands are hidden/blocked |
| Publish protection | Add prepublish functional checks and high/critical production audit | Functional gate passes; the exact audit command exits **1**, solely for the documented Vex/Zod blocker |

## Tarball smoke checks

The tested `sidearker-pace-1.1.0.tgz` was 1,193,262 bytes compressed, 2,084,850 bytes unpacked. SHA-512 integrity:

```text
sha512-azJ4qwGCGiDgZwzG5cSbArIW075HNS0HlqmN82uhwMl0jtcTkOpHqUyRdp9lKhemFTTJtMlkAmYCXJeFtg0rQw==
```

Passing installed commands: `pace --version`, `pace --help`, `pace sessions`, `pace exec` without a prompt (expected exit 2), `pace doctor`, `pace mcp --help`, `pace benchmark --help` (expected rejection/exit 1), `vex --help`, and `jev --help`. Help hides `/feedback` and `/benchmark`. `doctor` confirms the installed Vex MCP tool interface; it does not verify Codex authentication.

The temporary package and installation directories were removed after verification. This report is excluded from npm packaging, so recording the tested integrity does not change the tarball's content.

## Remaining dependency blocker

Before changes, `npm audit --omit=dev` reported **17 affected package entries: 1 critical, 7 high, 9 moderate**. After changes, the checkout reports **2 high entries**, both caused by [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5): Vex 0.1.2 requires Zod 3 (`3.25.76`), while the advisory identifies `4.6.6` as the patched version. The clean tarball installation reports **3 high entries** because it additionally flags Pace as a dependent parent. Both results describe the same single advisory; no critical/moderate/low entries remain in either production audit.

A compatible upstream Vex release using patched Zod is needed, followed by an updated minimum dependency, lockfile, full checks and clean-install audit. No cross-major Zod override or dependency-file patch was introduced. The prepublish audit intentionally prevents publication in this state; see [the release procedure](releasing.md).

## Outstanding checks and exclusions

- Run Windows PowerShell smoke CI on Node 22 and perform interactive terminal checks on Windows/macOS. Only Linux was executed here.
- Exercise real startup/setup, resume, a coding turn, steering, file review and cancellation with working Codex authentication. Automated UI/state tests and noninteractive package checks do not replace this acceptance pass.
- No live model-provider calls, fresh Basic Memory backend installation/effectiveness benchmark, companion phone QA, or push-provider delivery check was performed. Existing memory/Remote tests cover mocked backends/domain behavior and local transport, not those external services.
- Extension source compatibility tests passed; extension dependency audit and a new VSIX/package release were outside this CLI preparation.
- Resolve the dependency blocker before committing/tagging/publishing the release. Publication and post-publication install verification are still pending.

`git diff --check` passes. Model prices and their verification date were retained rather than reverified as part of this release.
