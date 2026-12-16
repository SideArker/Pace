import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(new URL("./tools/eslint/package.json", import.meta.url));
const tseslint = require("typescript-eslint");
const reactHooks = require("eslint-plugin-react-hooks");

const rootDir = dirname(fileURLToPath(import.meta.url));
const advisoryMode = process.env.PACE_ESLINT_ADVISORY === "1";

const blockingRules = {
  // Core JS / TS correctness rules (verified clean on P04 baseline)
  "for-direction": "error",
  "getter-return": "error",
  "no-async-promise-executor": "error",
  "no-compare-neg-zero": "error",
  "no-cond-assign": "error",
  "no-const-assign": "error",
  "no-constant-binary-expression": "error",
  "no-dupe-else-if": "error",
  "no-dupe-keys": "error",
  "no-duplicate-case": "error",
  "no-empty": ["error", { allowEmptyCatch: true }],
  "no-extra-boolean-cast": "error",
  "no-func-assign": "error",
  "no-import-assign": "error",
  "no-loss-of-precision": "error",
  "no-obj-calls": "error",
  "no-self-assign": "error",
  "no-setter-return": "error",
  "no-this-before-super": "error",
  "no-unexpected-multiline": "error",
  "no-unreachable": "error",
  "no-unsafe-negation": "error",
  "use-isnan": "error",
  "valid-typeof": "error",
  // TypeScript-aware correctness rules (verified clean on P04 baseline)
  "@typescript-eslint/await-thenable": "error",
  "@typescript-eslint/no-array-delete": "error",
  "@typescript-eslint/no-duplicate-enum-values": "error",
  "@typescript-eslint/no-for-in-array": "error",
  "@typescript-eslint/no-implied-eval": "error",
  "@typescript-eslint/no-unsafe-declaration-merging": "error",
  // React hooks correctness (enforced across all components; focus.tsx P01 test-shim baselined below)
  "react-hooks/rules-of-hooks": "error",
};

const advisoryRules = {
  "no-constant-condition": "warn",
  "no-ex-assign": "warn",
  "no-unsafe-finally": "warn",
  "no-useless-assignment": "warn",
  "no-useless-escape": "warn",
  "preserve-caught-error": "warn",
  "@typescript-eslint/no-base-to-string": "warn",
  "@typescript-eslint/no-floating-promises": "warn",
  "@typescript-eslint/no-misused-promises": ["warn", { checksVoidReturn: { attributes: false } }],
  "@typescript-eslint/no-unnecessary-type-assertion": "warn",
  "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" }],
  "@typescript-eslint/only-throw-error": "warn",
  "react-hooks/exhaustive-deps": "warn",
};

export default [
  {
    ignores: [
      "dist/**",
      "node_modules/**",
      "tools/**",
      "extensions/**/node_modules/**",
      "extensions/**/dist/**",
      "extensions/**/out/**",
      "benchmark/results/**",
      "benchmark/reports/**",
      "**/*.d.ts",
      "**/*.js",
      "**/*.mjs",
    ],
  },
  {
    files: ["src/**/*.{ts,tsx}", "tests/**/*.{ts,tsx}", "scripts/**/*.ts", "benchmark/**/*.ts", "extensions/vscode/src/**/*.ts"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        project: [resolve(rootDir, "tsconfig.eslint.json"), resolve(rootDir, "extensions/vscode/tsconfig.json")],
        tsconfigRootDir: rootDir,
      },
    },
    plugins: {
      "@typescript-eslint": tseslint.plugin,
      "react-hooks": reactHooks,
    },
    rules: {
      ...blockingRules,
      ...(advisoryMode ? advisoryRules : {}),
    },
  },
  // Tracked P04 baseline exception (P01 defensive typeof useStdin check for mocked Ink unit tests; tracked for P11).
  {
    files: ["src/ui/input/focus.tsx"],
    rules: {
      "react-hooks/rules-of-hooks": advisoryMode ? "warn" : "off",
    },
  },
];
