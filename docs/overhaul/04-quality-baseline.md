# Quality Monitoring Baseline (`P05`–`P11`)

Established on the approved `P04` checkpoint (`30e5327`) before `P05` UI changes.

## Tooling & Gate Policy

- **ESLint (`npm run lint`) — Blocking**: Runs ESLint `10.17.0` with `typescript-eslint@8.76.0` (paired with `typescript@6.0.3` inside isolated `tools/eslint/` so root `typescript@^7.0.2` and `scripts/arch-check-lib.ts` remain untouched) and `eslint-plugin-react-hooks@7.1.1`. Enforces verified correctness rules (`react-hooks/rules-of-hooks`, `no-unreachable`, `no-dupe-keys`, `@typescript-eslint/await-thenable`, `@typescript-eslint/no-for-in-array`, etc.) across `src/`, `tests/`, `scripts/`, `benchmark/`, and `extensions/vscode/src/`.
  - **Single tracked blocking-rule baseline exception**: `src/ui/input/focus.tsx:67` (`typeof useStdin === "function" ? useStdin() : undefined`, P01 test-mock guard) — tracked for `P11` (`12`).
- **Advisory Monitoring (`npm run quality:report`) — Non-blocking through `P10`**:
  - **ESLint advisory (`PACE_ESLINT_ADVISORY=1`)**: Reports broader correctness/style/type-safety findings (`no-floating-promises`, `no-misused-promises`, `no-unnecessary-type-assertion`, `no-unused-vars`, `exhaustive-deps`, `preserve-caught-error`, `no-unsafe-finally`, etc.).
  - **Knip (`npm run quality:knip`)**: Reports unused files, dependencies, exports, and types across root and `extensions/vscode`. Findings are candidates only; dynamic/runtime paths must be verified before removal in `P11`.
  - **jscpd (`npm run quality:jscpd`)**: Reports copy-paste duplication across `src/` and `extensions/vscode/src/`.
  - **Architecture (`npm run arch:check`) — Blocking**: Existing TypeScript 7 AST runtime cycle and layer boundary gate (`scripts/arch-check.ts`). Dependency Cruiser is not needed because `arch-check` already covers runtime vs type-only cycles and layer boundaries.
- **Fail-closed execution**: `scripts/quality-report.ts` propagates launch/config/parse failures (ESLint exit `>= 2`, Knip exit `> 1`, jscpd non-zero exit) and never masks analyzer crashes as clean reports.

## Initial Baseline (`30e5327` + quality tooling)

| Check | Status | Initial Counts | Tracked Notes / Owning Stage |
| --- | --- | --- | --- |
| `npm run lint` | Blocking (`0` errors) | `0` errors across `370` files | `src/ui/input/focus.tsx` `rules-of-hooks` baselined for `P11` (`12`) |
| ESLint advisory | Advisory | `0` errors, `821` warnings across `370` files | Top buckets: `no-unnecessary-type-assertion` (`631`), `no-unused-vars` (`94`), `preserve-caught-error` (`24`), `no-base-to-string` (`21`), `exhaustive-deps` (`21`), `no-useless-assignment` (`7`), `no-misused-promises` (`6`), `no-useless-escape` (`5`), `no-floating-promises` (`3`), `no-constant-condition` (`3`), `no-unsafe-finally` (`2`), `no-ex-assign` (`2`), `only-throw-error` (`1`), `rules-of-hooks` (`1`). Fix in touched files; clean remaining debt in `P11`. |
| Knip | Advisory | `3` unused files, `0` deps, `0` devDeps, `28` exports, `21` types, `0` unlisted, `0` unresolved | Unused files: `src/entrypoints/routing-summary.ts` (`P11`), `src/entrypoints/routing-types.ts` (`P11`), `src/integrations/install/index.ts` (barrel). `codex-events.ts` (`P05`/`P06`/`P11`) and `image-input.ts` (`P09`/`P11`) are still imported by legacy tests. |
| jscpd | Advisory | `20` clones, `241 / 32660` lines (`0.74%`) across `210` files | Keep new UI components deduplicated via shared primitives (`P05`–`P10`); reconcile remaining clones in `P11`. |
