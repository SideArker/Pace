# Rules and memory

`/rules` manages Codex instruction files. Select a file, press Enter to edit it, use Enter for newlines and Tab for two spaces, then **Ctrl+S** to save. **Esc** discards the draft and returns to the list. Missing files are created only when saved. Empty content is allowed. Existing file permissions are preserved; stale saves are rejected and keep the draft open. Symlinked instruction files must be edited with an external editor.

The panel lists `AGENTS.md` and `AGENTS.override.md` in the Codex home (`CODEX_HOME`, otherwise `~/.codex`) and each directory from the Git root to the current project working directory. Outside Git it lists only that working directory and the Codex home. A non-empty override takes precedence over the standard file in its own directory; shadowed files are labelled. The panel manages these standard filenames, not custom fallback files from Codex configuration. Codex remains responsible for loading instructions, applying its configured size limit and fallback filenames. A file being present in this panel is not proof that its entire contents were loaded by an existing agent.

Saving edits the Markdown file directly; Pace does not append another copy to the prompt or change memory. Global files affect other Codex projects and clients using the same Codex home. Project files can be reviewed and committed with the repository. No existing preferences are migrated automatically.

After saving, choose **New conversation** (or close the panel and use `/new`) to start a fresh agent thread with updated instructions. A save does not alter an agent invocation already running. Creating a conversation preserves existing conversations and their history.

**Open Memory** in Rules switches directly to `/memory`. Memory's setup, project panel and Global preferences screen each have **Open Rules · AGENTS.md**, so users can return without closing settings first. Navigation does not write either store. An unsaved rules draft must be saved or discarded before switching; an unsaved global preference edit must be saved or cancelled before switching.

Use rules for explicit working instructions, such as required validation commands. Memory retains Pace-only global preferences and selectively recalled project/path/task findings. See [Optional memory](memory.md) for retrieval, provenance and configuration behavior.

Run `npx tsx scripts/rules-smoke.ts` for an opt-in live check. It uses a disposable Codex profile and project, makes at most two real calls using Pace's configured default model, checks global/override loading and an edited file on a fresh thread, reports observed usage, and removes its fixtures. It does not run as part of `npm test`.
