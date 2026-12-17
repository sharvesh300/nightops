// @ts-check
import js from "@eslint/js";
import sonarjs from "eslint-plugin-sonarjs";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["node_modules/**", "coverage/**", "runs/**", "test/.tmp/**", "test/fixtures/**", ".omega/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  sonarjs.configs.recommended,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname }
    },
    rules: {
      // Mirrors SonarQube's default cognitive-complexity threshold.
      "sonarjs/cognitive-complexity": ["error", 15],
      "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true, allowBoolean: true }]
    }
  },
  {
    files: ["test/**/*.ts"],
    rules: {
      // Tests spawn `node` from process.execPath with a fixed argv; plan targets use a local plain-HTTP test URL.
      "sonarjs/no-os-command-from-path": "off",
      "sonarjs/no-clear-text-protocols": "off",
      // node:test's test() returns a promise the runner tracks itself.
      "@typescript-eslint/no-floating-promises": "off"
    }
  },
  { files: ["eslint.config.js"], ...tseslint.configs.disableTypeChecked }
);
