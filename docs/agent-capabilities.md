# Agent contract and migration map

Stage 1 keeps Codex **App Server** as the production transport. `src/core/agent.ts`
owns `AgentRunner`, `AgentRunError`, execution/progress, native approval option IDs,
capability status and optional compaction. ACP and AGY are not product backends yet.
Workflow roles describe Pace work; they do not define equivalent OS sandboxes.

## Data contract

Config and sessions require `schemaVersion: 2`. Under `PaceStore.baseDir`:

- `v2/config.json`: fresh configuration; missing config uses the bundled defaults.
- `v2/sessions/<project hash>/<conversation UUID>.json`: authoritative session.
- `v2/sessions/<project hash>/metadata/<UUID>.json`: disposable cache version 2,
  keyed by source file fingerprint. Incompatible caches rebuild from full v2 data.
- `v2/sessions/<project hash>/<UUID>/`: artifacts, file review and recovery data.

Old `config.json` and `sessions/` remain Legacy, outside discovery and execution.
No migration, deletion, automatic repair or default identity is applied to them.
The store emits one short compatibility notice when loading config in a legacy home.
Absolute external artifact references keep their location; relative references resolve
in the conversation namespace. A metadata-only projection cannot be saved as a full
session, including via `update`.

Routes and model options carry `agent` and `backend`. Model names are unique within
that pair, not across providers. Concrete `{agent, backend, model}` uses native defaults.
`selection: "vex"` explicitly delegates settings for an optional fixed model;
workflow `"vex"` delegates its route. Missing effort never implies delegation.
Effort strings and catalog option IDs are agent-owned. Config/session validation does
not require a model to be currently available or GPT 6+. The active Codex catalog
and picker remain native integrations in this stage. Native Codex validates its own
supported efforts at execution, accepts an explicit `profileId`, and rejects
unsupported settings instead of silently ignoring them.

`agentSession: {agent, backend, id}` qualifies native IDs on attempts and role state.
Route plus native `threadId` also records harness ownership. Context readings use
`JSON.stringify([agent, backend, nativeId])` as their dictionary key; the App Server
measurement parser lives in `integrations/app-server-usage.ts`. `agentSessions[role]`
retains each harness's ID, native settings, `syncedThrough` turn and synchronized
attempt IDs. Returning to a harness resumes only its own ID and adds public results,
goal, instructions, constraints and artifact references since its last synchronization.
Handoff excludes reasoning traces and raw tool-call state, bounds excerpts and gives
the authoritative saved file path for omitted public evidence. Unsupported nontext
attachments are explicitly unavailable. Undo/rewind/delete invalidate all resumable
harness contexts while keeping authorship of historical attempts.

## Caller migration map

Module paths in the table are relative to `src/` unless they explicitly start with
`tests/`, `scripts/`, `benchmark/` configuration or a repository root filename.
Each row lists concrete files/symbols and the reason for retaining or replacing the
path. Stage 1 moves contract imports throughout `src`, scripts and tests. Stage 2
integrates ACP; Stage 3 closes this map after switching the ordinary default.

