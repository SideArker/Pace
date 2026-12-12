# Pace architecture

Pace is a terminal coding client that coordinates complete coding agents. The conversation, task goal and public history belong to Pace. An agent carries out work through its own harness, tools, login and native session.

## Components

- The TUI and `pace exec` accept work and present results. The TUI also handles questions, approvals, queues, file review and conversation switching.
- The orchestrator owns task state and the plan, execute and verify workflow. It prepares the context for a turn, records attempts and coordinates handoffs.
- `AgentRunner` is the contract between the orchestrator and a coding harness. It describes execution, progress, errors, questions, approval choices and optional operations such as compaction.
- `PaceStore` saves configuration, conversation history, task state and artifacts locally, organized by project and conversation.
- Vex recommends model/settings routes and workflows. The selected agent executes the task; Vex does not replace the harness with a raw model API call.

`AgentRuntime` dispatches concrete routes to native ACP harnesses without cross-agent failover. Codex ACP (`@agentclientprotocol/codex-acp`) is the default; AGY ACP (`agy acp --stdio --process-per-session`) is also available. Pace has no direct App Server transport, including model discovery, quota, benchmark inference or smoke scripts. Native harness dependencies remain owned by their adapters.

```mermaid
flowchart TD
  UI["TUI / pace exec / remote host v2"] --> Core["Workflow orchestrator"]
  Core --> Store["Pace conversations, tasks and artifacts"]
  Core --> Vex["Vex: workflow and route selection"]
  Core --> Runner["AgentRuntime / AgentRunner"]
  Runner --> ACP["ACP runtime"]
  ACP --> Codex["codex-acp harness"]
  ACP --> AGY["agy acp harness"]
```

## Tasks and agent sessions

A route identifies an agent, backend, model and supported native settings. Model names and native session IDs are scoped to their agent/backend pair, so identical strings from different harnesses do not refer to the same execution.

A concrete route without an effort uses native defaults. Explicit `selection: "vex"` delegates settings selection; a workflow route of `"vex"` delegates route selection. Omitting effort does not implicitly request routing.

Each attempt records its role, route, native session, outcome and known usage. Pace retains separate sessions for each harness and role. Returning to a harness supplies public work completed since its last synchronization. Handoffs include the task goal, user constraints, results and artifact references within a bounded context budget. Reasoning traces and raw tool state remain with the originating runtime.

Undo and history changes invalidate native context that no longer matches the conversation, while retaining historical attempt authorship. Checkpoints and native compaction are separate operations; compaction is optional and its absence does not prevent ordinary turns.

## Authentication, tools and permissions

Each agent uses its official login and keeps its own tools, MCP configuration and native security modes. Pace does not proxy model credentials or share one provider's permissions with another. A workflow role such as scout or verifier describes responsibility; it is not an OS sandbox policy.

The ACP integration presents the options and native mode/profile IDs offered by the selected agent through `/models` (**Functions**) and `/approval <modeId>`. Different agents' modes are not assumed to provide equivalent filesystem or network isolation. Native approval requests and questions are distinct interactions, and ACP permission responses return exact agent `optionId` selections or cancellation without expanding binary approvals. Project memory (`pace_memory`) is exposed per attempt over authenticated loopback HTTP MCP while preserving `MemoryAccess` role scopes. Pace's own Bash permissions (`/approval bash ...`) remain separate from the coding agent's settings.

The Usage panel checks installed Codex and AGY integrations independently every minute and after turns. Codex limits come from the pinned ACP adapter’s local `/status` command (no inference); AGY limits come from `agy usage --json`, including every model group. Missing quota is reported per agent; failed refreshes retain the last reading. `/agents` checks native CLI installation/version and login without changing credentials. Optional features such as quota, memory, compaction and detailed usage depend on the adapter. Missing information is reported as unavailable; incomplete usage stays incomplete. An optional feature failure should not make the conversation unusable. A failed agent turn remains a turn error, without silently switching providers or changing security modes.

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

Vex selects among up to 64 enabled model/effort combinations across both ACP harnesses. Route descriptions and catalogs identify agent/backend/model, native defaults, supported settings and known capabilities. When native quota readings are available in auto mode, Pace checks them locally and excludes pools with 0% remaining quota while other enabled pools have headroom, without sending usage percentages to Vex. Unknown price or optional quota/compaction does not disqualify an ordinary route. Explicit manual routes retain their settings through `/execute` and verify/revise without calling Vex.

Automatic and manual routing share public conversation context (public task/history/steering/results, approved artifact references and enabled memory) across enabled providers. The configured Vex receiver receives bounded routing/control/assessment evidence in auto mode. Native tools retain their own filesystem access. Pace no longer appends a raw session JSON path to agent prompts.

Executable v2 Codex routes and active native references migrate from `app-server` to `acp`; completed attempts retain historical authorship. Imported older conversation sources remain unchanged. The native Codex ID can be resumed through ACP; a failed resume is surfaced without rerouting or dropping history. Metadata cache v3 rebuilds old projections. There is no automatic failover between providers.

Pace depends on `@sidearker/vex-mcp` `^0.1.4`, which supports up to 64 routing choices directly without `VEX_SERVER_PATH`. The client checks the selected MCP schema and rejects oversized requests if an older Vex server is explicitly selected via `VEX_SERVER_PATH`.

Pricing is an optional API list-price estimate for Codex models with a stated source and check date, separate from token usage, subscription billing and quota. Missing or unknown pricing does not block model discovery, manual selection or automatic routing, and Vex prompts (`routing-prompts.v2.json`) do not optimize dollar cost or load legacy v1 cost-minimizing overrides.

The remote host speaks protocol `v2` (`pace-remote-v2`) and rejects `v1` clients with `426 Upgrade Required`. It projects agent/backend/settings routes, agent capabilities and native modes, and requires `attemptId`, `requestId` and native `optionId` outcomes when answering ACP permission prompts. Updating the separate `Pace-remote` client UI is outside this repository. The VS Code extension reads Markdown plans and artifacts and does not execute turns.

See [task workflows](task-workflows.md), [rules and memory](rules.md) and [testing](testing.md) for user workflows and verification commands.

## Agent messages and transcript

ACP text chunks are buffered per message instead of streamed live into the terminal. While chunks arrive, status reports `Responding…`; a complete message spawns into chat history when a new message, tool call, permission request, or question starts, or when the prompt completes. On success the final assistant message becomes the turn result; earlier commentary remains visible in live and restored chat history. Failed or cancelled turns flush any buffered partial text once. Saved results produced by the earlier ACP concatenation bug are normalized for display only when the public entries prove the exact concatenation; source files are not rewritten.

Ink Static receives all settled rows, including every agent message as soon as it spawns. Only pending tools stay in the live region, and partial ACP tool updates preserve omitted or null status/output fields, so a detail update cannot revive a completed command. ACP tool `kind` is retained in live and persisted activities and determines the displayed operation (Read, Edit, Delete, Move, Search, Execute, Think, Fetch, Switch mode, or Tool). Agent-authored titles remain display text; Pace does not infer a kind from tool names, titles, or raw input. Missing or unknown kinds use Tool. Older saved activities without kind metadata retain their existing display.

ACP form questions retain the request message separately from each field's title and description. Required fields follow the schema's `required` list; optional fields can be left blank. Enum labels are displayed while their underlying values are returned, booleans use explicit choices, and arrays use multi-select controls. Schema defaults prepopulate drafts. The terminal and remote answer path share schema validation using the installed MCP SDK validator, and ACP responses preserve scalar types. An accepted optional form can return empty content; cancellation remains a separate outcome.
