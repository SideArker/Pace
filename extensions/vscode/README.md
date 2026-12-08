# Pace for VS Code

Read Pace implementation plans and artifacts saved in conversation `artifacts/` folders under `~/.pace/sessions/` or in `.pace/artifacts/`. Opening a `.pace-plan.md` file uses the Pace reader by default. For any other Markdown file, select **Pace Markdown Preview** in **Reopen Editor With...**. The normal Markdown editor remains available.

The Pace activity bar view lists all artifacts from saved conversations for the current workspace, as well as project-local artifacts. Use its refresh button after Pace saves a new artifact. Reader headings form a colored table of contents (`h1`–`h3`). `User Review` / `Important` (purple), `Info` / `Note` (blue), `Tip` (green), `Warning` / `Decision` (yellow), and `Caution` (red) callouts tint their panel and section accent. File-change headings (`[NEW]`, `[MODIFY]`, `[DELETE]`) render as pill badges alongside clickable file links (including `#L10-L20` ranges), task lists render as checkboxes, and fenced code blocks show their language tag. Add a comment to any paragraph or list item, then use the fixed **Copy comments** button to copy compact, grouped feedback with its section and quoted text. Comments stay in preview state and do not change the Markdown file.

For a reader test, open `.pace/artifacts/sample-plans-view-auto-refresh.pace-plan.md` from the repository. It contains navigation, callouts, task lists, and source-file links. This project-local sample is separate from plans generated for a Pace conversation.

## Local install

Install the latest packaged extension from the [GitHub Releases](https://github.com/SideArker/Pace/releases) page, or run `gh release download ext-0.1.8 --repo SideArker/Pace --pattern '*.vsix'` and `code --install-extension pace-plan-reader-0.1.8.vsix`. Replace `0.1.8` with release version. Releases use tags such as `ext-1.0.0`; the tag must match extension version in `package.json`.

To build locally, run `npm ci --include=dev && npm run package` from `extensions/vscode`, then install the generated VSIX with `code --install-extension pace-plan-reader-<version>.vsix`. The Pace artifacts view shows plan and file icons with any VS Code file icon theme.
