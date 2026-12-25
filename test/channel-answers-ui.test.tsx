// Who answers in a channel on PostgreSQL when no one is mentioned, as the
// browser shows and chooses it: the channel's settings, the field, the line
// over it and the answer. The real store, up to the RPC boundary.
import { parseHTML } from "linkedom";
import { act } from "react";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";

import type { Dialog } from "../src/renderer/src/store";
import type { CoreEvent, Method } from "../src/shared/rpc";
import type { Conversation, Message, Person } from "../src/shared/types";

const { window, document } = parseHTML(
  '<html><body><div id="root"></div></body></html>'
);
Object.assign(document, { oninput: null });
Object.assign(window, {
  innerHeight: 800,
  innerWidth: 1200,
  tucano: { onNavigate: vi.fn<() => void>(), viewing: vi.fn<() => void>() },
});
class StillObserver {
  observe = vi.fn<() => void>();
  unobserve = vi.fn<() => void>();
  disconnect = vi.fn<() => void>();
}
Object.assign(globalThis, {
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  IntersectionObserver: StillObserver,
  Node: window.Node,
  ResizeObserver: StillObserver,
  cancelAnimationFrame: clearTimeout,
  document,
  localStorage: {
    getItem: () => null,
    removeItem: vi.fn<() => void>(),
    setItem: vi.fn<() => void>(),
  },
  matchMedia: () => ({
    addEventListener: vi.fn<() => void>(),
    matches: false,
    removeEventListener: vi.fn<() => void>(),
  }),
  requestAnimationFrame: (frame: FrameRequestCallback) =>
    setTimeout(() => {
      frame(0);
    }, 0),
  window,
});

let emit: (event: CoreEvent) => void = () => {};
const rpc = vi.fn<(method: string, params: unknown) => Promise<unknown>>();
vi.mock(import("../src/renderer/src/rpc"), async (original) => ({
  ...(await original()),
  // oxlint-disable-next-line no-unsafe-type-assertion -- the store gets what the test answers
  call: (async (method: string, params: unknown) =>
    await rpc(method, params)) as never,
  connect: async (apply: (event: CoreEvent) => void) => {
    emit = apply;
    await Promise.resolve();
  },
  disconnect: () => {},
}));

const { createRoot } = await import("react-dom/client");
const store = await import("../src/renderer/src/store");
const { Dialogs } = await import("../src/renderer/src/components/Dialogs");
const { Composer, ConversationView } =
  await import("../src/renderer/src/components/Conversation");
const { setServed } = await import("../src/renderer/src/served");
const { setAgentAccess } = await import("../src/renderer/src/postgres-agents");

const ana: Person = { about: "", id: "ana", name: "Ana", role: "owner" };
const bia: Person = { about: "", id: "bia", name: "Bia", role: "member" };
const agent = (id: string, name: string, more = {}) => ({
  archived: false,
  color: "sky",
  effort: "low",
  grants: {},
  handle: id,
  id,
  instructions: "",
  limit: 0,
  memory: "none",
  modelId: "",
  name,
  role: "",
  used: 0,
  ...more,
});
const channel: Conversation = {
  createdBy: "ana",
  id: "ch",
  kind: "channel",
  members: ["lia", "leo"],
  name: "vendas",
};
const METHODS: Method[] = ["snapshot", "renameChannel", "sendMessage"];
const LEAD = "Um agente líder";
const MENTION = "Só quem for marcado";
const AUTO = "Escolha automática";

let root: ReturnType<typeof createRoot> | undefined;
const page = (): HTMLElement => {
  const at = document.querySelector<HTMLElement>("#root");
  if (at === null) {
    throw new Error("No page");
  }
  return at;
};
const conversation = (more: Partial<Conversation> = {}): void => {
  emit({ conversation: { ...channel, ...more }, type: "conversation" });
};
const team = (on: boolean): void => {
  emit({ people: on ? [ana, bia] : [ana], type: "people" });
};

beforeAll(async () => {
  rpc.mockResolvedValueOnce({
    agents: [
      agent("lia", "Lia"),
      agent("leo", "Léo"),
      agent("rui", "Rui"),
      agent("old", "Velho", { archived: true }),
      agent("new", "Novo", { testing: true }),
    ],
    approvals: [],
    artifacts: [],
    browsers: [],
    computers: [],
    connectors: [],
    conversations: [channel],
    memories: [],
    messages: [],
    people: [ana, bia],
    postgres: { methods: METHODS },
    routines: [],
    settings: { language: "pt", theme: "system" },
    skills: [],
    you: "ana",
  });
  await store.start();
});
beforeEach(() => {
  setServed({ postgres: { methods: [...METHODS, "setChannelAnswers"] } });
  store.openDialog(null);
  team(true);
  conversation();
  rpc.mockReset();
  root = createRoot(page());
});
afterEach(async () => {
  await act(async () => {
    root?.unmount();
    await Promise.resolve();
  });
  setServed({});
});

