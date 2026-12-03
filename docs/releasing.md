# Releasing Pace

The terminal client is published as `@sidearker/pace`. The VS Code extension has its own version and `ext-*` release workflow; a CLI release does not require an extension version bump.

## Prepare the CLI

1. Use Node.js 22+ (Node.js 22.12+ for the development test toolchain) and start from the intended release commit with no unrelated working-tree changes.
2. Set the same release version in `package.json`, both root package entries in `package-lock.json`, and `pace.latest` in `versions.json`. `package.json` is the runtime version source for the CLI and protocol clients. Do not change model prices or their verification date merely to release Pace.
3. Update `CHANGELOG.md` from the last published npm package's `gitHead`, available through `npm view @sidearker/pace@latest gitHead`.
4. Install and validate:

   ```sh
   npm ci
   npm run release:check
   npm --prefix extensions/vscode ci
   npm --prefix extensions/vscode test
   ```

   `release:check` builds Pace from a clean `dist`, checks the benchmark types, and runs all CLI/core/UI tests, including the installed Vex MCP process against a local provider stub without live model requests. `prepublishOnly` runs this gate again before `npm publish`, followed by `npm audit --omit=dev --audit-level=high`. High/critical advisories or an unavailable audit service stop publication. The extension tests check compatibility of the separately shipped reader.

5. Inspect and build the npm package:

   ```sh
   npm pack --dry-run --json
   npm pack
   ```

   Confirm the CLI entrypoint, `bin/`, bundled skills and their attribution, routing defaults, release manifest, changelog, README, and license are present. Local settings, credentials, tests, and source files must be absent. Save the tarball outside the checkout or remove it after checking it.

6. Install the tarball in a temporary directory, using its absolute path:

   ```sh
   npm install --prefix /path/to/temporary-directory --omit=dev /absolute/path/to/sidearker-pace-1.1.0.tgz
   ```

   Run the installed `pace --version`, `pace --help`, `pace sessions`, and `pace exec` with an isolated home directory. Expect version `1.1.0`, no saved conversations, and exit status 2 for the missing exec prompt. Check `vex` and `jev` entrypoints too. Installed help must hide checkout-only `/feedback` and `/benchmark` commands.

7. Check interactive startup/setup, resume, a coding turn, steering, file review, and cancellation in a real terminal. The Windows PowerShell smoke workflow must pass on Node.js 22. Automated mocks and a Linux package smoke check alone do not verify Windows/macOS rendering or live Codex authentication. Review any enabled Remote/memory behavior affected by changes in the release.

## Publish the CLI

Resolve the [open dependency blocker](#open-dependency-blocker) before publishing 1.1.0.

Preparation does not publish to npm or create a GitHub release. When the checks and review are complete, commit the release changes, verify that `1.1.0` is still unused on npm, and publish intentionally:

```sh
npm publish --access public
```

After npm confirms publication, push the release commit and a `v1.1.0` tag, and create GitHub release notes from the matching changelog. There is no automatic CLI publishing workflow. `versions.json` is fetched from `main`, so pushing its new `pace.latest` advertises the release; coordinate that push with npm publication.

Verify `npm view @sidearker/pace@1.1.0 version dist.integrity`, then install that exact version in a clean directory and repeat the CLI smoke check. Keep publish credentials and OTPs out of repository files and logs.

## Open dependency blocker

Checked on 2026-12-02: the production audit was reduced from 17 affected package entries (1 critical, 7 high, 9 moderate) to **2 high entries for one remaining advisory**: `@sidearker/vex-mcp@0.1.2` depends on `zod@^3.0.0`, resolved to `3.25.76`. [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) lists versions below `4.6.6` as affected by memory exhaustion while validating oversized collections. The audit flags both Zod and its parent Vex package; these are not two independent vulnerabilities.

Vex 0.1.2 is the latest published version checked. Its Zod 3 schemas use APIs that differ from Zod 4, including single-argument `z.record`. Pace does not force a cross-major override or edit installed dependency files. A compatible upstream Vex release using patched Zod is needed. Update Pace's minimum Vex version and lockfile to that release, rerun the integration test/full checks, and confirm the audit on both the checkout and a fresh tarball install. Until then, the publication gate intentionally fails on this advisory.

## Publish the VS Code reader separately

If the extension itself changes, bump its `package.json` and lockfile, run its tests and `npm run package` in `extensions/vscode`, then push the matching `ext-<version>` tag. `.github/workflows/vscode-extension-release.yml` builds the VSIX and publishes its GitHub release. Leave the extension version unchanged for a CLI-only release.