| Files / symbols | Responsibility | Target / stage | Retention or removal reason |
| --- | --- | --- | --- |
| `components/app/runtime.ts` (`runner`), `core/exec.ts` (`execTurn`), `entrypoints/cli-app.tsx` (`remote start`) | TUI, noninteractive and remote runner construction | `agent-runtime` in Stage 2 | Keep native construction in Stage 1; exec denial and exit codes stay intact |
| `integrations/app-server-runner.ts` (`AppServerRunner.run`, `.compact`) | Native execution, resume, steering, dynamic memory | Implements `AgentRunner` now; ACP adapter Stage 2; native audit Stage 3 | Needed by production and benchmark comparisons |
| `integrations/app-server-process.ts` (`AppServer`, `serverArgs`), `app-server-config.ts` | Process/RPC, launch configuration | Shared ACP transport Stage 2; assess native needs Stage 3 | Benchmark isolation and native config remain concrete callers |
| `integrations/app-server-protocol.ts` (`appServerThreadParams`, `appServerTurnParams`, `appUsage`) | Codex permissions, turn arguments, token mapping | Explicit native integration; ACP mapping Stage 2 | Native tests/benchmarks still need these arguments |
| `integrations/app-server-progress.ts` (`AppServerProgress`), `codex-events.ts` (`appItemProgress`, `fileChangeProgress`), `app-server-usage.ts` (`TurnUsage`) | Native updates, files and accounting | ACP mapping Stage 2; native coverage Stage 3 | Preserve native regressions and partial usage |
| `integrations/app-server-requests.ts` (`registerAppServerRequests`) | Native questions, command/file approvals, memory calls | Native option/outcome mapping and MCP wrapper Stage 2 | Keep command-risk checks and role scope |
| `integrations/codex-types.ts`, `codex.ts` | Previous contract/barrel imports | Contract moved to `core/agent.ts` Stage 1 | No CodexRunner/CodexRunError aliases; temporary re-export and native barrel assessed Stage 3 |
| `core/orchestrator.ts`, `workflow-stages.ts`, `side-answers.ts`, `orchestrator-routing.ts` | Full-harness workflow, scouts, verifier, aside and fallback | Neutral contract Stage 1; runtime/pool boundaries Stage 2 | Keep existing Codex routing/pricing/12-option limit until their planned stages |
| `core/task-execution.ts` (`durableRunner`, `compactSession`), `checkpoint.ts`, `agent-context.ts` | Durable attempts, partial usage, compaction, checkpoint, synchronization | Neutral operation/session ownership Stage 1 | Compaction no longer depends on the adapter class |
| `core/orchestrator-helpers.ts`, `orchestrator-prompts.ts`, `prompt-trace.ts`, `public-transcript.ts`, `components/turn-runner.ts`, `queue-steering.ts` | Handoff/history, trace, transcript, steering, title/checkpoint work | Contract/identity Stage 1; capability prompts Stage 2 | Host workflow and public history remain Pace-owned |
| `shared/types.ts`, `shared/config.ts`, `core/session-model.ts`, `session-record.ts`, `sessions.ts`, `sessions-revisions.ts` | Routes, native settings, namespace, cache, revisions, undo | Version 2 in Stage 1 | Preserve queues and serialization; no Legacy import |
| `integrations/models.ts` (`readAvailableModels`, `parseModelPage`), `components/app/useModelRouting.ts`, `routing-commands.ts`, `StartupSetup.tsx` | Native model discovery, settings UI, defaults | Identity/delegation Stage 1; dual catalogs/Functions Stage 2 | Native catalog filter stays here until Stage 2, outside common persistence |
| `core/routing/router.ts`, `pricing.ts`, `routing-prompts.ts`, `core/vex/{requests,context,client}.ts`, `routing-prompts.default.json` | Candidate IDs, prices, Vex contexts and prompts | Identity types Stage 1; price removal Stage 2; 64-option routing Stage 3 | Do not expand Vex or change routing objective in Stage 1 |
| `integrations/usage.ts`, `core/usage-retry.ts`, `components/app/useUsage.ts`, `info-commands.ts` | Codex quota, OpenAI connectivity/retry, estimates | Agent-specific probes Stage 2 | Quota is separate from billing/context; no AGY probe via OpenAI |
| `integrations/codex-cli.ts`, `core/rules.ts`, `components/McpManager.tsx`, `core/system/skills.ts`, `entrypoints/cli.ts` | Native login/MCP config, rules, skills, command dispatch | Explicit agent integration Stage 2 | Agent keeps own auth/config; no shared credentials or inferred sandbox |
| `core/process-lock.ts` (`ownerIsLive`), `core/sessions.ts` (`attemptOwnerIsLive`) | Native execution leases and surviving child ownership | Persistent-worker distinction in Stage 2 | Native one-process-per-turn semantics stay unchanged in Stage 1; idle ACP workers do not exist yet |
| `entrypoints/startup-setup.tsx` (`needsStartupSetup`), `core/file-edits.ts`, `file-history.ts`, `core/memory/access.ts` (`validSource`), `memory/resolved.ts` | Secondary data readers, file snapshots and context invalidation | Follow v2 namespace and qualified identity in Stage 1 | Ignore Legacy startup preferences; never snapshot storage; memory validates new-schema sources; every reset invalidates provider sessions |
| `core/memory/{access,resolved,global}.ts`, `integrations/basic-memory.ts` | Scope, ledger, backend, finalization | Existing ownership stays; host MCP wrapper Stage 2 | Transport does not replace MemoryAccess authorization |
| `remote/{domain,protocol,session-projection,server}.ts` | Host catalogs, strict wire route, interactions, projections | New protocol Stage 2 | Stage 1 only translates native boundary types; v1 is not a migration contract |
| `scripts/live-smoke.ts`, `rules-smoke.ts` | Opt-in native product and instructions evidence | New namespace/neutral types Stage 1; explicit ACP smoke Stage 2 | Native smoke is comparison evidence, never ACP proof |
| `benchmark/transports.ts`, `isolation.ts`, `drivers/{fresh-completion,memory}.ts`, `memory-agent.ts`, `memory-prepare.ts`, `service.ts`, `control.ts` | Subclassed native runner, sandbox fixtures, model-call control | Neutral types Stage 1; minimal native integration audit Stage 3 | Preserve isolation, dataset formats and benchmark behavior; no AGY benchmarks |
| `package.json`, `package-lock.json` (`@openai/codex`, Vex MCP), `benchmark/tsconfig.json` | Native harness dependency and benchmark compilation | No dependency change Stage 1; pinned ACP Stage 2; Vex override Stage 3 | ACP still needs native Codex; do not delete package solely for transport change |
| `tests/{execution,app-server-progress,app-server-steering,compact,usage-attribution,large-input,external-mcp,global-memory}.test.ts` | Native protocol/mock regressions | Imports Stage 1; ACP equivalents Stage 2; retain needed native tests Stage 3 | Existing native behavior remains under test |
| `tests/{sessions,session-revisions,workflow-session,durable-workflow,conversation-metadata,agent-format,history-retention,checkpoint,compaction-accounting}.test.ts` | Data, roles, undo, durability, metadata and accounting | V2 and neutral contract Stage 1 | Legacy fixtures test rejection and unchanged bytes only |
| `tests/{router,routing-selection,models,vex-context,vex-mcp,routing-prompts,routing-ux}.test.*` | Routing, catalogs and UI | New types/delegation Stage 1; capabilities Stage 2; expanded MCP Stage 3 | Keep workflow/ordinary decisions and native candidate pool |
| Remaining contract consumers: `tests/{concurrency,memory-initialization,memory-benchmark,offline-steering,question-interactions,remote-domain,shell-runner,skills,streaming-transcript,turn-runner-retry,turn-runner-workflow,vex-role-isolation}.test.*`; `components/{ApprovalPanel,QuestionPanel,RunningProcesses,useAppInput,question-draft,shell-runner}.ts*`; `components/app/{auxiliary-actions,interaction-actions,transcript-actions,useAppState}.ts` | UI and execution boundaries typed by progress/questions/errors | Import `core/agent.ts` Stage 1 | Do not retain transport-owned contract dependencies |
| `tests/{benchmark-center,benchmark-driver-smoke,benchmark-provenance,benchmark-review,codex-cli-resolution,exec-cli,rules,rules-manager,mcp-manager,remote-host,remote-projection}.test.*` | Native entrypoint/config, remote and benchmark evidence | Preserve coverage; adjust affected data fixtures Stage 1; acceptance Stage 2/3 | A passing mock test does not replace live product evidence |

