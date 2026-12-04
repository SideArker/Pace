# Pace

<p align="center">
  <a href="https://www.npmjs.com/package/@sidearker/pace"><img src="https://img.shields.io/npm/v/@sidearker/pace?style=flat-square&amp;logo=npm&amp;logoColor=white&amp;color=f87171" alt="npm version" /></a>
  <a href="https://github.com/SideArker/Pace/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/SideArker/Pace/ci.yml?branch=main&amp;style=flat-square&amp;logo=githubactions&amp;logoColor=white&amp;label=tests" alt="CLI and extension tests" /></a>
  <a href="https://github.com/SideArker/Pace/actions/workflows/windows-smoke.yml"><img src="https://img.shields.io/github/actions/workflow/status/SideArker/Pace/windows-smoke.yml?branch=main&amp;style=flat-square&amp;label=Windows" alt="Windows PowerShell smoke tests" /></a>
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

Pace does not read or store Codex credentials. Start `pace` in a project directory; the first launch guides you through setup. Use `pace --help` for CLI options, `pace doctor` to check the local setup, and `pace --setup` to reopen the setup wizard.

## Use Pace

Pace opens a new conversation. Use the conversation picker to resume saved work, or run `pace sessions` to list conversations. Type `/` in the composer to see available chat commands. Common commands include:

| Command | Purpose |
| --- | --- |
| `/models` | Choose available Codex models and reasoning levels |
| `/manual` | Set model and effort for workflow stages |
| `/auto` | Enable optional Vex routing |
| `/workflow` | Select a workflow |
| `/artifacts` | Browse files saved with the conversation |
| `/execute` | Run a saved plan or artifact in a fresh conversation |
| `/tasks` | Show the current plan steps |
| `/approval` | Set the approval mode for new turns |
| `/clear` | Start a new conversation |
| `/exit` | Quit Pace |

Vex routing is optional; manual model selection works without it. See [task workflows](docs/task-workflows.md) for planning, routing, execution, recovery, and usage details.

## Development

```sh
npm ci
npm run build
npm test
```

Use `npm run dev` to run from the checkout. `npm run release:check` runs the build, benchmark type check, and test suite. Tests use mocked providers and local stubs; see [test evidence and opt-in checks](docs/testing.md).

## Documentation

- [VS Code plan reader](extensions/vscode/README.md)
- [Benchmark](benchmark/README.md)
- [Test evidence](docs/testing.md)
