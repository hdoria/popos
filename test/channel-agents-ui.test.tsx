// The channel's window and Leve's sheet of a group (useAgentChoice), up to the call: each sends only the agents the
// person turned, over whoever is in the channel by then.
import { parseHTML } from "linkedom";
import { act } from "react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { toAgent } from "../src/shared/agents";
import { L, setLang } from "../src/shared/lang";
import type { CoreEvent } from "../src/shared/rpc";
import type { Agent, Conversation, Person } from "../src/shared/types";

const { document, window } = parseHTML(
  '<html><body><div id="root"></div></body></html>'
);
const nothing = (): void => undefined;
Object.assign(globalThis, {
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: window.Node,
  ResizeObserver: class {
    disconnect = nothing;
    observe = nothing;
    unobserve = nothing;
  },
  cancelAnimationFrame: clearTimeout,
  document,
  localStorage: { getItem: () => null, removeItem: nothing, setItem: nothing },
  matchMedia: () => ({
    addEventListener: nothing,
    matches: false,
    removeEventListener: nothing,
  }),
  requestAnimationFrame: (run: () => void) => setTimeout(run, 0),
  window,
});
Object.assign(document, { oninput: null });
Object.assign(window, {
  innerHeight: 800,
  innerWidth: 1200,
  tucano: { onNavigate: nothing, viewing: nothing },
});

let emit: (event: CoreEvent) => void = nothing;
const rpc = vi.fn<(method: string, params: unknown) => Promise<unknown>>();
vi.mock(import("../src/renderer/src/rpc"), async (original) => {
  const real = await original();
  return {
    ...real,
    // oxlint-disable-next-line no-unsafe-type-assertion -- answers as the test says
    call: (async (method: string, params: unknown) =>
      await rpc(method, params)) as typeof real.call,
    connect: async (apply) => {
      emit = apply;
      await Promise.resolve();
    },
    disconnect: nothing,
  };
});

const { createRoot } = await import("react-dom/client");
const store = await import("../src/renderer/src/store");
const { Dialogs } = await import("../src/renderer/src/components/Dialogs");
const { GroupTalk } =
  await import("../src/renderer/src/components/leve/team/Group");

const agentOf = (id: string): Agent =>
  toAgent(
    {
      createdAt: 1,
      handle: id,
      id,
      instructions: "",
      name: `Agent ${id}`,
      updatedAt: 1,
      wiki: "none",
    },
    true
  );
const agents = ["lia", "nina", "rafa"].map(agentOf);
const people: Person[] = [
  { about: "", id: "ana", name: "Ana", role: "owner" },
  { about: "", id: "bruno", name: "Bruno", role: "admin" },
];
const channel = (members: string[]): Conversation => ({
  createdAt: 1,
  createdBy: "ana",
  id: "sales",
  kind: "channel",
  members,
  name: "sales",
  unread: 0,
});

const at = document.querySelector<HTMLElement>("#root");
if (at === null) {
  throw new Error("no root");
}
let root = createRoot(at);
const settle = async (work: () => void): Promise<void> => {
  await act(async () => {
    work();
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  });
};
// In the window or sheet that is open, over the page.
const button = (label: string): HTMLButtonElement => {
  const within = document.querySelector('[role="dialog"]') ?? document;
  const found = [...within.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => (b.textContent ?? "").includes(label)
  );
  if (found === undefined) {
    throw new Error(`no button ${label}`);
  }
  return found;
};
const click = async (label: string): Promise<void> => {
  await settle(() => {
    button(label).dispatchEvent(new window.Event("click", { bubbles: true }));
  });
};
// What someone else's change makes this page hear.
const now = async (...members: string[]): Promise<void> => {
  await settle(() => {
    emit({ conversation: channel(members), type: "conversation" });
  });
};
const sent = (): unknown[] =>
  rpc.mock.calls.flatMap(([method, params]) =>
    method === "setChannelMembers" ? [params] : []
  );

// Each of the two places, and how it is opened, read and saved.
const inWindow = {
  button: () => button(L("ui.dialogs.save")),
  name: "the channel's window",
  offWhenIdle: true,
  on: (id: string) => button(`Agent ${id}`).classList.contains("is-on"),
  open: async () => {
    await settle(() => {
      store.openDialog({ id: "sales", kind: "members" });
      root.render(<Dialogs />);
    });
  },
  save: async () => {
    await click(L("ui.dialogs.save"));
  },
};
const inGroup = {
  button: () => button(L("ui.leve.team.group.done")),
  name: "Leve's sheet of the group",
  // It says Done, and closes the sheet.
  offWhenIdle: false,
  on: (id: string) =>
    button(`Agent ${id}`).getAttribute("aria-pressed") === "true",
  open: async () => {
    await settle(() => {
      root.render(<GroupTalk id="sales" />);
    });
    await click(L("ui.leve.team.group.addSomeone"));
  },
  save: async () => {
    await settle(() => {
      document
        .querySelector("form")
        ?.dispatchEvent(new window.Event("submit", { bubbles: true }));
    });
  },
};

describe.each([inWindow, inGroup])("the agents picked in $name", (place) => {
  beforeAll(async () => {
    rpc.mockResolvedValueOnce({
      agents,
      approvals: [],
      artifacts: [],
      browsers: [],
      computers: [],
      connectors: [],
      conversations: [channel(["lia"])],
      memories: [],
      messages: [],
      people,
      routines: [],
      settings: { language: "en", theme: "system" },
      skills: [],
      you: "ana",
    });
    await store.start();
  });

  beforeEach(async () => {
    setLang("en");
    rpc.mockReset();
    rpc.mockResolvedValue(undefined);
    root = createRoot(at);
    await now("lia");
    await place.open();
  });

  afterEach(async () => {
    await settle(() => {
      store.openDialog(null);
      root.unmount();
    });
  });

  it("sends only who comes in, and leaves who someone else put there", async () => {
    await click("Agent nina");
    await now("lia", "rafa");
    // It shows who came in meanwhile, beside what this person picked.
    expect(["lia", "nina", "rafa"].map(place.on)).toStrictEqual([
      true,
      true,
      true,
    ]);
    await place.save();
    expect(sent()).toStrictEqual([{ add: ["nina"], id: "sales" }]);
  });

  it("sends who comes in and who goes out together", async () => {
    await click("Agent nina");
    await click("Agent lia");
    await now("lia", "rafa");
    expect(["lia", "nina", "rafa"].map(place.on)).toStrictEqual([
      false,
      true,
      true,
    ]);
    await place.save();
    expect(sent()).toStrictEqual([
      { add: ["nina"], id: "sales", remove: ["lia"] },
    ]);
  });

  it("has the last word over the same agent", async () => {
    await now("lia", "rafa");
    await click("Agent rafa");
    await now("lia");
    await now("lia", "rafa");
    expect(place.on("rafa")).toBeFalsy();
    await place.save();
    expect(sent()).toStrictEqual([{ id: "sales", remove: ["rafa"] }]);
  });

  it("sends nothing of an agent turned back", async () => {
    await click("Agent nina");
    expect(place.button().disabled).toBeFalsy();
    await click("Agent nina");
    expect(place.button().disabled).toBe(place.offWhenIdle);
    await place.save();
    expect(sent()).toStrictEqual([]);
  });
});