const show = async (dialog: Dialog): Promise<string> => {
  store.openDialog(dialog);
  await act(async () => {
    root?.render(<Dialogs />);
    await Promise.resolve();
  });
  return page().innerHTML;
};
const settings = async (): Promise<string> =>
  await show({ id: "ch", kind: "settings" });
const button = (text: string): HTMLButtonElement => {
  const found = [...document.querySelectorAll("button")].find((b) =>
    b.textContent.includes(text)
  );
  if (found === undefined) {
    throw new Error(`No button ${text}`);
  }
  return found;
};
const click = async (text: string): Promise<void> => {
  await act(async () => {
    button(text).dispatchEvent(new window.Event("click", { bubbles: true }));
    await Promise.resolve();
  });
};
const chosen = (text: string): string | null =>
  button(text).getAttribute("aria-checked");
const leadField = () =>
  document.querySelector<HTMLSelectElement>(
    'select[aria-label="Líder do canal"]'
  );
const writes = () =>
  rpc.mock.calls.filter(([method]) => method === "setChannelAnswers");

test("offers the channel's own agents to lead it, and saves the one chosen", async () => {
  const html = await settings();
  expect(html).toContain("Quem responde quando ninguém é marcado");
  expect([chosen(MENTION), chosen(LEAD)]).toStrictEqual(["true", "false"]);
  expect(leadField()).toBeNull();
  await click(LEAD);
  expect(
    [...(leadField()?.querySelectorAll("option") ?? [])].map(
      (o) => o.textContent
    )
  ).toStrictEqual(["Lia", "Léo"]);
  expect(page().innerHTML).toContain("mesmo quando ninguém responde");
  await click("Salvar");
  expect(writes()).toStrictEqual([
    ["setChannelAnswers", { agentId: "lia", answers: "lead", id: "ch" }],
  ]);
});

test("goes back to mentions, and sends nothing when nothing changed", async () => {
  conversation({ answers: "lead", lead: "leo" });
  await settings();
  expect(chosen(LEAD)).toBe("true");
  await click(LEAD);
  await click("Salvar");
  expect(writes()).toStrictEqual([]);
  await settings();
  await click(MENTION);
  await click("Salvar");
  expect(writes()).toStrictEqual([
    ["setChannelAnswers", { answers: "mention", id: "ch" }],
  ]);
});

test("leaves the choice to the AI, and comes back to a lead", async () => {
  // Whose AI does it, which may be another account than the agents'.
  const whose = "a IA padrão da instalação";
  await expect(settings()).resolves.not.toContain(whose);
  await click(LEAD);
  expect(page().innerHTML).not.toContain(whose);
  await click(AUTO);
  expect(leadField()).toBeNull();
  expect(page().innerHTML).toContain("mesmo quando ninguém responde");
  expect(page().innerHTML).toContain(whose);
  await click("Salvar");
  expect(writes()).toStrictEqual([
    ["setChannelAnswers", { answers: "auto", id: "ch" }],
  ]);
  rpc.mockClear();
  conversation({ answers: "auto" });
  await settings();
  expect([chosen(AUTO), chosen(LEAD)]).toStrictEqual(["true", "false"]);
  await click("Salvar");
  expect(writes()).toStrictEqual([]);
  await settings();
  await click(LEAD);
  await click("Salvar");
  expect(writes()).toStrictEqual([
    ["setChannelAnswers", { agentId: "lia", answers: "lead", id: "ch" }],
  ]);
});

test("tells what a channel does before anyone chooses, and keeps that when it is chosen", async () => {
  team(false);
  conversation({ members: ["lia"] });
  await expect(settings()).resolves.toContain("Ninguém escolheu ainda");
  expect(chosen(LEAD)).toBe("true");
  // Looking is not choosing.
  await click("Salvar");
  expect(writes()).toStrictEqual([]);
  await settings();
  await click(LEAD);
  expect(page().innerHTML).not.toContain("Ninguém escolheu ainda");
  await click("Salvar");
  expect(writes()).toStrictEqual([
    ["setChannelAnswers", { agentId: "lia", answers: "lead", id: "ch" }],
  ]);
  // With two agents there, none answers by itself.
  rpc.mockClear();
  conversation();
  await settings();
  expect(chosen(MENTION)).toBe("true");
  await click(MENTION);
  await click("Salvar");
  expect(writes()).toStrictEqual([
    ["setChannelAnswers", { answers: "mention", id: "ch" }],
  ]);
  conversation({ answers: "mention" });
  await expect(settings()).resolves.not.toContain("Ninguém escolheu ainda");
});

