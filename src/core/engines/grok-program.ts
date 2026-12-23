// Grok Build as a subscription's program (docs/adr/0012): `grok` with a prompt
// file for a call, `grok login` for the account.
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { rootCertificates } from "node:tls";

import type { Started } from "./confined";
import {
  AGENT,
  agentFile,
  AUTHORITIES,
  CONFIG,
  grokConfig,
  grokEnvironment,
  GrokOutput,
  grokPage,
  MACHINE,
  PROMPT,
  roundArgs,
  roundPrompt,
  SIGN_IN,
  SIGN_OUT,
} from "./grok-round";
import type { PlanProgram, Run } from "./plan-program";
import type { PlanAnswer, PlanRound } from "./plan-round";
import { ToolLists } from "./tool-list";

const PAGE_MS = 200;

async function launch(
  run: Run,
  args: readonly string[],
  files: Record<string, string>,
  still?: PlanRound["still"]
): Promise<Started> {
  const all = { [AUTHORITIES]: rootCertificates.join("\n"), ...files };
  await Promise.all(
    Object.entries(all).map(async ([name, text]) => {
      await writeFile(path.join(run.home, name), text, { mode: 0o600 });
    })
  );
  const child = await run.launch(args, grokEnvironment(run), still);
  child.end();
  return child;
}

async function ask(
  round: PlanRound,
  run: Run,
  tools: string | undefined
): Promise<PlanAnswer> {
  const { maxOutputTokens } = round;
  const child = await launch(
    run,
    roundArgs(round, run.home),
    {
      [AGENT]: agentFile(round),
      [CONFIG]: grokConfig({
        home: run.home,
        maxOutputTokens,
        ...(tools === undefined ? {} : { tools }),
      }),
      [PROMPT]: roundPrompt(round),
    },
    // It takes a file and asks its model as soon as it starts.
    round.still
  );
  const output = new GrokOutput(round.tools);
  for await (const line of child.lines) {
    const answer = output.line(line);
    if (answer !== undefined) {
      return answer;
    }
  }
  return output.ended();
}

export function grokProgram(
  bin: () => Promise<string>,
  machine: readonly string[] = MACHINE
): PlanProgram {
  const lists = new ToolLists();
  return {
    answer: async (round, run) => {
      if (machine.some((file) => existsSync(file))) {
        return { ok: false, reason: "missing" };
      }
      if (round.tools.length === 0) {
        return await ask(round, run, undefined);
      }
      const list = await lists.open(round.tools);
      try {
        return await ask(round, run, list.url);
      } finally {
        list.close();
      }
    },
    bin,
    close: async () => {
      await lists.close();
    },
    // It waits on its own for the person to be done at the page.
    signIn: async (run, o) => {
      const child = await launch(run, SIGN_IN, {
        [CONFIG]: grokConfig(run),
      });
      const look = setInterval(() => {
        const page = grokPage(child.said());
        if (page !== undefined) {
          clearInterval(look);
          o.page(page);
        }
      }, PAGE_MS);
      const left = await child.exited;
      clearInterval(look);
      return left === 0 ? {} : undefined;
    },
    // It forgets the sign-in here, and tells xAI nothing.
    signOut: async (run) => {
      const child = await launch(run, SIGN_OUT, { [CONFIG]: grokConfig(run) });
      await child.exited;
    },
  };
}
