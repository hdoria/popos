// A conversation in the desktop app, over a core that answers from a list: for a browser to lay it out, scroll it, and
// leave it and come back while messages go away (test/conversation-return-ui.test.ts).
import { createRoot } from "react-dom/client";

import { ConversationView } from "../../src/renderer/src/components/Conversation";
import { LeveConversation } from "../../src/renderer/src/components/leve/Chat";
import {
  getState,
  navigate,
  start,
  useStore,
} from "../../src/renderer/src/store";
import { toAgent } from "../../src/shared/agents";
import type {
  CoreEvent,
  Params,
  Request,
  Result,
  Snapshot,
} from "../../src/shared/rpc";
import type { Conversation, Message, Routine } from "../../src/shared/types";

import "../../src/renderer/src/styles.css";
import "../../src/renderer/src/leve.css";

const PAGE = 100;
const MINUTE = 60_000;
const START = new Date(2027, 2, 10, 8).getTime();
const query = new URLSearchParams(location.search);
const leve = query.has("leve");
const conversations: Conversation[] = ["long", "other"].map((id) => ({
  id,
  kind: "channel",
  members: ["cedar"],
  name: id,
}));
const seeds: Routine = {
  agentId: "cedar",
  conversationId: "long",
  createdAt: 1,
  enabled: true,
  id: "seeds",
  name: "Seeds",
  prompt: "Say which seeds came in.",
  schedule: { days: [1, 2, 3, 4, 5], time: "09:00" },
};
const said = (conversationId: string, n: number): Message => ({
  at: START + n * MINUTE,
  author: { id: n % 2 ? "raven" : "fern", kind: "person" },
  conversationId,
  id: `${conversationId}-${n}`,
  text: Array.from(
    { length: 1 + (n % 4) },
    (_, part) => `Message ${n}, line ${part}`
  ).join("\n\n"),
});
// Three runs in a row with nothing new, which the conversation shows as one line.
const quiet = (n: number): Message => ({
  ...said("long", n),
  author: { id: seeds.id, kind: "routine" },
  noNews: true,
  routine: {
    late: false,
    name: seeds.name,
    scheduledAt: START + n * MINUTE,
  },
});
const lines = new Set(query.get("quiet")?.split(",").map(Number));
// The note that its only agent was called, which the conversation leaves out: it goes without saying.
const note = (n: number): Message => ({
  ...said("long", n),
  author: { kind: "system" },
  text: "Called **Cedar**",
});
const notes = new Set(query.get("note")?.split(",").map(Number));
// The answer to work handed over, as older versions brought it back: kept, and never drawn.
const undrawn = (n: number): Message => ({
  ...said("long", n),
  author: { id: "cedar", kind: "agent" },
  run: {
    delegation: {
      back: "result",
      conversationId: "other",
      id: "handed",
      rootId: "other-0",
      to: "cedar",
    },
    status: "done",
    steps: [],
  },
});
const answers = new Set(query.get("undrawn")?.split(",").map(Number));
const line = (n: number): Message => {
  if (lines.has(n)) {
    return quiet(n);
  }
  if (answers.has(n)) {
    return undrawn(n);
  }
  return notes.has(n) ? note(n) : said("long", n);
};
const all: Message[] = [
  ...Array.from({ length: Number(query.get("count") ?? 260) }, (_, n) =>
    line(n)
  ),
  ...Array.from({ length: 3 }, (_, n) => said("other", n)),
];

// What was deleted stays so when the page opens again.
const GONE = "gone";
const gone = new Set((sessionStorage.getItem(GONE) ?? "").split(","));
const here = (conversationId: string): Message[] =>
  all.filter((m) => m.conversationId === conversationId && !gone.has(m.id));
// Back to which message each page was asked for: `page` for the one before, whatever is in it.
const asks: string[] = [];
const isShown = (id: string): boolean => {
  const { view } = getState();
  return view?.kind === "conversation" && view.id === id;
};

// As the core reads them (Db.messagesBefore): a page, or all of them back to a message that is there.
const olderMessages = (p: Params<"olderMessages">): Result<"olderMessages"> => {
  asks.push(p.through ?? "page");
  const before = here(p.conversationId).filter((m) => m.at < p.before);
  const through = here(p.conversationId).find((m) => m.id === p.through);
  const messages = through
    ? before.filter((m) => m.at >= through.at)
    : before.slice(-PAGE);
  const oldest = messages[0]?.at ?? p.before;
  return {
    messages,
    since: before.some((m) => m.at < oldest) ? oldest : 0,
  };
};
const snapshot = (): Snapshot => {
  const latest = here("long").slice(-PAGE);
  return {
    agents: [
      toAgent(
        {
          createdAt: 1,
          handle: "cedar",
          id: "cedar",
          instructions: "",
          name: "Cedar",
          updatedAt: 1,
          wiki: "none",
        },
        false
      ),
    ],
    approvals: [],
    artifacts: [],
    browsers: [],
    computers: [],
    connectors: [],
    conversations,
    inbox: { approvals: [], questions: [] },
    isolatedComputers: false,
    memories: [],
    messages: [...latest, ...here("other")],
    packaged: false,
    people: [
      { about: "", id: "raven", name: "Raven", role: "owner" },
      { about: "", id: "fern", name: "Fern", role: "member" },
    ],
    platform: "linux",
    routines: lines.size ? [seeds] : [],
    settings: {
      ...getState().settings,
      language: "en",
      viewMode: leve ? "leve" : "completo",
    },
    since: { long: latest[0]?.at ?? 0 },
    skills: [],
    you: "raven",
  };
};

