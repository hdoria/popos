// The composer's choice to have the agents a message calls search the web for its answer, on PostgreSQL
// (src/renderer/src/search-choice.ts): offered only for one that may, off until ticked, for one send, and never beside
// files that go to the agent. The server decides what is searched; this checks what the page offers and sends.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { State } from "../src/renderer/src/store";
import { WEB_LIMITS } from "../src/shared/agent-web-tools";
import { toAgent } from "../src/shared/agents";
import { L, setLang } from "../src/shared/lang";
import type { Agent, Conversation, Message } from "../src/shared/types";
import { SEARCH_SERVICE } from "../src/shared/web-search";

const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
class Watch {
  readonly observe = vi.fn<() => void>();
  readonly unobserve = vi.fn<() => void>();
  readonly disconnect = vi.fn<() => void>();
}
Object.assign(globalThis, {
  document,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  matchMedia: () => ({ matches: false }),
  Node: window.Node,
  ResizeObserver: Watch,
  window,
});
Object.assign(window, { tucano: {} });

const agentOf = (
  id: string,
  name: string,
  more: { web?: true; webSearch?: true } = {}
): Agent =>
  toAgent(
    {
      createdAt: 1,
      handle: name.toLowerCase(),
      id,
      instructions: "",
      name,
      updatedAt: 1,
      wiki: "none",
      ...more,
    },
    false
  );
const SEARCHES = { web: true, webSearch: true } as const;
const lia = agentOf("a1", "Lia", SEARCHES);
const leo = agentOf("a2", "Leo", { web: true });
const conversation = (
  id: string,
  kind: Conversation["kind"],
  members: string[]
): Conversation => ({ createdAt: 1, id, kind, members, name: id, unread: 0 });

let agents: Agent[] = [];
let answers: (() => Promise<boolean>) | undefined;
const sent: unknown[][] = [];
vi.mock(import("../src/renderer/src/store"), async (original) => {
  const real = await original();
  const state = (): State => ({
    ...real.getState(),
    agents,
    conversations: [
      conversation("dm1", "dm", ["a1"]),
      conversation("dm2", "dm", ["a2"]),
      conversation("ch1", "channel", []),
    ],
    people: [{ about: "", id: "ana", name: "Ana", role: "member" }],
    ready: true,
    you: "ana",
  });
  return {
    ...real,
    getState: state,
    sendMessage: async (...args: unknown[]) => {
      sent.push(args);
      return (await answers?.()) ?? true;
    },
    useStore: (select) => select(state()),
  };
});
const { createRoot } = await import("react-dom/client");
const { MessageDraft } =
  await import("../src/renderer/src/components/Attachments");
const { draftFor } = await import("../src/renderer/src/composer-drafts");
const { Composer, MessageRow } =
  await import("../src/renderer/src/components/Conversation");
const { setAgentAccess } = await import("../src/renderer/src/postgres-agents");
const { setServed } = await import("../src/renderer/src/served");

const PDF = { data: "JVBERi0=", mime: "", name: "nota.pdf", url: "" };
let root: Root;

const box = (name: string): HTMLInputElement | null =>
  document.querySelector(`.composer__bar input[name="${name}"]`);
const search = (): HTMLInputElement | null => box("searchWeb");
// The box as the person finds it. Told apart from one that isn't there.
const choice = (): "locked" | "none" | "off" | "on" => {
  const found = search();
  if (found === null) {
    return "none";
  }
  if (found.disabled) {
    return "locked";
  }
  return found.checked ? "on" : "off";
};
const about = (): HTMLElement | null =>
  document.querySelector('[data-hint="web-search"]');
const hintFor = (names: string): string =>
  L("ui.postgresAgents.searchWebHint", {
    count: 1,
    max: WEB_LIMITS.searches,
    names,
    service: SEARCH_SERVICE,
  });
