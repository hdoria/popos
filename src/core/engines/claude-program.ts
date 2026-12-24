// Claude Code as a subscription's program (docs/adr/0012): `claude -p` for a
// call, `claude auth` for the account.
import {
  accountEnvironment,
  accountOf,
  ClaudeOutput,
  offlineEnvironment,
  roundArgs,
  roundEnvironment,
  roundInput,
  signInPage,
  systemFile,
} from "./claude-round";
import type { ClaudeAccount } from "./claude-round";
import type { Started } from "./confined";
import { answerOf, UNSURE } from "./plan-program";
import type { NotSignedIn, PlanProgram, Run, SignedIn } from "./plan-program";
import type { PlanAnswer } from "./plan-round";
import { ToolLists } from "./tool-list";

const CREDENTIAL = ".credentials.json";
const HELD_MS = 500;
const CODE_MS = 60_000;
const ASKED_MS = 10_000;
// How it leaves when it doesn't take a code. Ended by a signal it leaves
// otherwise, and may have signed in already.
const REFUSED = 1;

// How the account stands, by what its folder has. It asks nobody, so it tells
// nothing new, and nothing sent in return can count.
async function standing(run: Run): Promise<ClaudeAccount | undefined> {
  const child = await run.launch(["auth", "status"], offlineEnvironment(run));
  const slow = setTimeout(() => {
    void child.stop();
  }, ASKED_MS);
  const lines: string[] = [];
  for await (const line of child.lines) {
    lines.push(line);
  }
  clearTimeout(slow);
  return accountOf(lines.join("\n"));
}

// It says the same of a sign-in that is over and of one it only could not renew
// just now. The one that is over is gone from the folder.
async function looked(
  run: Run,
  child: Started,
  answer: PlanAnswer
): Promise<PlanAnswer> {
  if (answer.ok || answer.reason !== "signed-out") {
    return answer;
  }
  await child.stop();
  return (await standing(run)) === "nobody"
    ? answer
    : { ...answer, reason: "unavailable" };
}

// To which plan it signed in, as it says it did. One it doesn't name is an
// account as any other.
async function named(run: Run): Promise<SignedIn | NotSignedIn> {
  try {
    const account = await standing(run);
    return account === "nobody" ? UNSURE : (account ?? {});
  } catch {
    // It can't be asked.
    return {};
  }
}

export function claudeProgram(bin: () => Promise<string>): PlanProgram {
  const lists = new ToolLists();
  return {
    // One could renew the sign-in while another starts from what the folder had.
    alone: true,
    answer: async (round, run) => {
      const list = await lists.open(round.tools);
      let held: NodeJS.Timeout | undefined;
      try {
        // It may renew its sign-in as soon as it starts, and ended then would
        // lose it: it starts only once the conversation may go to it.
        const child = await run.launch(
          roundArgs(round, await systemFile(round, run.home)),
          roundEnvironment(round, { ...run, tools: list.url }),
          round.still
        );
        child.end(roundInput(round));
        const output = new ClaudeOutput(round.tools);
        const lines = child.lines[Symbol.asyncIterator]();
        const answer = await answerOf(run, child, {
          answering: () => output.answering,
          next: async () => {
            const line: IteratorResult<string, unknown> = await lines.next();
            if (line.done === true) {
              return output.ended();
            }
            const ended = output.line(line.value);
            if (output.held !== undefined) {
              held ??= setTimeout(() => {
                void child.stop();
              }, HELD_MS);
            }
            return ended;
          },
          said: () => output.said,
          wrote: round.wrote,
        });
        return await looked(run, child, answer);
      } finally {
        clearTimeout(held);
        list.close();
      }
    },
    bin,
    close: async () => {
      await lists.close();
    },
    credential: CREDENTIAL,
    // Settings, hooks and addresses a workspace had left there would count the
    // next time, whatever it says then.
    keeps: [CREDENTIAL],
    signIn: async (run, o) => {
      const child = await run.launch(
        ["auth", "login", "--claudeai"],
        accountEnvironment(run)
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
      if (given && left === 0) {
        return await named(run);
      }
      return given && left !== REFUSED ? UNSURE : undefined;
    },
    signOut: async (run) => {
      const child = await run.launch(
        ["auth", "logout"],
        accountEnvironment(run)
      );
      await child.exited;
    },
  };
}
