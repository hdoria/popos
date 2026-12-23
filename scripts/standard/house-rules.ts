// The conventions in CONTRIBUTING.md that a linter can check, as an oxlint plugin. oxlint.config.ts decides
// which files each rule covers.
import type { RuleTester } from "oxlint/plugins-dev";

// oxlint exports its rule types only through RuleTester.
type Create = NonNullable<Parameters<RuleTester["run"]>[1]["create"]>;
type Context = Parameters<Create>[0];
type Visitor = ReturnType<Create>;
type CallExpression = Parameters<NonNullable<Visitor["CallExpression"]>>[0];
type ImportDeclaration = Parameters<
  NonNullable<Visitor["ImportDeclaration"]>
>[0];
type Node = CallExpression["parent"];
type Argument = CallExpression["arguments"][number];

const importedName = (
  spec: ImportDeclaration["specifiers"][number]
): string | undefined =>
  spec.type === "ImportSpecifier" && spec.imported.type === "Identifier"
    ? spec.imported.name
    : undefined;

// A class field runs when an instance is made, after the language is known. A static one runs at load.
const runsLater = (node: Node): boolean =>
  node.type === "ArrowFunctionExpression" ||
  node.type === "FunctionDeclaration" ||
  node.type === "FunctionExpression" ||
  (node.type === "PropertyDefinition" && !node.static);

const atModuleLoad = (call: CallExpression): boolean => {
  let at = call.parent;
  while (at.type !== "Program") {
    if (runsLater(at)) {
      return false;
    }
    at = at.parent;
  }
  return true;
};

// src/shared/lang.ts, from anywhere: "../shared/lang", or "./lang" inside src/shared.
const LANG_MODULE = /^\.{1,2}\/(?:.*\/)?lang(?:\.ts)?$/u;

const noModuleLevelText = {
  create(context: Context) {
    const names = new Set<string>();
    return {
      CallExpression(node: CallExpression) {
        if (
          node.callee.type !== "Identifier" ||
          !names.has(node.callee.name) ||
          !atModuleLoad(node)
        ) {
          return;
        }
        context.report({
          message:
            "L() runs here when the module loads, before the language is known: call it where the text is used.",
          node,
        });
      },
      ImportDeclaration(node: ImportDeclaration) {
        if (!LANG_MODULE.test(node.source.value)) {
          return;
        }
        for (const spec of node.specifiers) {
          if (importedName(spec) === "L") {
            names.add(spec.local.name);
          }
        }
      },
    };
  },
  meta: { type: "problem" as const },
};

const CHILD_PROCESS = new Set(["child_process", "node:child_process"]);
const SPAWNERS = new Set(["execFile", "execFileSync", "spawn", "spawnSync"]);
const THROUGH_SHELL = new Set(["exec", "execSync"]);
const SHELL =
  /^(?:\/(?:usr\/)?bin\/)?(?:ba|da|z)?sh$|^cmd(?:\.exe)?$|\.(?:bat|cmd)$/iu;

// The program names an argument can hold: `process.env.ComSpec || "cmd.exe"` holds "cmd.exe".
const programNames = (node: Argument | undefined): string[] => {
  if (node === undefined) {
    return [];
  }
  if (node.type === "Literal") {
    return typeof node.value === "string" ? [node.value] : [];
  }
  if (node.type === "TemplateLiteral") {
    const cooked = node.quasis[0]?.value.cooked;
    return node.expressions.length === 0 && typeof cooked === "string"
      ? [cooked]
      : [];
  }
  if (node.type === "LogicalExpression") {
    return [...programNames(node.left), ...programNames(node.right)];
  }
  if (node.type === "ConditionalExpression") {
    return [...programNames(node.consequent), ...programNames(node.alternate)];
  }
  return [];
};

const asksForShell = (options: Argument): boolean =>
  options.type === "ObjectExpression" &&
  options.properties.some(
    (p) =>
      p.type === "Property" &&
      p.key.type === "Identifier" &&
      p.key.name === "shell" &&
      p.value.type === "Literal" &&
      p.value.value !== false
  );

const MESSAGE =
  "Start commands through spawnable() or shellCommand() from src/core/platform.ts, which know each system's shell.";

const noDirectShell = {
  create(context: Context) {
    const functions = new Map<string, string>();
    const modules = new Set<string>();
    const called = (callee: CallExpression["callee"]): string | undefined => {
      if (callee.type === "Identifier") {
        return functions.get(callee.name);
      }
      if (
        callee.type === "MemberExpression" &&
        callee.object.type === "Identifier" &&
        modules.has(callee.object.name) &&
        callee.property.type === "Identifier"
      ) {
        return callee.property.name;
      }
      return undefined;
    };
    return {
      CallExpression(node: CallExpression) {
        const name = called(node.callee);
        if (name === undefined) {
          return;
        }
        const [program, ...rest] = node.arguments;
        const shell =
          THROUGH_SHELL.has(name) ||
          (SPAWNERS.has(name) &&
            (programNames(program).some((p) => SHELL.test(p)) ||
              rest.some(asksForShell)));
        if (shell) {
          context.report({ message: MESSAGE, node });
        }
      },
      ImportDeclaration(node: ImportDeclaration) {
        if (!CHILD_PROCESS.has(node.source.value)) {
          return;
        }
        for (const spec of node.specifiers) {
          const name = importedName(spec);
          if (name !== undefined) {
            functions.set(spec.local.name, name);
          } else if (spec.type !== "ImportSpecifier") {
            modules.add(spec.local.name);
          }
        }
      },
    };
  },
  meta: { type: "problem" as const },
};

export default {
  meta: { name: "house" },
  rules: {
    "no-direct-shell": noDirectShell,
    "no-module-level-text": noModuleLevelText,
  },
};
