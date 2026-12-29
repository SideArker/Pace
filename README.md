# Pace

<p align="center">
  <a href="https://www.npmjs.com/package/@sidearker/pace"><img src="https://img.shields.io/npm/v/@sidearker/pace?style=flat-square&amp;logo=npm&amp;logoColor=white&amp;color=f87171" alt="npm version" /></a>
  <a href="https://github.com/SideArker/Pace/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/SideArker/Pace/ci.yml?branch=main&amp;style=flat-square&amp;logo=githubactions&amp;logoColor=white&amp;label=tests" alt="CLI and extension tests" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/node/v/@sidearker/pace?style=flat-square&amp;logo=nodedotjs&amp;logoColor=white&amp;label=Node.js" alt="Required Node.js version" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-34d399?style=flat-square" alt="MIT license" /></a>
</p>

Pace is an independent terminal coding client built around the official [Codex ACP](https://github.com/agentclientprotocol/codex-acp). It supports saved conversations, planning, and optional model routing through [Vex](https://github.com/SideArker/Vex). Pace is not an OpenAI product.

![Pace terminal home with saved conversations, Vex connection status, and Codex account usage](https://raw.githubusercontent.com/SideArker/Pace/main/docs/images/pace-home.png)

```sh
npm install --global @sidearker/pace
pace
```

<details>
<summary>Review conversation changes inside Pace</summary>

Browse changed files and inspect diffs, then accept, reject, undo, or comment from the keyboard.

![Pace file review showing changed files, a line-numbered diff, and keyboard controls](https://raw.githubusercontent.com/SideArker/Pace/main/docs/images/pace-file-review.png)

</details>

## Requirements

- Node.js 22 or newer
- A Git project
- Codex authentication, provided by `codex login` or a supported Codex CLI environment credential

Pace does not read or store agent credentials. Start Pace in a project directory; the first interactive launch (and one-time upgrade for existing users) guides you through setup while preserving saved sessions, preferences, credentials, and installed agents. For non-interactive setup, run `pace agents install codex` and set `TYPESAFE_API_KEY` or `OPENROUTER_API_KEY` if using optional Vex routing.

## Commands and contextual UI

Type `/` in the composer to browse slash commands (up to 8 visible matches) or press `F1` to search commands and keyboard shortcuts. Contextual UI replaces earlier info commands:

- **Context window (`Alt+C`)**: expandable occupancy inspector (unknown vs measured tokens, checkpoint state, compact action).
- **Usage accounting (`/usage` → `Tab`)**: account quotas separated from per-turn/session API list-price estimates.
- **Tasks dock (`F6`)**: shown only when plan entries or active Pace/ACP tasks exist.
- **Artifact cards**: inline/fullscreen cards with `View`, `Review`, `Execute`, and `Open` actions; browse the folder in Settings → Diagnostics & About.
- **Diagnostics & About (`/settings diagnostics`)**: Pace version, update/price-catalog check, setup version, artifacts folder, and redacted ACP failure diagnostics (debug-build prompt trace only on debug builds).
- **Retired commands**: `/benchmark`, `/remote`, `/context`, `/stats`, `/tasks`, `/artifacts`, `/debug`, `/version`, `/help`, `/run-plan`, and `/turns` have been removed from the interactive command registry. Use `pace --version` and `pace --help` on the CLI.

## How Pace works

Pace combines a terminal interface, a workflow orchestrator, and a coding agent runtime. It saves conversations and task state locally so work can resume, while the agent reads and changes files in the selected project.

The migration line uses native Codex and AGY agents over ACP, with Codex ACP as the default. Pace starts the selected harness as a child process and uses its session, interaction and progress protocol over standard input/output. Each harness retains its own login, tools, native permissions and sessions.

The orchestrator owns the work around those turns: it prepares prompts, tracks task state, saves conversations and artifacts, and coordinates planning and execution stages. Optional Vex integration recommends model and effort routes; it does not replace the runtime that carries out coding turns. The terminal interface and local session store handle interaction and persistence.

Pace separates its workflow and conversation history from the agent runtime through
an `AgentRunner` contract. ACP is the transport for Codex and AGY, each using its own login, tools, sessions and
native security modes. See [the architecture](docs/architecture.md).

Config and conversations use schema 2 under `~/.pace/v2/`. Conversations from earlier
versions appear in the same picker and remain usable for ongoing work. Opening one
saves a compatible copy, including its artifacts and file history, while preserving
the original data. The storage schema version is separate from the npm package version.

The legacy `bin/pace-overhaul` launcher uses the same storage as `pace`: `~/.pace`
by default, or an explicit `PACE_HOME`. It does not import history on startup or
create a separate overhaul history. `PACE_OVERHAUL_HOME` is no longer used.


For more on planning and workflow behavior, see [task workflows](docs/task-workflows.md).

## Development

```sh
npm ci
npm run build
npm test
```

Use `npm run dev` to run from the checkout. `npm run release:check` runs the build, architecture check, and test suite. Tests use mocked providers and local stubs; see [test evidence and opt-in checks](docs/testing.md).

## Documentation

- [Rules and memory](docs/rules.md)
- [VS Code plan reader](extensions/vscode/README.md)
- [Architecture and runtime](docs/architecture.md)
- [Test evidence](docs/testing.md)

## ACP migration and release channels

ACP responses stream into the live transcript. Agent-provided reasoning is shown as a Thinking activity; Ctrl+O expands its details. Tool diff blocks are rendered as file diffs, including updates that arrive after a tool starts. Structured plans are replaced by plan ID in the task list, and Markdown plans appear as expandable Plan activities; removing a plan clears its current content. Loading a native session restores its task, tool and context state without printing replayed answers or reasoning again.

ACP buffers notifications sent before `session/new` returns, preserves configuration, mode, commands and session metadata, and tracks compaction summaries and lifecycle outcomes. Announced subagents, their tools, permission requests and session messages appear in expandable activities. Tool details include names, locations, inputs, outputs, terminal references and session references. Agent commands appear in autocomplete; Pace commands and skills keep priority when names collide.

Multimodal output retains the original content in saved history and displays text descriptions for images and audio in the terminal. Main prompts accept `[Pace audio: /absolute/path/sample.wav]` when the agent supports audio, and `[Pace resource: file:///absolute/path/file]` for resource links, alongside existing image attachments. ACP authentication status is checked when advertised; sign-in continues through the native agent in `/agents`. Unsupported ACP methods and update variants are recorded by name without logging their payloads. Cursor announcements are retained; cursor navigation, fork and rewind controls remain outside this implementation.

Codex ACP is the default and AGY ACP is the second native runtime. Pace no longer ships or launches its own App Server transport. Historical backend identities remain readable; executable Codex routes migrate to ACP. Existing v2 preferences are retained; the legacy v1 config remains unsupported.

Pace uses `@sidearker/vex-mcp` `0.1.4`, which supports up to 64 model/effort routing choices directly without setting `VEX_SERVER_PATH`. For local Vex development, you can still override the server path with `VEX_SERVER_PATH`.

Enabled native agents share public conversation context (public results, instructions, steering, enabled memory and referenced artifacts) across routes. Native tools retain their own filesystem permissions. Automatic routing sends bounded evidence to the configured Vex provider; explicit manual routes do not call Vex. Pace does not offer cross-provider failover.

The next incompatible release belongs to the next major line. Release policy targets `legacy` at the final old-line version, `dev` at a prerelease, and `stable` plus `latest` at the same tested stable version. The bundled manifest currently retains 1.1.0 as the stable/legacy baseline; no new Dev release is declared. These are release-policy targets, not evidence that registry tags have been changed. After a separate release task verifies the actual tags, installation uses `npm install -g @sidearker/pace@legacy`, `@stable`, or `@dev`. Do not promote incomplete migration work to `latest`; do not unpublish older versions. Publishing, tag changes and deprecation are separate authorized release operations.

Use `/agents` to check installed Codex/AGY versions and native login status. The Usage dock displays compact inline native account quotas (sized dynamically to fit the available sidebar or bottom-bar space, stacked with uniform bar widths) and reports quota failures independently. In Smart mode (default), it adapts per conversation to prioritize the active agent/model pool (such as `Codex Usage`, `Agy Usage`, or `Agy Claude Usage`) plus any quota below 25% remaining. Use `/usage` (inline dialog with `↑/↓`, `Enter`, `Esc`, or `/usage smart|pinned|off|refresh`) to inspect all bars, pin specific bars, or hide the dock. `/models` groups models by integration (Codex, Agy, and any additional catalog agents); display names use `Provider/Model Effort` (for example, `Codex/Sol 6.2 Ultra`), while native model IDs and saved routing keys stay unchanged.
