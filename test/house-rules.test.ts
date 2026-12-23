import { RuleTester } from "oxlint/plugins-dev";
import { expect, test } from "vitest";

import plugin from "../scripts/standard/house-rules";

// Each run is one test: a case that fails throws, naming the case.
RuleTester.describe = (_text, fn) => {
  fn();
};
RuleTester.it = (_text, fn) => {
  fn();
};

const tester = new RuleTester({
  languageOptions: { sourceType: "module" },
});

const LANG = 'import { L } from "../shared/lang";\n';

test("L() is called where the text is used, never when the module loads", () => {
  expect(() => {
    tester.run("no-module-level-text", plugin.rules["no-module-level-text"], {
      invalid: [
        { code: `${LANG}const SAVE = L("ui.save");`, errors: 1 },
        {
          code: `${LANG}export const TABS = [{ label: L("ui.a") }];`,
          errors: 1,
        },
        {
          code: 'import { L as text } from "../shared/lang";\nconst SAVE = text("ui.save");',
          errors: 1,
        },
        {
          code: 'import { L } from "./lang";\nexport const HINT = { placeholder: L("ui.a") };',
          errors: 1,
        },
        {
          code: `${LANG}class Page { static { L("ui.page"); } }`,
          errors: 1,
        },
        {
          code: `${LANG}class Page { static title = L("ui.page"); }`,
          errors: 1,
        },
      ],
      valid: [
        `${LANG}export function save() { return L("ui.save"); }`,
        `${LANG}export const label = () => L("ui.save");`,
        `${LANG}class Page { title = L("ui.page"); }`,
        `${LANG}export function save(text = L("ui.save")) { return text; }`,
        'import { L } from "./language-names";\nconst NAME = L("pt");',
        'const L = (s) => s;\nconst SAVE = L("not the catalog");',
      ],
    });
  }).not.toThrow();
});

const CP = 'import { execFile, spawn, spawnSync } from "node:child_process";\n';

test("commands start through platform.ts, never a shell named by hand", () => {
  expect(() => {
    tester.run("no-direct-shell", plugin.rules["no-direct-shell"], {
      invalid: [
        { code: `${CP}spawn("/bin/bash", ["-c", "ls"]);`, errors: 1 },
        { code: `${CP}spawnSync("sh", ["-c", "ls"]);`, errors: 1 },
        { code: `${CP}execFile("npm.cmd", ["install"]);`, errors: 1 },
        {
          code: `${CP}spawn(process.env.ComSpec || "cmd.exe", ["/c", "dir"]);`,
          errors: 1,
        },
        { code: `${CP}spawn("git", ["status"], { shell: true });`, errors: 1 },
        {
          code: 'import { execSync } from "node:child_process";\nexecSync("ls");',
          errors: 1,
        },
        {
          code: 'import * as cp from "child_process";\ncp.spawn(`/usr/bin/zsh`, []);',
          errors: 1,
        },
      ],
      valid: [
        `${CP}spawn("git", ["status"]);`,
        `${CP}spawn(file, args, { shell: false });`,
        `${CP}execFile("docker", ["exec", "box", "bash", "-c", "ls"]);`,
        `${CP}execFile("powershell.exe", ["-NoProfile"]);`,
        'const spawn = (bin) => bin;\nspawn("/bin/bash");',
      ],
    });
  }).not.toThrow();
});
