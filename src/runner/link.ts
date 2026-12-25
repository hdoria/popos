// The runner's link (docs/agent-computers.md): the only part of it that talks
// to a PopOS server, and the only one that never runs an agent's code.
//   node link.ts check    says whether each box is closed, and exits with 1 if one isn't
//   node link.ts serve    connects the boxes to the server at POPOS_SERVER_URL, with POPOS_RUNNER_KEY
//                         and keeps what runs in them from POPOS_REFUSED_ADDRESSES too
import { boxesAt } from "./boxes.ts";
import { checked } from "./closed.ts";
import { rangesOf } from "./kept.ts";
import { serve } from "./serve.ts";
import { serverUrl } from "./wire.ts";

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
  // One in use was checked when it was opened.
  return (
    boxes.length > 0 &&
    found.every(({ standing }) => (standing ?? "closed") === "closed")
  );
}

async function work(): Promise<boolean> {
  const { POPOS_RUNNER_KEY: key = "", POPOS_SERVER_URL: address = "" } =
    process.env;
  const url = serverUrl(address);
  if (url === undefined || key === "") {
    say(
      "Set POPOS_SERVER_URL to the server's https address and POPOS_RUNNER_KEY to the key PopOS gave you"
    );
    return false;
  }
  const refused = rangesOf(process.env.POPOS_REFUSED_ADDRESSES ?? "");
  if (refused === undefined) {
    say(
      "POPOS_REFUSED_ADDRESSES takes addresses and ranges, such as 203.0.113.7, 2001:db8::/32"
    );
    return false;
  }
  const boxes = boxesAt("/boxes");
  if (boxes.length === 0) {
    say("There are no boxes");
    return false;
  }
  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      stop.abort();
    });
  }
  await serve({ boxes, key, refused, say, signal: stop.signal, url });
  return true;
}

const COMMANDS: Record<string, () => Promise<boolean>> = {
  check,
  serve: work,
};
const run = COMMANDS[process.argv[2] ?? ""];
if (run === undefined) {
  say("Usage: node link.ts check | serve");
  process.exitCode = 2;
} else {
  process.exitCode = (await run()) ? 0 : 1;
}
