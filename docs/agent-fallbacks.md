# Agent fallback backlog

These are proposals, **not implemented fallback paths**. Optional capability failure
should produce one short notice and leave the conversation usable. Turn failure
remains a turn error. Do not silently switch agents, authentication or security modes.

| Missing capability | Proposal for future work | Risk / cost | Proof required before implementation |
| --- | --- | --- | --- |
| Native resume | Explicit new session plus Pace public handoff | Extra input tokens; tool/runtime state is lost; summary may omit facts | Restart, interrupted turn, A → B → A, bounded history, artifacts and undo; label as handoff rather than native resume |
| Native compaction | Explicit checkpoint and new session | Additional model call and lossy context; no promise of lossless summarization | Completion/failure/cancel lifecycle, marker retention, accounting unknown and user-visible distinction; AGY recall after `/compact` is insufficient |
| Mid-turn steering | Keep message queued until the turn ends | Delayed intervention and different execution order | Queue identity, finish/send race, cancellation and exactly-once dequeue; current researched Codex/AGY support native steering |
| Elicitation | Nonsensitive question in chat | Loses structured dialog and may require another turn | Answer linkage, cancel, noninteractive CLI and remote; do not collect credentials in ordinary text/forms |
| Secure secret/OAuth flow | Explain that secure flow is unavailable and direct user to official agent login | Specific operation may be unavailable | Real URL/OAuth completion and cancellation, redaction of storage/transcript/logs; no substitute OAuth or credential transfer |
| Unknown pricing, usage or quota | Show unknown or an unavailable optional read | No numerical estimate; incomplete accounting must remain incomplete | Source/model/agent identity, cache/fresh/thought mapping, partial cancel/crash and no zero default; pricing changes belong to Stage 2 |
| Unconfirmed native mode | Do not advertise isolation beyond evidence; retain the selected native ID | Some workflow guarantees cannot be offered | Effective native settings and filesystem/network tests; investigate AGY EROFS rather than disabling sandbox |
| Optional memory/MCP/skills | One notice, continue without that optional operation | Tool absent for this turn; no automatic repeated model calls | Real storage/auth failures, role scope/ledger and finalization; no raw backend bypass |
| Unsupported image/attachment | Explicitly report unavailable access and retain artifact path when accessible | Agent may need to inspect a file or ask for missing input | Negotiated image/content format and safe path access; never pretend the attachment was delivered |

ACP process failures, replay isolation, ownership and recovery are correctness work,
not reasons to add failover. Persistent worker lifecycle and native auth remain
adapter-specific. This stage introduces no universal sandbox or plugin framework.
