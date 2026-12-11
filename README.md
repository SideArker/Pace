# Pace

<p align="center">
  <a href="https://www.npmjs.com/package/@sidearker/pace"><img src="https://img.shields.io/npm/v/@sidearker/pace?style=flat-square&amp;logo=npm&amp;logoColor=white&amp;color=f87171" alt="npm version" /></a>
  <a href="https://github.com/SideArker/Pace/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/SideArker/Pace/ci.yml?branch=main&amp;style=flat-square&amp;logo=githubactions&amp;logoColor=white&amp;label=tests" alt="CLI and extension tests" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/node/v/@sidearker/pace?style=flat-square&amp;logo=nodedotjs&amp;logoColor=white&amp;label=Node.js" alt="Required Node.js version" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-34d399?style=flat-square" alt="MIT license" /></a>
</p>

Pace is an independent terminal coding client built around the official [Codex App Server](https://developers.openai.com/codex/app-server). It supports saved conversations, planning, and optional model routing through [Vex](https://github.com/SideArker/Vex). Pace is not an OpenAI product.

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

Pace does not read or store Codex credentials. Start Pace in a project directory; the first launch guides you through setup.

## How Pace works

Pace combines a terminal interface, a workflow orchestrator, and a coding agent runtime. It saves conversations and task state locally so work can resume, while the agent reads and changes files in the selected project.

The current release uses the Codex App Server as its only coding agent runtime. Pace starts it as a child process and communicates through its JSON-RPC interface over standard input and output. The App Server runs agent turns and reports messages, tool activity, file changes, questions, approvals, and usage for Pace to display and persist.

The orchestrator owns the work around those turns: it prepares prompts, tracks task state, saves conversations and artifacts, and coordinates planning and execution stages. Optional Vex integration recommends model and effort routes; it does not replace the runtime that carries out coding turns. The terminal interface and local session store handle interaction and persistence.

Pace separates its workflow and conversation history from the agent runtime through
an `AgentRunner` contract. Codex App Server is the working backend today; ACP is the
target transport for Codex and AGY, each using its own login, tools, sessions and
native security modes. See [the architecture](docs/architecture.md).

Config and conversations use schema 2 under `~/.pace/v2/`. Conversations from earlier
versions appear in the same picker and remain usable for ongoing work. Opening one
saves a compatible copy, including its artifacts and file history, while preserving
the original data. The storage schema version is separate from the npm package version.


For more on planning and workflow behavior, see [task workflows](docs/task-workflows.md).

## Development

```sh
npm ci
npm run build
npm test
```

Use `npm run dev` to run from the checkout. `npm run release:check` runs the build, benchmark type check, and test suite. Tests use mocked providers and local stubs; see [test evidence and opt-in checks](docs/testing.md).

## Documentation

- [Rules and memory](docs/rules.md)
- [VS Code plan reader](extensions/vscode/README.md)
- [Architecture and runtime](docs/architecture.md)
- [Benchmark](benchmark/README.md)
- [Test evidence](docs/testing.md)
