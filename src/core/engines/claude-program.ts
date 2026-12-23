// Claude Code as a subscription's program (docs/adr/0012): `claude -p` for a
// call, `claude auth` for the account.
import {
  claudeEnvironment,
  ClaudeOutput,
  roundArgs,
  roundEnvironment,
  roundInput,
  signedIn,
  signInPage,
} from "./claude-round";
import { UNSURE } from "./plan-program";
import type { NotSignedIn, PlanProgram, Run, SignedIn } from "./plan-program";
import { UNASKED } from "./plan-round";
import { ToolLists } from "./tool-list";

const HELD_MS = 500;
const CODE_MS = 60_000;
const STATUS_MS = 20_000;
// How it leaves when it doesn't take a code. Ended by a signal it leaves
// otherwise, and may have signed in already.
const REFUSED = 1;

async function status(run: Run): Promise<SignedIn | undefined> {
  const child = await run.launch(["auth", "status"], claudeEnvironment(run));
  const slow = setTimeout(() => {
    void child.stop();
  }, STATUS_MS);
  const lines: string[] = [];
  for await (const line of child.lines) {
    lines.push(line);
  }
  clearTimeout(slow);
  return signedIn(lines.join("\n"));
}

async function confirmed(
  run: Run,
  left: number | null
): Promise<SignedIn | NotSignedIn> {
  try {
    const signed = left === 0 ? await status(run) : undefined;
    return signed ?? UNSURE;
  } catch {
    // It can't be asked: as when it says nothing.
    return UNSURE;
  }
}

export function claudeProgram(bin: () => Promise<string>): PlanProgram {
  const lists = new ToolLists();
  return {
    answer: async (round, run) => {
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