test("asks for an agent in the channel first, not one archived or in test", async () => {
  conversation({ members: ["old", "new"] });
  await expect(settings()).resolves.toContain("coloque antes um agente");
  expect([LEAD, AUTO].map((b) => button(b).disabled)).toStrictEqual([
    true,
    true,
  ]);
});

test("names a lead that can't be picked now, or says it is one this person doesn't see", async () => {
  conversation({ answers: "lead", lead: "old", members: ["old", "lia"] });
  await expect(settings()).resolves.toContain("Velho (arquivado)");
  conversation({ answers: "lead", members: ["lia"] });
  await expect(settings()).resolves.toContain(
    "Um agente a que você não tem acesso"
  );
  await click("Salvar");
  expect(writes()).toStrictEqual([]);
});

test("is offered only to whoever edits the channel, where the server has it", async () => {
  conversation({ createdBy: "bia", people: [{ id: "ana", since: 0 }] });
  await expect(settings()).resolves.not.toContain("Quem responde quando");
  conversation({ createdBy: "ana", people: undefined });
  setServed({ postgres: { methods: METHODS } });
  await expect(settings()).resolves.not.toContain("Quem responde quando");
});

test("keeps the window open with the reason when the choice is refused", async () => {
  await settings();
  await click(LEAD);
  rpc.mockRejectedValue(new Error("Escolha um dos agentes deste canal"));
  await click("Salvar");
  expect(document.querySelector(".field__error")?.textContent).toBe(
    "Escolha um dos agentes deste canal"
  );
});

const chat = async (): Promise<string> => {
  await act(async () => {
    root?.render(<ConversationView id="ch" />);
    await Promise.resolve();
  });
  return page().innerHTML;
};
const answer = async (
  id: string,
  more: Partial<Message> = {}
): Promise<void> => {
  await act(async () => {
    emit({
      message: {
        at: 1,
        author: { id: "lia", kind: "agent" },
        conversationId: "ch",
        id,
        text: "Abre às nove.",
        ...more,
      },
      type: "message",
    });
    await Promise.resolve();
  });
};

test("says on the answer why that agent spoke, and only when nobody called it", async () => {
  await answer("called");
  await expect(chat()).resolves.not.toContain("como líder do canal");
  // Right after it, by the same agent: under its own name all the same.
  await answer("led", { at: 2, picked: "lead" });
  const why = [...document.querySelectorAll(".channel-answers__why")];
  expect(why.map((w) => w.textContent)).toStrictEqual([
    "respondeu como líder do canal",
  ]);
  expect(why[0]?.getAttribute("title")).toContain("Lia é o agente escolhido");
});

test("says that the AI chose it, and the reason it gave", async () => {
  await answer("chosen", { at: 3, picked: "auto" });
  await answer("again", { at: 3, picked: "auto", pickedWhy: "abre a loja" });
  await answer("because", {
    at: 4,
    author: { id: "leo", kind: "agent" },
    picked: "auto",
    pickedWhy: "cuida da <b>loja</b>",
  });
  await chat();
  const why = [...document.querySelectorAll(".channel-answers__why")].slice(-3);
  expect(why.map((w) => w.textContent)).toStrictEqual([
    "respondeu por escolha automática",
    "escolhido pela IA: abre a loja",
    "escolhido pela IA: cuida da <b>loja</b>",
  ]);
  expect(why[2]?.getAttribute("title")).toContain("e Léo podia ajudar");
});

test("drops what kept the lead from answering once the channel chooses another way", async () => {
  setServed({
    postgres: { methods: [...METHODS, "setChannelAnswers", "agentReplies"] },
  });
  setAgentAccess({ manage: false, service: "available" });
  const out = {
    agentId: "leo",
    conversationId: "ch",
    createdAt: 1,
    id: "out",
    leadOut: true,
    picked: "lead",
    reason: "spending-limit",
    requestId: "m1",
    status: "failed",
  };
  let left: unknown[] = [out];
  rpc.mockImplementation(
    async (method) =>
      await Promise.resolve(method === "agentReplies" ? left : undefined)
  );
  conversation({ answers: "lead", lead: "leo" });
  await chat();
  const why = "Quem responde a essas mensagens se escolhe";
  expect(page().innerHTML).toContain(why);
  left = [];
  await act(async () => {
    conversation({ answers: "mention" });
    await Promise.resolve();
  });
  expect(page().innerHTML).not.toContain(why);
  setAgentAccess(undefined);
});