## Versioned research evidence (input, not product acceptance)

Research was performed on Linux, Node 22.23.3, npm 10.9.9: Pace Codex 0.160.0,
`codex-acp` 2.13.0 with Codex 0.172.0 and ACP SDK 2.12.1, AGY 1.5.28.
The archived research directory is
`/home/SideArker/.pace/sessions/f5d0055b652193a3f8d0bf57caed340f3e5ed6c4f85c70ff52519a87fadf95c4/1317c4fe-0175-47cd-8961-cc71392f808c/artifacts/`.
Read `acp-research-report.md`, `acp-research-evidence/README.md` and `coverage-v2.md` there.
No claims here generalize to other platforms or adapter versions.

| Mechanism | Research result and boundary | Required product proof |
| --- | --- | --- |
| Stable ACP v1 initialize/new/load/prompt/update, content/images, elicitation, permission selected/cancelled, cancel | Both agents passed streaming, images, questions/free text, approvals, two restarts, parallel sessions | Stage 2 product tests including replay/live separation and correlation |
| Session loading | Old `-32602` was a probe bug: load response has no sessionId; request ID must be retained | Never treat replay as a fresh attempt, even on load cancellation/exit |
| Steering | Agent extensions: Codex `_session/steering`; AGY concurrent `session/prompt` | Idle race and injected/new-turn distinction; Codex `promptRequired` queue semantics |
| Compaction | Negotiated stable `compaction_update`; Codex lifecycle passed; AGY `/compact` recall only | AGY lifecycle remains **unknown**; recall does not prove shorter context |
| Usage | `usage_update` describes context; detailed prompt token usage is unstable | Normalize cached/fresh input, avoid double counting thoughts; cancel partial and crash unknown |
| Native permissions | Codex named/default profiles passed; AGY approvals passed after isolated profile, workspace writes returned EROFS | Diagnose AGY effective mode/args/env/cwd/mounts, then successful project write in Stage 2; no automatic full access |
| Memory and MCP | Real model/MCP/MemoryAccess/role ledger; Basic Memory storage stub. HTTP bearer valid/invalid passed; AGY process per session | Real Basic Memory, auth, failures and role finalization via Pace |
| Secrets/OAuth | No real secret=true or secure URL/OAuth completion proof | Real secure flow and redaction remain unknown; separate Stage 2 acceptance |
| Cancel child liveness | Three native/ACP paths checked absence of final write beyond 21s | Product cancel and worker/recovery tests Stage 2 |
| Vex | OpenRouter typed API: 64 routes plus abstention; current MCP rejects >12; TypeSafe unavailable | Changed local MCP end-to-end and TypeSafe proof Stage 3 |
| Cross-provider auth/terms | Official harness logins used independently; exact target account/auth handoff unresolved | Resolve before first real cross-provider context transfer, including manual Stage 2 |

Research baseline 222 PASS is historical. New Stage 1 regression and live results
belong to `stage-1-report.md`. Earlier broken probes are superseded by v2 diagnoses;
they are not evidence that resume/approvals are unavailable. No ACP test was rerun
as part of this stage.
