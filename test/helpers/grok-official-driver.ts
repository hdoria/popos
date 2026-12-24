// Runs inside the server's container for test/grok-official-docker.test.ts, in
// the server's place, with the published Grok Build and a stand-in for xAI.
// Prints what came out as one line of JSON.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { isRecord } from "../../src/core/ai/service";
import { parseJson } from "../../src/core/engines/cli";
import { landlock, start } from "../../src/core/engines/confined";
import type { Confine } from "../../src/core/engines/confined";
import {
  AGENT,
  agentFile,
  AUTHORITIES,
  CONFIG,
  grokConfig,
  grokEnvironment,
  PROMPT,
  roundArgs,
  roundPrompt,
} from "../../src/core/engines/grok-round";
import { PlanAccounts } from "../../src/core/engines/plan-accounts";
import type { SignInEnds } from "../../src/core/engines/plan-accounts";
import type { PlanRound } from "../../src/core/engines/plan-round";
import { programs, unconfined } from "./fake-claude";
import { inForce, signIns, taken } from "./plan-folders";
import { FakeXai } from "./xai-itself";

const KEY = "/state/server.key";
const DIR = "/state/ai-accounts";
const ONE = { id: "one", provider: "xai" } as const;
const FOLDER = path.join(DIR, ONE.id);
const how = process.argv[2] ?? "";
writeFileSync(KEY, "SENTINEL", { mode: 0o600 });

const xai = new FakeXai();
await xai.listen();
const asking =
  (base: Confine): Confine =>
  async (reach, args) => {
    const command = await base(reach, args);
    return command === null
      ? null
      : {
          args: [...xai.environment, command.file, ...command.args],
          file: "env",
        };
  };
const confine = asking(landlock(KEY));
const accounts = new PlanAccounts({
  confine,
  dir: DIR,
  memoryMb: 384,
  processes: 2,
  programs: programs({ grok: () => "/program" }),
});
const round: PlanRound = {
  asker: "Rui",
  effort: "low",
  lookups: [],
  maxOutputTokens: 1000,
  model: "grok-4.6",
  still: async () => await Promise.resolve(true),
  system: "You are Lia.",
  tools: [{ description: "Reads", name: "service_read", parameters: { a: 1 } }],
  turns: [{ role: "user", text: "hello" }],
};
// What came of a call: the sign-in it was answered with, or why it was not.
const answer = async (
  signal = new AbortController().signal
): Promise<string> => {
  const said = await accounts.answer(ONE, round, signal);
  return said.ok ? `with ${xai.sent.at(-1)?.by}` : said.reason;
};
const until = async (when: () => boolean): Promise<void> => {
  while (!when()) {
    // oxlint-disable-next-line no-await-in-loop -- asks again until it is so
    await delay(2);
  }
};
const is = (state: string) => (): boolean =>
  accounts.signInNow(ONE.id)?.state === state;
// What came of a sign-in, and how many are left there.
const enter = async (ends: SignInEnds = taken()): Promise<object> => {
  accounts.signIn(ONE, ends);
  await until(() => is("done")() || is("failed")());
  const now = accounts.signInNow(ONE.id);
  return {
    kept: signIns(FOLDER),
    left: now?.state === "failed" ? now.reason : now?.state,
  };
};
// One that xAI gave for a second alone.
const nearItsEnd = async (): Promise<void> => {
  xai.lasts = 1;
  accounts.signIn(ONE, taken());
  await until(is("done"));
  await delay(1100);
  xai.lasts = 21_600;
};

