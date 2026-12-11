# Pace architecture

Pace is a terminal coding client that coordinates complete coding agents. The conversation, task goal and public history belong to Pace. An agent carries out work through its own harness, tools, login and native session.

## Components

- The TUI and `pace exec` accept work and present results. The TUI also handles questions, approvals, queues, file review and conversation switching.
- The orchestrator owns task state and the plan, execute and verify workflow. It prepares the context for a turn, records attempts and coordinates handoffs.
- `AgentRunner` is the contract between the orchestrator and a coding harness. It describes execution, progress, errors, questions, approval choices and optional operations such as compaction.
- `PaceStore` saves configuration, conversation history, task state and artifacts locally, organized by project and conversation.
- Vex recommends model/settings routes and workflows. The selected agent executes the task; Vex does not replace the harness with a raw model API call.

The current working backend is Codex App Server over JSON-RPC on standard input and output. ACP is the target communication protocol for Codex and AGY. The neutral runner contract and agent-qualified session state already exist; ACP and AGY are not selectable product backends yet. App Server also supplies the native benchmark transport.

```mermaid
flowchart TD
  UI["TUI / pace exec / remote host"] --> Core["Workflow orchestrator"]
  Core --> Store["Pace conversations, tasks and artifacts"]
  Core --> Vex["Vex: workflow and route selection"]
  Core --> Runner["AgentRunner"]
  Runner --> Native["Codex App Server: available backend"]
  Runner -. "target transport" .-> ACP["ACP"]
  ACP --> Codex["Codex harness"]
  ACP --> AGY["AGY harness"]
```

## Tasks and agent sessions

A route identifies an agent, backend, model and supported native settings. Model names and native session IDs are scoped to their agent/backend pair, so identical strings from different harnesses do not refer to the same execution.

A concrete route without an effort uses native defaults. Explicit `selection: "vex"` delegates settings selection; a workflow route of `"vex"` delegates route selection. Omitting effort does not implicitly request routing.

Each attempt records its role, route, native session, outcome and known usage. Pace retains separate sessions for each harness and role. Returning to a harness supplies public work completed since its last synchronization. Handoffs include the task goal, user constraints, results and artifact references within a bounded context budget. Reasoning traces and raw tool state remain with the originating runtime.

Undo and history changes invalidate native context that no longer matches the conversation, while retaining historical attempt authorship. Checkpoints and native compaction are separate operations; compaction is optional and its absence does not prevent ordinary turns.

## Authentication, tools and permissions

Each agent uses its official login and keeps its own tools, MCP configuration and native security modes. Pace does not proxy model credentials or share one provider's permissions with another. A workflow role such as scout or verifier describes responsibility; it is not an OS sandbox policy.

The target ACP integration presents the options and native mode/profile IDs offered by the selected agent. Different agents' modes are not assumed to provide equivalent filesystem or network isolation. Native approval requests and questions are distinct interactions. Pace's own Bash permissions remain separate from the coding agent's settings.

Optional features such as quota, memory, compaction and detailed usage depend on the adapter. Missing information is reported as unavailable; incomplete usage stays incomplete. An optional feature failure should not make the conversation unusable. A failed agent turn remains a turn error, without silently switching providers or changing security modes.

## Persistence and older conversations

The current storage schema is `schemaVersion: 2`, stored under `~/.pace/v2/`:

- `config.json` contains models, routing preferences and application settings.
- `sessions/<project hash>/<conversation UUID>.json` is the authoritative conversation.
- `sessions/<project hash>/metadata/<UUID>.json` is a disposable list projection, rebuilt when its cache version or source fingerprint changes.
- `sessions/<project hash>/<UUID>/` holds conversation artifacts and file history. Project-level content-addressed edit blobs support file undo and review.

Metadata projections are never saved over full histories. Writes use revision checks and per-session serialization so background work and user actions do not overwrite each other's changes.

Older Codex conversations are discovered alongside current data. Opening one converts its known Codex routes and native IDs to the current contract and saves a writable copy with its artifacts and file history. The original conversation and files stay in place. Previously imported conversations are listed once; an unrelated UUID collision receives a separate stable ID. A conversation still owned by an older running Pace process must finish before import. Discovery alone does not resume saved commands or retries.

The old configuration is kept but not imported; the new configuration starts with current defaults. Absolute references to external artifacts retain their location. Data schema versions describe compatibility and are independent of npm release numbers; a patch release does not require a new storage directory.

## Routing and runtime boundaries

The target ACP runtime selects a full agent harness and its native settings. Automatic cross-provider routing requires verified integration capabilities and authorization for the actual account/context transfer. It is not enabled by merely adding an agent to a model catalog. There is no automatic failover between providers.

Pricing should be an optional API list-price estimate with a stated source, separate from token usage, subscription billing and quota. The current native routing implementation still uses its existing priced Codex pool; this is a current limitation, not the intended shared routing contract.

The remote host exposes Pace's domain to a separate client. Its current protocol remains the native Codex contract; an agent-aware ACP host contract and matching remote client are not available yet. The VS Code extension reads Markdown plans and artifacts and does not execute turns.

See [task workflows](task-workflows.md), [rules and memory](rules.md) and [testing](testing.md) for user workflows and verification commands.
