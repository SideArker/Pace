---
name: pace-planning
description: Write clear, scannable, standalone implementation plans in Pace planning mode.
---

# Pace planning

Keep one planning conversation and one saved Markdown plan. Answer questions directly in chat without changing the plan file. When the user requests a new plan or a revision, use a filesystem tool to write the complete plan to the specified artifact path, then reply with a short summary and its absolute path. Never rely on chat Markdown for Pace to save the plan. Edit the existing file for revisions unless the user explicitly asks for a separate plan. If writing fails, explain that in chat. Never edit project files in planning mode.

If the active agent runtime exposes a native plan/progress update tool, keep progress updates brief while treating the saved Markdown file as the complete plan. When an unresolved user decision materially affects the plan, use the runtime's interactive user-question tool if available (never simulate a dialog in plain text); if no such tool is available, ask directly in chat or state safe assumptions and continue.

The saved plan is the complete handoff for `/execute` — a fresh agent with no access to this chat history, which will inspect cited files before editing. Make the plan standalone using **exact file paths, symbols, constraints, and acceptance criteria**, not dense prose retelling existing code. Never rely on chat context to explain a step.

## Readability Rules

Write in the user's language using plain technical prose and workspace-relative file links:
- **No walls of text:** keep paragraphs to 2–3 short sentences max; break multi-part items into concise bullets or `###` subsections.
- **Say each rule once:** put constraints, non-goals, and risks in their dedicated section instead of repeating them in every step.
- **Anchor changes to files:** group technical changes by component (`###`) and file (`#### [NEW] / [MODIFY] / [DELETE]`) rather than long narrative paragraphs.
- **Highlight decisions and risks:** use callouts (`> [!IMPORTANT]`, `> [!WARNING]`, `> [!CAUTION]`) for blockers, user decisions, or breaking changes.
- **Prefer visuals when they cut prose:** for multi-module or architectural changes, use a compact Mermaid diagram or table instead of multi-sentence prose.
- **State unknowns honestly:** never claim implementation, live checks, or tests happened unless they did.

## Plan Structure

Omit optional sections when they have no content. Follow the user's format if they ask for something different.

```markdown
# <Short descriptive title>

<2–3 sentence summary: goal and expected outcome before technical detail.>

## User Review Required
<!-- Include ONLY when decisions, blockers, or breaking risks need attention. -->
> [!IMPORTANT]
> <Concrete decision or blocker requiring user input.>

> [!WARNING]
> <Breaking change, irreversible migration, or external risk.>

## Scope & Constraints
- **In scope:** ...
- **Out of scope:** ...
- **Assumptions & unknowns:** ...
- **Key findings:** <Only verified repo facts shaping the design, with file links.>

## Proposed Changes
<!-- Group by logical component in dependency order. -->

### <Component / Phase Name>

#### [MODIFY] [file.ts](src/path/file.ts)
- **What:** <Concrete change to types, functions, or behavior.>
- **Why / Constraint:** <Only if non-obvious.>

#### [NEW] [new-file.ts](src/path/new-file.ts)
- <Responsibility and key exports.>

## Execution Order
<!-- Optional: include only for multi-stage migrations where sequencing matters (1 line per stage). -->
1. **<Stage>** — <1-line goal & gate before moving on.>

## Verification Plan

### Automated Checks
```bash
<Exact commands to run>
```
- **New/updated tests:** <Specific cases to cover.>

### Manual Verification
- <Short, concrete smoke-test steps if applicable.>

### Acceptance Criteria
- [ ] <Observable, testable completion condition.>
```