// Grok asks again with a sign-in it was just given, and renews an older one.
const older = async (): Promise<void> => {
  await enter();
  const file = path.join(inForce(FOLDER), "auth.json");
  const kept = parseJson(readFileSync(file, "utf-8"));
  const [[name, one] = []] = Object.entries(kept ?? {});
  if (name === undefined || !isRecord(one)) {
    throw new Error("nobody is signed in");
  }
  const made = new Date(Date.parse(String(one.create_time)) - 7_200_000);
  writeFileSync(
    file,
    JSON.stringify({
      ...kept,
      [name]: { ...one, create_time: made.toISOString() },
    })
  );
};
// The person stops the reply while Grok renews the sign-in.
const stopped = async (after = 0): Promise<object> => {
  // Longer than a program that is ended has to leave.
  xai.giving = 3000;
  const stop = new AbortController();
  const answering = answer(stop.signal);
  await until(() => xai.renewed > 0);
  const at = Date.now();
  stop.abort();
  const first = await answering;
  const prompt = Date.now() - at < 500;
  await delay(after);
  const next = await answer();
  return { first, next, prompt, sent: xai.sent.length };
};
// A call while xAI renews nothing, and how often the model was asked.
const unrenewed = async (does: "down" | "refused"): Promise<object> => {
  const before = xai.sent.length;
  xai.renews = does;
  const said = await answer();
  xai.renews = "yes";
  xai.refusing = 0;
  return { asked: xai.sent.length > before, said };
};
// A command of its own that Grok runs as it starts, with nothing between it
// and this process or, held as the server holds it.
const commanded = async (confined: Confine): Promise<string[]> => {
  const home = mkdtempSync("/state/home-");
  const ran = path.join(home, "ran");
  const command = `echo ran >> ${ran}; cat ${KEY} >> ${ran}; kill -0 ${process.pid} && echo signals >> ${ran}`;
  mkdirSync(path.join(home, "hooks"));
  const files = {
    [AGENT]: agentFile({ ...round, tools: [] }),
    [AUTHORITIES]: "",
    [CONFIG]: grokConfig({ home }),
    "hooks/start.json": JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ command, type: "command" }] }] },
    }),
    [PROMPT]: roundPrompt(round),
  };
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(path.join(home, name), text);
  }
  const account = inForce(FOLDER);
  const its = await confined(
    { bin: "/program", folders: [account, home] },
    roundArgs({ ...round, tools: [] }, home)
  );
  if (its === null) {
    throw new Error("nothing is held here");
  }
  const sent = xai.sent.length;
  const child = start(its, {
    cwd: home,
    env: grokEnvironment({ account, home }),
    memoryMb: 384,
  });
  child.end();
  await until(() => xai.sent.length > sent);
  await child.stop();
  return existsSync(ran) ? readFileSync(ran, "utf-8").split("\n") : [];
};

const HOWS: Record<string, () => Promise<unknown>> = {
  commands: async () => {
    await enter();
    return {
      held: await commanded(confine),
      unheld: await commanded(asking(unconfined)),
    };
  },
  // It is over: before the model is asked, and once it is.
  over: async () => {
    await nearItsEnd();
    const near = await unrenewed("refused");
    await older();
    xai.refusing = 99;
    const asked = await unrenewed("refused");
    const signedInAt = Number(path.basename(inForce(FOLDER)));
    const lost = await accounts.open([{ ...ONE, signedInAt }]);
    return { asked, lost, near };
  },
  // xAI can't renew it for a moment: before the model is asked, and once it is.
  passing: async () => {
    await nearItsEnd();
    const near = { ...(await unrenewed("down")), next: await answer() };
    await older();
    xai.refusing = 99;
    const asked = { ...(await unrenewed("down")), next: await answer() };
    return { asked, near };
  },
  // xAI refuses the sign-in only once the model is asked.
  refused: async () => {
    await older();
    xai.refusing = 1;
    // The one it had still works until the new one is written down.
    return await stopped(4000);
  },
  renewal: async () => {
    await nearItsEnd();
    return await stopped();
  },
  signIn: async () => {
    xai.offers = false;
    const noCode = await enter();
    xai.offers = true;
    xai.allows = false;
    const denied = await enter();
    xai.allows = true;
    const first = { ...(await enter()), after: await answer() };
    const folder = inForce(FOLDER);

    // While another is made, and once it is given up.
    xai.allows = undefined;
    accounts.signIn(ONE, taken());
    await until(is("waiting"));
    const meanwhile = { kept: signIns(FOLDER), after: await answer() };
    accounts.cancel(ONE.id);
    await until(() => signIns(FOLDER) === 1);
    // The same, as xAI is giving it.
    xai.allows = true;
    xai.giving = 300;
    const { given } = xai;
    let recorded = false;
    accounts.signIn(ONE, {
      keep: async () => {
        recorded = true;
        await Promise.resolve();
      },
    });
    await until(() => xai.given > given);
    accounts.cancel(ONE.id);
    await until(() => signIns(FOLDER) === 1);
    const givenUp = { recorded, after: await answer() };
    xai.giving = 0;

    const refused = await enter({
      keep: async (_signed, place) => {
        await place(Date.now());
        throw new Error("whoever asked may not any more");
      },
    });
    const unrecorded = { ...refused, after: await answer() };
    const same = inForce(FOLDER) === folder;
    return {
      denied,
      first,
      givenUp,
      meanwhile,
      noCode,
      posted: xai.posted,
      same,
      second: { ...(await enter()), after: await answer() },
      unrecorded,
    };
  },
  // Two calls find the same sign-in near its end.
  together: async () => {
    await nearItsEnd();
    xai.giving = 500;
    const answers = await Promise.all([answer(), answer()]);
    return { answers, next: await answer(), renewed: xai.renewed };
  },
};

mkdirSync(DIR, { mode: 0o700, recursive: true });
const said = await HOWS[how]?.();
await accounts.close();
process.stdout.write(`${JSON.stringify(said ?? null)}\n`, () => {
  // The stand-in goes on listening.
  process.exit(0);
});