test("asks again whether a choice may be tried again when the channel's agents change", async () => {
  setServed({
    postgres: { methods: [...METHODS, "agentReplies", "retryAgentReply"] },
  });
  setAgentAccess({ manage: false, service: "available" });
  const failed = {
    agentId: "leo",
    conversationId: "ch",
    createdAt: 1,
    id: "r1",
    picked: "choosing",
    reason: "empty",
    requestId: "m1",
    status: "failed",
  };
  let left: unknown[] = [failed];
  rpc.mockImplementation(
    async (method) =>
      await Promise.resolve(method === "agentReplies" ? left : undefined)
  );
  conversation({ answers: "auto" });
  await chat();
  expect(page().innerHTML).toContain("Tentar de novo");
  left = [{ ...failed, attemptUnavailable: true }];
  await act(async () => {
    conversation({ answers: "auto", members: [] });
    await Promise.resolve();
  });
  expect(page().innerHTML).not.toContain("Tentar de novo");
  expect(page().innerHTML).toContain("Marque um agente com @.");
  setAgentAccess(undefined);
});

test("says over the field who answers a message without an @", async () => {
  conversation({ answers: "lead", lead: "leo" });
  await expect(chat()).resolves.toContain(
    "Sem @, Léo responde se puder ajudar"
  );
  // One set aside answers nobody meanwhile.
  await act(async () => {
    conversation({ answers: "lead", lead: "old", members: ["old", "lia"] });
    await Promise.resolve();
  });
  expect(page().innerHTML).not.toContain("responde se puder ajudar");
  // Among several, nobody knows yet which.
  await act(async () => {
    conversation({ answers: "auto" });
    await Promise.resolve();
  });
  expect(page().innerHTML).toContain(
    "Sem @, um agente do canal responde se puder ajudar"
  );
  await act(async () => {
    conversation({ answers: "auto", members: ["old", "leo"] });
    await Promise.resolve();
  });
  expect(page().innerHTML).toContain("Sem @, Léo responde se puder ajudar");
});

const thread = async (threadId = "asked"): Promise<string> => {
  await act(async () => {
    root?.render(
      <Composer
        conversationId="ch"
        members={store.getState().agents.slice(0, 2)}
        placeholder=""
        threadId={threadId}
      />
    );
    await Promise.resolve();
  });
  return page().innerHTML;
};

test("says in a thread that the lead goes on there, once it answered in it", async () => {
  const stays = "Fica nesta thread";
  conversation({ answers: "lead", lead: "lia" });
  await expect(thread()).resolves.toContain(stays);
  // Another agent's answer leaves it out.
  const inThread = { threadId: "asked" };
  await answer("other", { ...inThread, author: { id: "leo", kind: "agent" } });
  await expect(thread()).resolves.toContain(stays);
  await answer("its", { ...inThread, at: 3 });
  await expect(thread()).resolves.toContain(
    "Sem @, Lia responde se puder ajudar"
  );
  // Where the AI chooses, any agent that answered there goes on.
  conversation({ answers: "auto" });
  await expect(thread()).resolves.toContain("um agente do canal responde");
  // Back to mentions, only an @ calls someone.
  conversation({ answers: "mention" });
  await expect(thread()).resolves.toContain(stays);
  // Under an agent's own message, it is already there.
  conversation({ answers: "lead", lead: "lia" });
  await answer("news", { at: 4 });
  await expect(thread("news")).resolves.toContain("Sem @, Lia responde");
});

test("does not say in the settings that an agent needs an @, where a lead can be chosen", async () => {
  const needs = "um agente só age quando alguém marca ele com @";
  const methods: Method[] = [...METHODS, "setThreads"];
  setServed({ postgres: { methods: [...methods, "setChannelAnswers"] } });
  const html = await settings();
  expect(html).toContain("um agente responde numa thread da mensagem");
  expect(html).not.toContain(needs);
  setServed({ postgres: { methods } });
  await act(async () => {
    root?.unmount();
    await Promise.resolve();
  });
  root = createRoot(page());
  await expect(settings()).resolves.toContain(needs);
});