const render = async (id: string, members: Agent[]): Promise<void> => {
  await act(async () => {
    root.render(
      <Composer conversationId={id} members={members} placeholder="Message" />
    );
    await Promise.resolve();
  });
};
const tick = async (name: string, on = true): Promise<void> => {
  await act(async () => {
    const input = box(name);
    if (input !== null) {
      input.checked = on;
      input.dispatchEvent(new window.Event("click", { bubbles: true }));
    }
    await Promise.resolve();
  });
};
const write = async (
  id: string,
  text: string,
  items: (typeof PDF)[] = []
): Promise<void> => {
  await act(async () => {
    draftFor(id).setText(text);
    draftFor(id).setItems(items);
    await Promise.resolve();
  });
};
const press = async (): Promise<void> => {
  await act(async () => {
    document
      .querySelector(".composer__send")
      ?.dispatchEvent(new window.Event("click", { bubbles: true }));
    await Promise.resolve();
  });
};
const submit = async (id = "dm1"): Promise<void> => {
  await press();
  await act(async () => {
    await expect.poll(() => draftFor(id).read().sending).toBe(false);
  });
};
// sendMessage(conversationId, text, images, threadId, files, mode, steerTo, clientId, shareFiles, personal, searchWeb)
const asks = (): unknown[] => sent.map((args) => args[10]);

