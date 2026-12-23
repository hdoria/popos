// Claude Code as a subscription's program (docs/adr/0012): `claude -p` for a
// call, `claude auth` for the account.
import {
  claudeEnvironment,
  ClaudeOutput,
  refusedBy,
  roundArgs,
  roundEnvironment,
  roundInput,
  signedIn,
  signInPage,
} from "./claude-round";
import { UNSURE } from "./plan-program";
import type { NotSignedIn, PlanProgram, Run, SignedIn } from "./plan-program";
import { UNASKED } from "./plan-round";
import type { PlanFailure } from "./plan-round";
import { ToolLists } from "./tool-list";

const HELD_MS = 500;
const CODE_MS = 60_000;
const ASKED_MS = 20_000;
// How it leaves when it doesn't take a code. Ended by a signal it leaves
// otherwise, and may have signed in already.
const REFUSED = 1;

// What it says of the account. Asked anything, it may renew the sign-in first.
async function says(run: Run, args: readonly string[]): Promise<string> {
  const child = await run.launch(args, claudeEnvironment(run));
  const slow = setTimeout(() => {
    void child.stop();
  }, ASKED_MS);
  const lines: string[] = [];
  const read = async (): Promise<void> => {
    for await (const line of child.lines) {
      lines.push(line);
    }
  };
  await run.whole(child, read());
  clearTimeout(slow);
  return lines.join("\n");
}

// A workspace's settings win over the server's, and Claude Code asks for them
// each time it starts: a hook would run, or another address be sent the
// conversation, before it says a word. So it is asked first in a way that puts
// none of them to use (test/claude-official-docker.test.ts).
const refused = async (run: Run): Promise<PlanFailure | undefined> =>
  refusedBy(await says(run, ["doctor"]));

async function confirmed(
  run: Run,
  left: number | null
): Promise<SignedIn | NotSignedIn> {
  try {
    const signed =
      left === 0 ? signedIn(await says(run, ["auth", "status"])) : undefined;
    if (signed === undefined) {
      return UNSURE;
    }
    const why = await refused(run);
    if (why === "managed") {
      return { failed: why };
    }
    return why === undefined ? signed : UNSURE;
  } catch {
    // It can't be asked: as when it says nothing.
    return UNSURE;
  }
}

export function claudeProgram(bin: () => Promise<string>): PlanProgram {
  const lists = new ToolLists();
  return {
    answer: async (round, run) => {
      const why = await refused(run);
      if (why !== undefined) {
        return { ok: false, reason: why };
      }
      const list = await lists.open(round.tools);
      let held: NodeJS.Timeout | undefined;
      try {
        const child = await run.launch(
          roundArgs(round),
          roundEnvironment(round, { ...run, tools: list.url })
        );
        if (!(await round.still())) {
          return UNASKED;
        }
        child.end(roundInput(round));
        const output = new ClaudeOutput(round.tools);
        for await (const line of child.lines) {
          const answer = output.line(line);
          if (answer !== undefined) {
            return answer;
          }
          if (output.held !== undefined) {
            held ??= setTimeout(() => {
              void child.stop();
            }, HELD_MS);
          }
        }
        return output.ended();
      } finally {
        clearTimeout(held);
        list.close();
      }
    },
    bin,
    close: async () => {
      await lists.close();
    },
    credential: ".credentials.json",
    signIn: async (run, o) => {
      const child = await run.launch(
        ["auth", "login", "--claudeai"],
        claudeEnvironment(run)
      );
      let slow: NodeJS.Timeout | undefined;
      let given = false;
      const give = async (): Promise<void> => {
        child.end(`${await o.code}\n`);
        given = true;
        slow = setTimeout(() => {
          void child.stop();
        }, CODE_MS);
      };
      void give();
      let output = "";
      for await (const line of child.lines) {
        output = `${output}${line}\n`.slice(-8000);
        const url = signInPage(output);
        if (url !== undefined) {
          o.page({ url });
        }
      }
      const left = await child.exited;
      clearTimeout(slow);
      return given && left !== REFUSED ? await confirmed(run, left) : undefined;
    },
    signOut: async (run) => {
      const child = await run.launch(
        ["auth", "logout"],
        claudeEnvironment(run)
      );
      await child.exited;
    },
  };
}
