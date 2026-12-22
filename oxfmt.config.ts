// The house format: the Ultracite preset with no option changed. Only ignorePatterns may grow, and
// oxfmt-legacy.json (files written before the standard) only shrinks: see "Coding standard" in CONTRIBUTING.md.
import { defineConfig } from "oxfmt";
import ultracite from "ultracite/oxfmt";

import legacy from "./oxfmt-legacy.json" with { type: "json" };

export default defineConfig({
  ...ultracite,
  ignorePatterns: [
    ...ultracite.ignorePatterns,
    // The phone apps have their own packages and toolchains.
    "mobile/",
    "vendor/",
    // Helm templates are not YAML until they are rendered.
    "charts/*/templates/",
    // Written by tools, in their own format.
    "package-lock.json",
    "oxlint-suppressions.json",
    ...legacy.map((file) => `/${file}`),
  ],
});
