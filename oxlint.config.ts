// The house coding standard on this stack (Node server, React app, Vitest): the Ultracite presets with type-aware
// rules. What the code broke when the standard came in is frozen in oxlint-suppressions.json, which only shrinks:
// see "Coding standard" in CONTRIBUTING.md. Rules may get stricter here; loosening one needs a reason in the PR.
import { defineConfig } from "oxlint";
import core from "ultracite/oxlint/core";
import react from "ultracite/oxlint/react";
import vitest from "ultracite/oxlint/vitest";

export default defineConfig({
  extends: [core, react, vitest],
  ignorePatterns: [
    ...core.ignorePatterns,
    // The phone apps have their own packages and toolchains.
    "mobile/",
    "vendor/",
  ],
  options: { typeAware: true },
  overrides: [
    {
      // Commands run in a terminal: what they print is their output.
      files: ["ops/**", "scripts/**"],
      rules: { "no-console": "off" },
    },
    {
      // A component's file carries the component's name.
      files: ["**/*.tsx"],
      rules: {
        "unicorn/filename-case": [
          "error",
          { cases: { kebabCase: true, pascalCase: true } },
        ],
      },
    },
    {
      files: ["test/**"],
      // Without the plugin named here, oxlint ignores the vitest rules below.
      plugins: ["vitest"],
      rules: {
        "promise/avoid-new": "off",
        "require-await": "off",
        "typescript/no-non-null-assertion": "off",
        "vitest/max-expects": "off",
        "vitest/require-top-level-describe": "off",
      },
    },
  ],
  rules: {
    // The house writes function declarations.
    "func-style": "off",
    // Tests select by role, so an explicit role stays.
    "jsx-a11y/prefer-tag-over-role": "off",
    // The server writes through its own log.
    "no-console": "error",
  },
});