let refusing = false;
// What of the messages that came while the conversation was closed is unread, until it is opened.
let unread = 0;
const { port1, port2 } = new MessageChannel();
const tell = (event: CoreEvent): void => {
  port2.postMessage({ event });
};
const tellUnread = (): void => {
  for (const conversation of conversations.filter((c) => c.id === "long")) {
    tell({ conversation: { ...conversation, unread }, type: "conversation" });
  }
};
const answer = ({ method, params }: Request): unknown => {
  if (method === "snapshot") {
    return snapshot();
  }
  if (method === "olderMessages") {
    if (refusing) {
      asks.push("refused");
      throw new Error("The core does not answer");
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what this method is asked with (src/shared/rpc.ts)
    return olderMessages(params as Params<"olderMessages">);
  }
  if (method === "markRead" && isShown("long")) {
    unread = 0;
    tellUnread();
  }
  return undefined;
};
port2.addEventListener("message", ({ data }: MessageEvent<Request>) => {
  try {
    port2.postMessage({ id: data.id, result: answer(data) });
  } catch (error) {
    port2.postMessage({ error: String(error), id: data.id });
  }
});
port2.start();

const list = (): HTMLElement => {
  const element = document.querySelector<HTMLElement>(".messages");
  if (!element) {
    throw new Error("The conversation has no list");
  }
  return element;
};
const rows = (): HTMLElement[] => [
  ...list().querySelectorAll<HTMLElement>(":scope > [data-id]"),
];

const frame = async (): Promise<void> => {
  // oxlint-disable-next-line promise/avoid-new -- one frame of the page
  await new Promise((resolve) => {
    requestAnimationFrame(resolve);
  });
};

const talk = {
  // A message comes at the end, unread if the conversation is not the one on the screen.
  arrive: (n: number): void => {
    const message = said("long", n);
    all.push(message);
    tell({ message, type: "message" });
    unread += isShown("long") ? 0 : 1;
    tellUnread();
  },
  asks,
  open: (id: string): void => {
    navigate({ id, kind: "conversation" });
  },
  // Up a bit at a time, as a person goes, until 10 px of this message are above the top of the screen.
  readUpTo: async (id: string): Promise<void> => {
    let left = -400;
    for (let step = 0; step < 400 && left !== 0; step += 1) {
      const row = rows().find((r) => r.dataset.id === id);
      left = row
        ? Math.round(
            row.getBoundingClientRect().top -
              list().getBoundingClientRect().top +
              10
          )
        : -400;
      list().scrollTop += Math.max(-400, left);
      // oxlint-disable-next-line eslint/no-await-in-loop -- one step after the other
      await frame();
      // oxlint-disable-next-line eslint/no-await-in-loop -- one step after the other
      await frame();
    }
  },
  refuse: (on: boolean): void => {
    refusing = on;
  },
  remove: (ids: string[]): void => {
    for (const id of ids) {
      gone.add(id);
    }
    sessionStorage.setItem(GONE, [...gone].join(","));
    tell({
      artifacts: [],
      conversationId: "long",
      ids,
      type: "messages_removed",
    });
  },
  unread: (): number =>
    getState().conversations.find((c) => c.id === "long")?.unread ?? 0,
  // The first message on the screen, how far its top is from the top of the list, and how far down the list is. A
  // browser lays out in fractions of a pixel: one with less than 2 px left is not on the screen, and the distance is
  // told to the nearest 5.
  where: (): { end: number; offset: number; row: string | undefined } => {
    const { bottom, top } = list().getBoundingClientRect();
    const row = rows().find((r) => r.getBoundingClientRect().bottom > top + 2);
    return {
      end: Math.round(list().scrollHeight - list().scrollTop - (bottom - top)),
      offset:
        Math.round(((row?.getBoundingClientRect().top ?? 0) - top) / 5) * 5 + 0,
      row: row?.dataset.id,
    };
  },
};
export type Talk = typeof talk;
Object.assign(window, {
  talk,
  tucano: {
    connect: () => {
      window.postMessage("core:port", "*", [port1]);
    },
    onNavigate: () => null,
    viewing: () => null,
    workspaces: { list: async () => ({ list: [], selected: "garden" }) },
  },
});

const Screen = () => {
  const id = useStore((s) =>
    s.view?.kind === "conversation" ? s.view.id : undefined
  );
  if (id === undefined) {
    return null;
  }
  return (
    <div style={{ display: "flex", height: "100vh" }}>
      {leve ? (
        <LeveConversation key={id} id={id} />
      ) : (
        <ConversationView key={id} id={id} />
      )}
    </div>
  );
};

await start();
const host = document.querySelector("#root");
if (host) {
  createRoot(host).render(<Screen />);
}
