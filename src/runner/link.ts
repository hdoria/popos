// The runner's link (docs/agent-computers.md): the only part of it that talks
// to a PopOS server, and the only one that never runs an agent's code.
//   node link.ts check    says whether each box is closed, and exits with 1 if one isn't
import { boxesAt } from "./boxes.ts";
import { checked } from "./closed.ts";

const say = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

async function check(): Promise<boolean> {
  const boxes = boxesAt("/boxes");
  const found = await Promise.all(boxes.map(checked));
  for (const [i, { kind, name }] of boxes.entries()) {
    say(`${kind} ${name}: ${found[i]?.says}`);
  }
  if (boxes.length === 0) {
    say("There are no boxes");
  }
  return boxes.length > 0 && found.every(({ ok }) => ok);
}

const [command] = process.argv.slice(2);
if (command === "check") {
  process.exitCode = (await check()) ? 0 : 1;
} else {
  say("Usage: node link.ts check");
  process.exitCode = 2;
}