describe("having the agent search the web for one answer", () => {
  beforeEach(() => {
    agents = [lia, leo];
    answers = undefined;
    sent.length = 0;
    setServed({ postgres: { methods: ["snapshot", "sendMessage"] } });
    setAgentAccess({ manage: false, service: "available" });
    const at = document.querySelector("#root");
    if (at === null) {
      throw new Error("no page");
    }
    root = createRoot(at);
  });
  afterEach(async () => {
    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
    for (const id of ["dm1", "dm2", "ch1"]) {
      draftFor(id).setItems([]);
      draftFor(id).setText("");
      draftFor(id).forgetAttempt();
    }
    setAgentAccess(undefined);
    setServed({});
  });

  it("is offered only when an agent the message calls may, and starts off", async () => {
    await render("dm1", [lia]);
    expect(choice()).toBe("off");
    expect(search()?.closest("label")?.textContent).toBe(
      L("ui.postgresAgents.searchWeb")
    );

    await render("dm2", [leo]);
    expect(choice()).toBe("none");

    await render("ch1", []);
    await write("ch1", "what do plans cost?");
    expect(choice()).toBe("none");
    await write("ch1", "@leo what do plans cost?");
    expect(choice()).toBe("none");
    await write("ch1", "@leo @lia what do plans cost?");
    expect(choice()).toBe("off");
    // It names only the one that would.
    expect(about()?.textContent).toBe(hintFor("Lia"));
  });

  it("isn't offered when agents don't answer here", async () => {
    setAgentAccess({ manage: false, service: "unavailable" });
    await render("dm1", [lia]);
    expect(choice()).toBe("none");
  });

  it("says where the words go and that the notes stay out, once ticked", async () => {
    await render("dm1", [lia]);
    expect(about()).toMatchObject({ hidden: true });
    expect(search()?.getAttribute("aria-describedby")).toBe(about()?.id);
    await tick("searchWeb");
    expect(about()).toMatchObject({ hidden: false });
    expect(about()?.textContent).toBe(hintFor("Lia"));
    setLang("en");
    expect(hintFor("Lia")).toContain("without its notes");
    expect(hintFor("Lia")).toContain(SEARCH_SERVICE);
    setLang("pt");
  });

  it("goes only when ticked, for that message, and is off again after it", async () => {
    await render("dm1", [lia]);
    await write("dm1", "hello");
    await submit();
    await tick("searchWeb");
    // Ticked before the words are finished, it stays.
    await write("dm1", "what do team plans cost?");
    expect(choice()).toBe("on");
    await submit();
    expect(choice()).toBe("off");
    await write("dm1", "and yearly?");
    await submit();
    expect(asks()).toStrictEqual([false, true, false]);
  });

  it("stays when the message didn't go, and asks for the same one again", async () => {
    answers = async () => await Promise.resolve(false);
    await render("dm1", [lia]);
    await write("dm1", "what do team plans cost?");
    await tick("searchWeb");
    await submit();
    expect(choice()).toBe("on");
    await submit();
    // Without the search it is another request.
    await tick("searchWeb", false);
    await submit();
    expect(asks()).toStrictEqual([true, true, false]);
    const [first, second, third] = sent.map((args) => args[7]);
    expect(second).toBe(first);
    expect(third).not.toBe(first);
  });

  it("keeps for the next message what was ticked while one was going", async () => {
    let arrives: ((ok: boolean) => void) | undefined;
    answers = async () =>
      // oxlint-disable-next-line promise/avoid-new -- the send arrives when the test says so
      await new Promise((resolve) => {
        arrives = resolve;
      });
    await render("dm1", [lia]);
    await write("dm1", "hello");
    await press();
    await tick("searchWeb");
    await act(async () => {
      arrives?.(true);
      await expect.poll(() => draftFor("dm1").read().sending).toBe(false);
    });
    expect(asks()).toStrictEqual([false]);
    expect(choice()).toBe("on");
  });

  it("never goes beside files for the agent, says why, and doesn't come back by itself", async () => {
    await render("dm1", [lia]);
    await write("dm1", "what does it say?", [PDF]);
    await tick("searchWeb");
    expect(choice()).toBe("on");
    await tick("shareFiles");
    expect(search()).toMatchObject({ checked: false });
    expect(choice()).toBe("locked");
    expect(about()).toMatchObject({ hidden: false });
    expect(about()?.textContent).toBe(L("ui.postgresAgents.searchWebFiles"));
    await submit();
    expect(sent[0]?.[8]).toBeTruthy();
    expect(asks()).toStrictEqual([false]);

    await write("dm1", "and this?", [PDF]);
    await tick("searchWeb");
    await tick("shareFiles");
    await tick("shareFiles", false);
    expect(choice()).toBe("off");
    // A file that stays in the conversation is no reason not to.
    await tick("searchWeb");
    await submit();
    expect(asks()).toStrictEqual([false, true]);
  });

  it("is taken back when the message calls someone else, or the agent may no longer", async () => {
    agents = [lia, agentOf("a2", "Leo", SEARCHES)];
    await render("ch1", []);
    await write("ch1", "@lia what do plans cost?");
    await tick("searchWeb");
    await write("ch1", "@leo what do plans cost?");
    expect(choice()).toBe("off");
    await write("ch1", "@lia what do plans cost?");
    expect(choice()).toBe("off");

    await render("dm1", [lia]);
    await tick("searchWeb");
    await render("dm1", [agentOf("a1", "Lia", { web: true })]);
    expect(choice()).toBe("none");
    await render("dm1", [lia]);
    expect(choice()).toBe("off");
  });

  it("has what was searched for under the answer, over the pages it read", async () => {
    const answer = {
      at: 1,
      author: { id: "a1", kind: "agent" },
      conversationId: "dm1",
      id: "m1",
      text: "Ten a month.",
      webPages: ["https://example.com/plans"],
      webSearches: ["team plans"],
    } as const satisfies Message;
    await act(async () => {
      root.render(<MessageRow grouped={false} message={answer} />);
      await Promise.resolve();
    });
    const under = [...document.querySelectorAll(".web-pages")];
    expect(under.map((e) => e.textContent)).toStrictEqual([
      expect.stringContaining("team plans"),
      expect.stringContaining("example.com/plans"),
    ]);
  });

  it("is part of the request: the same one tried again keeps its id only with the same choice", async () => {
    const draft = new MessageDraft();
    draft.setText("what do plans cost?");
    const ids: string[] = [];
    const fails = async (
      _text: string,
      _uploads: unknown,
      id: string
    ): Promise<boolean> => {
      await Promise.resolve();
      ids.push(id);
      return false;
    };
    await draft.send(fails, false, false, true);
    expect(draft.kept()).toMatchObject({ searchWeb: true });
    const again = new MessageDraft();
    again.restore(draft.kept());
    await again.send(fails, false, false, true);
    await again.send(fails);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
    expect(again.kept().searchWeb).toBeUndefined();
  });
});
