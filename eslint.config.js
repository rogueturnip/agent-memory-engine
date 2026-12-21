import js from "@eslint/js";
import eslintConfigPrettier from "eslint-config-prettier";
import tseslint from "typescript-eslint";

/** @type {import("eslint").Linter.Config[]} */
export default [
  js.configs.recommended,
  eslintConfigPrettier,
  ...tseslint.configs.recommended,
  // The library logs only through the logger a host passes in; console is for scripts and tests.
  { rules: { "no-console": "error" } },
  {
    files: ["scripts/**", "evals/**", "**/__tests__/**", "**/*.test.ts", "*.config.ts", "*.config.js"],
    rules: { "no-console": "off" },
  },
  { ignores: ["dist/**", "coverage/**", "node_modules/**", "scripts/consumer/**"] }, // consumer/: type-checked by check-consumer.sh in a clean install
];
