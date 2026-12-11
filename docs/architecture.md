# Pace architecture

Pace is an independent terminal coding client. Its runtime has four main parts:

1. **Terminal interface** — accepts requests, displays agent progress, and collects user answers and approval decisions.
2. **Orchestrator** — prepares each turn and owns task/workflow state, planning and execution handoffs, and persisted outcomes.
3. **Coding agent runtime** — runs the requested work and reports progress, questions, approvals, file changes, and usage.
4. **Local session store** — keeps conversation history and task state under `~/.pace`, organized by project and conversation.

## Current agent runtime

The shipped implementation uses the [Codex App Server](https://developers.openai.com/codex/app-server) as its only coding agent runtime. Pace starts the Codex CLI's App Server in a child process and exchanges JSON-RPC messages over standard input and output. The App Server executes turns in the selected project; Pace translates its events into the terminal view and saved conversation state.

Pace's orchestrator talks to the neutral `AgentRunner` contract in `src/core/agent.ts`, but the current implementation behind it is `AppServerRunner`. Its protocol, event, thread, approval, and usage handling are Codex specific. There is no Claude runner, Claude authentication flow, or Claude API integration in the current release.

That runner boundary is a possible place to attach another agent runtime. A Claude integration would need an adapter that maps Claude's turn lifecycle, tools, questions, permissions, cancellation, and usage into Pace's runner contract. It would also need implementation and tests. The interface alone does not make Claude compatible or available today.

## Other services

- **Vex is optional routing.** Pace can ask Vex for model and effort recommendations. The selected coding runtime still executes the turn.
- **The session store is local.** Pace stores schema 2 preferences, conversation index, task state, and artifacts beneath `~/.pace/v2`; legacy config and conversations stay untouched outside discovery; Codex authentication and thread history remain managed by Codex.
- **The VS Code extension is a reader.** It opens Markdown plans and artifacts saved by Pace; it does not run agent turns.

See [task workflows](task-workflows.md) for more on planning, execution, routing, and recovery.

The [agent contract and caller map](agent-capabilities.md) documents this Stage 1 boundary, native session identity and the remaining ACP migration work.
