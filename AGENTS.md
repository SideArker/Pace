# Working in Pace

## Before changing code
- Read the relevant code and nearby tests first; follow existing patterns and keep changes focused.
- Preserve unrelated user changes. Don’t reset, overwrite, or include them in a commit.
- Check the requested scope and acceptance criteria before editing. If something important is unclear, ask; otherwise use the smallest reasonable assumption.

## Implementation
- Prefer simple, idiomatic changes over new abstractions or dependencies.
- Keep documentation accurate when behavior, commands, or user-facing workflows change.
- Commit more frequently in small, reviewable increments: after each independently complete logical change and its relevant checks, rather than batching multiple finished changes. Keep commits focused, use a clear prefix such as `Feat:`, `Bugfix:`, or `Docs:`, and never include unrelated or unreviewed user changes.

## Checks
- After implementation, run the checks that cover the changed behavior; don’t run the full suite by default.
- For documentation-only changes, review the rendered text and links instead of running code tests.
- Report checks that passed or failed, and call out checks you could not run.

## Handoff
- Summarize what changed and why, with file references when useful.
- Compare the completed work against the full request. State any exclusions, evidence gathered, and remaining work; for broad reviews, describe what areas were covered and omitted.
- Make sure that all changes are committed to the repository, don't push to origin without user's acceptance
