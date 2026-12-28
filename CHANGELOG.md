# Changelog

## Unreleased — ACP migration (next major line)

- Usage now reads installed Codex ACP and AGY quota independently; `/agents` checks installation, versions and native login status.
- Use Codex ACP by default and remove Pace's direct App Server transport, including benchmark/discovery/quota paths.
- Support up to 64 native routing choices with a Stage 3 Vex build; preserve manual routes and native settings.
- Migrate executable v2 Codex routes while keeping historical authorship and imported source files unchanged.
- Keep public handoff separate from raw saved sessions.
- Separate Dev update checks from Stable; release tags and publication remain a separate task.
- Retire Benchmark Center, dedicated performance harnesses and the legacy Pace Remote host. Existing result files and saved conversations are retained.

## 1.1.0

Changes since the npm release 1.0.1 (`215b030`).

### Added

- First-launch setup for theme, approval mode, and optional Vex routing.
- Pace Remote: a paired TLS LAN host, conversation controls, activity/history, search, and scoped push registration for companion clients.
- Optional local and global memory with scoped notes, preference management, and linked recall.
- Conversation file review with diffs, line comments, accept/reject actions, and persisted undo.
- Steering for active turns from the composer or prompt queue with Alt+M.
- Stable conversation artifact IDs for opening files and starting fresh execution conversations.
- Theme previews, compact terminal layout, and a minimum terminal size guard.
- Bundled `unslop` skill with attribution and supporting resources.
- Local prompt/debug traces and matched fresh-completion benchmarks in checkout builds.

### Improved

- Durable workflows, queued execution, retry recovery, session revision handling, and concurrent conversation changes.
- App Server progress, live command output, elapsed thinking time, plan previews, and saved transcript restoration.
- Bash output streaming, per-conversation working directories, and cancellation of command process trees.
- Usage accounting for failed attempts and compaction, with incomplete costs reported explicitly.
- GPT-6+ model catalog, default routes, and bundled pricing snapshot.
- CLI, Codex App Server, and Vex handshakes now share the installed package version.
- Release validation runs before `npm publish`; bundled release metadata is synchronized with the package version.
- Builds remove stale compiled files before packaging, including retired SDK modules.
- Updated MCP SDK to 1.32.2, Vex to 0.1.2, `ws` to 8.23.1, and patched vulnerable transitive dependencies within their supported ranges.
- Removed unused React DevTools dependencies and their Electron distribution from production installs.
- Publishing runs the release checks and a production dependency audit.

### Requirements and upgrade notes

- **Node.js 22 or newer is required**, matching Ink 7. Node.js 20 is no longer supported.
- Update with `npm install --global @sidearker/pace@1.1.0`, then run `pace --version` and `pace doctor`.
- Existing configuration and conversations stay in `~/.pace`; back up that directory before upgrading. Existing GPT-6+ model selections are retained; legacy model IDs are filtered on load. Memory remains optional; see [memory documentation](docs/memory.md) for backend setup and compatibility limits.
- The VS Code plan reader is versioned separately and remains at `0.1.7` for this CLI release.
