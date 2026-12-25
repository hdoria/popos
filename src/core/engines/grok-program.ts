// Grok Build as a subscription's program (docs/adr/0012): `grok` with a prompt
// file for a call, `grok login` for the account.
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { rootCertificates } from "node:tls";

import { isRecord } from "../ai/service";
import { parseJson } from "./cli";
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
  ITS_NAMES,
  isSignedIn,
  LOOK,
  MACHINE,
  PROMPT,
  roundArgs,
  roundPrompt,
  SIGN_IN,
  SIGN_OUT,
} from "./grok-round";
import { Outlet } from "./outlet";
import { hasSignIn } from "./plan-folders";
import { answerOf, UNSURE } from "./plan-program";
import type { PlanProgram, Run, SignInPage } from "./plan-program";
import type { PlanAnswer, PlanFailure, PlanRound } from "./plan-round";
import { ToolLists } from "./tool-list";

const PAGE_MS = 200;
const CREDENTIAL = "auth.json";

type Launch = (
  run: Run,
  args: readonly string[],
  files: Record<string, string>,
  still?: PlanRound["still"]
) => Promise<Started>;

async function launchThrough(
  outlet: Outlet,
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
  const env = grokEnvironment({ ...run, out: await outlet.url() });
  const child = await run.launch(args, env, still);
  child.end();
  return child;
}

// Whether it says someone is signed in. Any use of it renews a sign-in near its
// end first, and ended half way it would lose it. This one asks no model.
async function looked(launch: Launch, run: Run): Promise<boolean> {
  const child = await launch(run, LOOK, { [CONFIG]: grokConfig(run) });
  const read = async (): Promise<string> => {
    let said = "";
    for await (const line of child.lines) {
      said += `${line}\n`;
    }
    await child.exited;
    return said;
  };
  return isSignedIn(await run.whole(child, read()));
}

// Whether it could still renew what the file keeps, which it only ever writes
// whole. One cut, or with nothing to renew it with, never answers again. In
// doubt the account keeps it.
async function isRenewable(file: string): Promise<boolean> {
  try {
    const kept = parseJson(await readFile(file, "utf-8"));
    return Object.values(kept ?? {}).some(
      (one) =>
        isRecord(one) &&
        typeof one.refresh_token === "string" &&
        one.refresh_token !== ""
    );
  } catch {
    return true;
  }
}

// Why its sign-in can't be used now, if it can't. With one it could not renew,
// Grok would ask its model with none at all, over and over.
async function unusable(
  launch: Launch,
  run: Run
): Promise<PlanFailure | undefined> {
  // It says how it was before it renewed it: the second look sees what came of
  // the first.
  if ((await looked(launch, run)) || (await looked(launch, run))) {
    return undefined;
  }
  const file = path.join(run.account, CREDENTIAL);
  return (await hasSignIn(file)) && (await isRenewable(file))
    ? "unavailable"
    : "signed-out";
}

async function ask(
  launch: Launch,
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
  const output = new GrokOutput(round);
  const lines = child.lines[Symbol.asyncIterator]();
  return await answerOf(run, child, {
    answering: () => output.answering,
    next: async () => {
      const line: IteratorResult<string, unknown> = await lines.next();
      return line.done === true ? output.ended() : output.line(line.value);
    },
    said: () => output.said,
    wrote: round.wrote,
  });
}

export function grokProgram(
  bin: () => Promise<string>,
  machine: readonly string[] = MACHINE
): PlanProgram {
  const lists = new ToolLists();
  const outlet = new Outlet(ITS_NAMES);
  const launch: Launch = async (...of) => await launchThrough(outlet, ...of);
  return {
    answer: async (round, run) => {
      const reason = await unusable(launch, run);
      if (reason !== undefined) {
        return { ok: false, reason };
      }
      if (round.tools.length === 0) {
        return await ask(launch, round, run, undefined);
      }
      const list = await lists.open(round.tools);
      try {
        return await ask(launch, round, run, list.url);
      } finally {
        list.close();
      }
    },
    // Where the machine says how every Grok on it runs, none is ours to run.
    bin: async () => {
      if (machine.some((file) => existsSync(file))) {
        throw new Error("this machine has settings of its own for Grok");
      }
      return await bin();
    },
    close: async () => {
      await outlet.close();
      await lists.close();
    },
    credential: CREDENTIAL,
    // It waits on its own for the person to be done at the page.
    signIn: async (run, o) => {
      const child = await launch(run, SIGN_IN, {
        [CONFIG]: grokConfig(run),
      });
      let page: SignInPage | undefined;
      const look = (): void => {
        page ??= grokPage(child.said());
        if (page !== undefined) {
          o.page(page);
        }
      };
      const looking = setInterval(look, PAGE_MS);
      const left = await child.exited;
      clearInterval(looking);
      look();
      // With none to show it leaves, or waits for a browser on this machine.
      if (page === undefined) {
        return { failed: "declined" };
      }
      const made = existsSync(path.join(run.account, CREDENTIAL));
      if (made !== (left === 0)) {
        return UNSURE;
      }
      return made ? {} : undefined;
    },
    // It forgets the sign-in here, and tells xAI nothing.
    signOut: async (run) => {
      const child = await launch(run, SIGN_OUT, { [CONFIG]: grokConfig(run) });
      await child.exited;
    },
  };
}
