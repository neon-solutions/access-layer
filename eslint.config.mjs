// Oxlint checks the whole repository. ESLint only adds the rules of @tanstack/oracles.
import oracles from "@tanstack/eslint-plugin-oracles";
import tsParser from "@typescript-eslint/parser";

export default [
  { ignores: ["dist/**", "tools/**", "web/**", "examples/**"] },
  {
    files: ["**/*.ts"],
    languageOptions: { parser: tsParser },
    // The comments that turn off rules name rules of Oxlint.
    linterOptions: { reportUnusedDisableDirectives: "off" },
  },
  oracles.configs.recommended,
  oracles.configs.production,
];
