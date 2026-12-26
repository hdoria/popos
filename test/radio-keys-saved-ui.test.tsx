// The groups where a pick is saved at once, or asks before it is: a permission, a role, whose an account is, a model,
// the look of the app. On each of them, the arrows go through every option and nothing is saved or asked; Space picks.
// In a form, which is saved by a button of its own, they pick, and what was filled in is there on the way back.
import { parseHTML } from "linkedom";
import { act, useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Answering } from "../src/renderer/src/components/ChannelAnswers";
import type { State } from "../src/renderer/src/store";
import { setLang } from "../src/shared/lang";
import type {
  Agent,
  Connector,
  Conversation,
  Person,
  Routine,
  Settings,
} from "../src/shared/types";
import { defaultSettings } from "../src/shared/whatsapp";
import type { WhatsAppNumber } from "../src/shared/whatsapp";
import { keyboardOf } from "./helpers/keyboard";

const dom = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
const { document, window } = dom;
class Watcher {
  disconnect = vi.fn<() => void>();
  observe = vi.fn<() => void>();
}
Object.assign(globalThis, {
  Element: window.Element,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  IntersectionObserver: Watcher,
  Node: window.Node,
  ResizeObserver: Watcher,
  cancelAnimationFrame: vi.fn<() => void>(),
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
  requestAnimationFrame: vi.fn<() => number>(),
  window,
});
Object.assign(document, { oninput: null });
Object.assign(window, { tucano: {} });
vi.mock(import("open-bot-avatar/dom"), () => ({
  mountAvatar: () => ({
    destroy: vi.fn<() => void>(),
    update: vi.fn<() => void>(),
  }),
}));
const { active, focus, press } = keyboardOf(dom);

// What a page asked of the server, or of the person, and what a part alone was told to change.
const asked = vi.fn<(what: string, how?: unknown) => void>();
const answers: Record<string, unknown> = {
  engineModels: { models: [] },
  harnessMcps: [],
  installedApps: [],
  myDevices: [],
  openApps: [],
  ownApp: { redirectUrl: "" },
  peopleAndRoles: {
    access: { id: "ana", permissions: [], role: "owner", roles: [] },
    members: [],
    people: [],
    roles: [],
  },
  removedPeople: [],
  vaultKeys: [],
  vaultLogins: [],
  voiceStatus: { ownModel: "recommended", ready: true },
};
vi.mock(import("../src/renderer/src/rpc"), async (original) => ({
  ...(await original()),
  call: vi.fn<(method: string, params?: unknown) => Promise<never>>(
    async (method, params) => {
      asked(method, params);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- each page reads its own answer
      return answers[method] as never;
    }
  ),
}));
let state: State;
vi.mock(import("../src/renderer/src/store"), async (original) => ({
  ...(await original()),
  ensureTuca: async () => await new Promise<never>(() => {}),
  useStore: <T,>(select: (s: State) => T): T => select(state),
}));
vi.mock(import("../src/renderer/src/components/Dialogs"), async (original) => ({
  ...(await original()),
  confirmDialog: async () => {
    asked("the person");
    return false;
  },
}));
// The introduction opens with a film.
vi.mock(import("../src/renderer/src/components/Splash"), () => ({
  Splash: ({ onDone }) => {
    useEffect(onDone, [onDone]);
    return null;
  },
}));
vi.mock(import("../src/renderer/src/push"), async (original) => ({
  ...(await original()),
  choosePush: async (level) => {
    asked("choosePush", level);
    return true;
  },
  offersPush: () => true,
  pushLevel: async () => "mine",
  pushPlace: () => "ready",
  refreshPush: vi.fn<() => Promise<void>>(),
}));

const { createRoot } = await import("react-dom/client");
const { AccessPill } =
  await import("../src/renderer/src/components/AccessPill");
const { AutonomyPick } =
  await import("../src/renderer/src/components/AutonomyPick");
const { ChannelAnswersField } =
  await import("../src/renderer/src/components/ChannelAnswers");
const { DesktopLayoutProvider } =
  await import("../src/renderer/src/components/DesktopBar");
const { Intro } = await import("../src/renderer/src/components/Intro");
const { ServicesPage } =
  await import("../src/renderer/src/components/leve/Accounts");
const { Colleague } =
  await import("../src/renderer/src/components/leve/Colleague");
const { LeveSettings } =
  await import("../src/renderer/src/components/leve/LeveSettings");
const { PeoplePage } =
  await import("../src/renderer/src/components/leve/team/People");
const { QuestionPage } =
  await import("../src/renderer/src/components/leve/team/Question");
const { AgentPage, BrowserClickCard, ConnectorDetails, SettingsPage } =
  await import("../src/renderer/src/components/Pages");
const { PeopleRolesPage } =
  await import("../src/renderer/src/components/PeopleRoles");
const { PushCard } = await import("../src/renderer/src/components/PushCard");
const { RoutinesPage } =
  await import("../src/renderer/src/components/Routines");
const { InboundCard } =
  await import("../src/renderer/src/components/WhatsAppParts");
const { getState } = await import("../src/renderer/src/store");

const ANA: Person = { about: "", id: "ana", name: "Ana", role: "owner" };
const BIA: Person = { about: "", id: "bia", name: "Bia", role: "member" };
const LIA: Agent = {
  archived: false,
  color: "sky",
  computer: false,
  effort: "low",
  grants: {},
  handle: "lia",
  id: "a1",
  instructions: "",
  limit: 0,
  memory: "auto",
  modelId: "sonnet",
  name: "Lia",
  role: "",
  used: 0,
};
const TASKS: Connector = {
  auth: "none",
  id: "t1",
  kind: "remote",
  name: "Tasks",
  status: "connected",
  tools: [],
  url: "https://tasks.example/mcp",
};
const SHOP: WhatsAppNumber = {
  access: [],
  chats: [],
  createdAt: 1,
  description: "",
  id: "n1",
  kind: "qr",
  name: "Shop",
  newToday: 0,
  phone: "5511999990000",
  sentToday: 0,
  settings: defaultSettings(),
  status: "connected",
};

interface Screen {
  group: string;
  // The option Space picks, and what comes of it.
  picks: [option: string, ...what: unknown[]];
  settings?: Partial<Settings>;
  show: () => ReactNode;
  state?: Partial<State>;
  // What is pressed for the group to be on the page.
  under?: () => HTMLElement | null | undefined;
}
const inSettings = (tab: string): Pick<Screen, "show" | "state"> => ({
  show: () => (
    <DesktopLayoutProvider
      value={{
        collapsed: false,
        concentrate: vi.fn<() => void>(),
        density: "normal",
        focus: false,
        hide: vi.fn<() => void>(),
        peek: false,
        resize: (density) => {
          asked("resize", density);
        },
        toggle: vi.fn<() => void>(),
      }}
    >
      <SettingsPage />
    </DesktopLayoutProvider>
  ),
  state: { tabs: { settings: tab } },
});
const onAgent = (tab: string): Pick<Screen, "show" | "state"> => ({
  show: () => <AgentPage id="a1" />,
  state: { tabs: { agent: tab } },
});
const lia = (change: Partial<Agent>): unknown => ({
  agent: { ...LIA, ...change },
  channelIds: [],
});
const patch = (change: Partial<Settings>): unknown => ({ patch: change });

const SCREENS: Record<string, Screen> = {
  "a colleague's model": {
    group: "Model",
    picks: ["Haiku", "setAgentModels", { agentIds: ["a1"], modelId: "haiku" }],
    show: () => <Colleague id="a1" />,
    under: () => document.querySelector(".lv-brain__now button"),
  },
  "a person's role": {
    group: "Role",
    picks: ["Looks after", "setRole", { id: "bia", role: "admin" }],
    show: () => <PeoplePage id="bia" />,
  },
  "the agents' autonomy": {
    ...inSettings("agentes"),
    group: "Autonomy",
    picks: ["No guardrails", "the person"],
  },
  "an agent's computer": {
    ...onAgent("ferramentas"),
    group: "This computer",
    picks: [
      "Isolated Linux",
      "saveAgent",
      lia({ computer: true, computerKind: "linux" }),
    ],
  },
  "an agent's effort": {
    ...onAgent("perfil"),
    group: "Reasoning effort",
    picks: ["High", "saveAgent", lia({ effort: "high" })],
  },
  "how far a new agent goes": {
    group: "How much does Lia do on its own?",
    picks: ["Does everything", "the person"],
    show: () => (
      <AutonomyPick
        guard
        name="Lia"
        onPick={(level) => {
          asked("autonomy", level);
        }}
        value="normal"
      />
    ),
  },
  "how the agents' browser finds what to click": {
    group: "Agents’ browser",
    picks: ["With a classifier", "updateSettings"],
    show: () => <BrowserClickCard />,
  },
  "the density of the app": {
    ...inSettings("geral"),
    group: "Display density",
    picks: ["Comfortable", "resize", "roomy"],
  },
  "the dictation model": {
    ...inSettings("geral"),
    group: "Dictation model",
    picks: ["Light", "voiceDownload", { model: "light" }],
  },
  "the language in Settings": {
    ...inSettings("geral"),
    group: "Idioma · Language",
    picks: ["Português", "updateSettings", patch({ language: "pt" })],
  },
  "the language in the introduction": {
    group: "Idioma · Language",
    picks: ["Português", "updateSettings", patch({ language: "pt" })],
    show: () => <Intro />,
  },
  "the look of the app": {
    ...inSettings("geral"),
    group: "Color and landscape",
    picks: ["Beach", "updateSettings", patch({ skin: "praia" })],
  },
  "the theme in Leve": {
    group: "Theme",
    picks: ["Dark", "updateSettings", patch({ theme: "dark" })],
    show: () => <LeveSettings />,
  },
  "the theme in Settings": {
    ...inSettings("geral"),
    group: "Theme",
    picks: ["Dark", "updateSettings", patch({ theme: "dark" })],
  },
  "the theme on the people's page": {
    group: "Theme",
    picks: ["Dark", "setMyTheme", { theme: "dark" }],
    show: () => <PeopleRolesPage />,
  },
  "what a message on WhatsApp does": {
    group: "When a message arrives",
    picks: ["Only keeps it", "settings", { inbound: "store" }],
    show: () => (
      <InboundCard
        n={SHOP}
        onSettings={(change) => {
          asked("settings", change);
        }}
      />
    ),
  },
  "what an agent may do with a service": {
    group: "Tasks",
    picks: ["Writes", "access", "write"],
    show: () => (
      <AccessPill
        label="Tasks"
        onChange={(level) => {
          asked("access", level);
        }}
        options={[
          { label: "Nothing", tone: "off", value: "none" },
          { label: "Reads", tone: "read", value: "read" },
          { label: "Writes", tone: "write", value: "write" },
        ]}
        value="none"
      />
    ),
    under: () => document.querySelector(".pill-pick__btn"),
  },
  "what this device is told of": {
    group: "Notices with the app closed",
    picks: ["Everything", "choosePush", "all"],
    show: () => <PushCard />,
  },
  "which of the two apps it is": {
    ...inSettings("geral"),
    group: "How it looks",
    picks: ["Simple", "updateSettings", patch({ viewMode: "leve" })],
  },
  "whose an account is": {
    group: "Whose account it is",
    picks: [
      "Each person’s",
      "setConnectorScope",
      { id: "t1", scope: "person" },
    ],
    show: () => <ConnectorDetails c={TASKS} onClose={vi.fn<() => void>()} />,
  },
  "whose an account is, in Leve": {
    group: "Whose account it is",
    picks: [
      "Each person’s",
      "setConnectorScope",
      { id: "t1", scope: "person" },
    ],
    show: () => <ServicesPage />,
    under: () =>
      [...document.querySelectorAll("button")].find((b) =>
        b.textContent.includes("Tasks")
      ),
  },
};

let root: Root;
const settled = async (work: () => void): Promise<void> => {
  await act(async () => {
    work();
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  });
};
const open = async (screen: Omit<Screen, "picks">): Promise<void> => {
  const real = getState();
  const settings = { ...real.settings, ...screen.settings };
  state = {
    ...real,
    agents: [LIA],
    computers: [],
    connectors: [TASKS],
    isolatedComputers: true,
    people: [ANA, BIA],
    ready: true,
    settings: {
      ...settings,
      engines: {
        ...settings.engines,
        claude: { ...settings.engines.claude, installed: true, loggedIn: true },
      },
      language: "en",
    },
    you: "ana",
    ...screen.state,
  };
  await settled(() => {
    root.render(screen.show());
  });
  await settled(() => {
    screen.under?.()?.click();
  });
};
const nameOf = (group: Element): string | undefined =>
  group.getAttribute("aria-label") ??
  document.querySelector(
    `[id="${group.getAttribute("aria-labelledby") ?? ""}"]`
  )?.textContent;
const groupOf = (name: string): Element =>
  [...document.querySelectorAll('[role="radiogroup"]')].find(
    (group) => nameOf(group) === name
  )!;
// Each option the keys go through.
const walk = async (...keys: string[]): Promise<string[]> => {
  const been: string[] = [];
  for (const key of keys) {
    // oxlint-disable-next-line no-await-in-loop -- one key after the other
    await press(key);
    been.push(active().textContent);
  }
  return been;
};

beforeEach(() => {
  setLang("en");
  root = createRoot(document.querySelector("#root")!);
});
afterEach(async () => {
  await focus(undefined);
  await settled(() => {
    root.unmount();
  });
});

describe("where a pick is saved at once, or asks first", () => {
  it.each(Object.entries(SCREENS))(
    "the arrows only move over %s",
    async (_, screen) => {
      await open(screen);
      const group = groupOf(screen.group);
      const options = [
        ...group.querySelectorAll('[role="radio"]:not(:disabled)'),
      ].map((option) => option.textContent);
      const picked = (): (string | null)[] =>
        [...group.querySelectorAll('[role="radio"]')].map((option) =>
          option.getAttribute("aria-checked")
        );
      const before = picked();
      asked.mockClear();
      await focus(group.querySelector('[role="radio"][tabindex="0"]')!);
      const down = await walk(...options.map(() => "ArrowDown"));
      const back = await walk(...options.map(() => "ArrowLeft"));
      expect(new Set(down)).toStrictEqual(new Set(options));
      expect(new Set(back)).toStrictEqual(new Set(options));
      await expect(walk("End", "Home")).resolves.toStrictEqual([
        options.at(-1),
        options[0],
      ]);
      await settled(vi.fn<() => void>());
      expect(asked).not.toHaveBeenCalled();
      expect(picked()).toStrictEqual(before);

      const [option, ...what] = screen.picks;
      const at = options.findIndex((text) => text.startsWith(option));
      await walk(...options.slice(0, at).map(() => "ArrowRight"));
      expect(active().textContent).toBe(options[at]);
      await press(" ");
      await settled(vi.fn<() => void>());
      expect(
        asked.mock.calls.map((call) => call.slice(0, what.length))
      ).toContainEqual(what);
    }
  );
});

describe("in a form", () => {
  it("the arrows pick how a routine repeats, and nothing is saved", async () => {
    await open({
      group: "Repeat",
      show: () => <RoutinesPage />,
      under: () =>
        [...document.querySelectorAll("button")].find((b) =>
          b.textContent.includes("New routine")
        ),
    });
    const group = groupOf("Repeat");
    const picked = (): string | undefined =>
      group.querySelector('[aria-checked="true"]')?.textContent;
    const options = [...group.querySelectorAll('[role="radio"]')].map(
      (option) => option.textContent
    );
    asked.mockClear();
    await focus(group.querySelector('[tabindex="0"]')!);
    expect([active().textContent, picked()]).toStrictEqual([
      options[0],
      options[0],
    ]);
    for (const [key, option] of [
      ["ArrowRight", options[1]],
      ["End", options.at(-1)],
      ["ArrowRight", options[0]],
      ["ArrowLeft", options.at(-1)],
      ["Home", options[0]],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one key after the other
      await press(key);
      expect([active().textContent, picked()]).toStrictEqual([option, option]);
    }
    // The field that comes after is one Tab away, whatever option is picked.
    await press("ArrowRight");
    await press("Tab");
    expect(group.contains(active())).toBeFalsy();
    expect(asked).not.toHaveBeenCalled();
  });

  it("the arrows pick the effort of an agent that isn't created yet", async () => {
    await open({ group: "Reasoning effort", show: () => <AgentPage /> });
    const group = groupOf("Reasoning effort");
    asked.mockClear();
    await focus(group.querySelector('[tabindex="0"]')!);
    await press("End");
    expect(group.querySelector('[aria-checked="true"]')).toBe(active());
    expect(asked).not.toHaveBeenCalled();
  });
});

const button = (text: string): HTMLElement | undefined =>
  [...document.querySelectorAll("button")].find((b) =>
    [b.textContent, b.getAttribute("title")].includes(text)
  );
// Every option of a group, one after the other, until the one it began at.
const around = async (name: string, key: string): Promise<void> => {
  const group = groupOf(name);
  const count = group.querySelectorAll('[role="radio"]').length;
  await focus(group.querySelector('[tabindex="0"]')!);
  const been = await walk(...Array.from({ length: count }, () => key));
  expect(new Set(been).size).toBe(count);
};
const ROOMS = [
  { id: "dm", kind: "dm", members: ["a1"], name: "a1" },
  { id: "sales", kind: "channel", members: ["a1", "a2"], name: "sales" },
  { id: "desk", kind: "channel", members: ["a1", "a2"], name: "desk" },
] satisfies [Conversation, Conversation, Conversation];
const LeadField = (): ReactNode => {
  const [picked, setPicked] = useState<Answering>();
  return (
    <>
      <ChannelAnswersField
        conv={ROOMS[1]}
        now={{ agentId: "a2", answers: "lead" }}
        onChange={setPicked}
        picked={picked}
      />
      <output>{JSON.stringify(picked)}</output>
    </>
  );
};
// What is in the field of a colleague's question for an answer that isn't one of the options.
const written = (): string | undefined =>
  document.querySelector<HTMLInputElement>(".lvt-h-question__other input")
    ?.value;

// What the form of a routine sends to be saved.
const saved = async (): Promise<unknown> => {
  asked.mockClear();
  await settled(() => {
    button("Save")?.click();
  });
  return asked.mock.calls.find(([method]) => method === "saveRoutine")?.[1];
};

// The arrows pick each option they go by, and an option may put other fields under it: whoever goes around them all and
// comes back to where they were finds what was there.
describe("the way back in a form", () => {
  const THEO: Agent = { ...LIA, handle: "theo", id: "a2", name: "Theo" };
  const READS: Connector = {
    ...TASKS,
    tools: ["list_tasks", "read_task"].map((name) => ({
      cls: "read",
      description: "",
      enabled: true,
      highRisk: false,
      isNew: false,
      name,
    })),
  };
  const WEEKLY: Routine = {
    agentId: "a1",
    conversationId: "desk",
    createdAt: 1,
    enabled: false,
    id: "r1",
    name: "Stuck orders",
    owner: "ana",
    prompt: "See what is stuck.",
    schedule: { days: [1, 3], time: "09:00", times: ["09:00", "14:00"] },
    scope: "me",
  };
  const edit = async (routine: Routine): Promise<void> => {
    await open({
      group: "",
      show: () => <RoutinesPage />,
      state: {
        agents: [LIA, THEO],
        connectors: [TASKS, { ...READS, id: "t2" }],
        conversations: ROOMS,
        routines: [routine],
      },
      under: () => button("List"),
    });
    // It is off, so that its line has the button.
    await settled(() => {
      document.querySelector<HTMLElement>(".rt-offbtn")?.click();
    });
    await settled(() => {
      button("Edit")?.click();
    });
  };

  it.each([
    ["Repeat", WEEKLY],
    ["Repeat", { ...WEEKLY, schedule: { ...WEEKLY.schedule, monthDay: 31 } }],
    [
      "Repeat",
      {
        ...WEEKLY,
        schedule: { date: "2099-03-02", days: [1], once: true, time: "09:00" },
      },
    ],
    ["When it runs", WEEKLY],
    [
      "When it runs",
      {
        ...WEEKLY,
        trigger: {
          args: { label: "agent" },
          connectorId: "t2",
          everyMinutes: 60,
          kind: "poll",
          tool: "read_task",
        },
      },
    ],
    ["When it runs", { ...WEEKLY, trigger: { kind: "quiet", minutes: 240 } }],
    ["Who does it", WEEKLY],
    ["Whose it is", { ...WEEKLY, conversationId: "" }],
  ] satisfies [string, Routine][])(
    "leaves a routine as it was after all of %s, %#",
    async (name, routine) => {
      await edit(routine);
      await around(name, "ArrowRight");
      await around(name, "ArrowLeft");
      const { schedule, ...rest } = routine;
      const { time, times = [time] } = schedule;
      await expect(saved()).resolves.toMatchObject({
        routine: {
          ...rest,
          conversationId: routine.conversationId || "dm",
          schedule: { ...schedule, times },
          trigger: routine.trigger,
        },
      });
    }
  );

  it("keeps the times of a routine that goes from a day of the month to days of the week", async () => {
    await edit({ ...WEEKLY, schedule: { ...WEEKLY.schedule, monthDay: 5 } });
    const group = groupOf("Repeat");
    await focus(group.querySelector('[tabindex="0"]')!);
    // Past once and a date, which have one time only.
    await expect(
      walk("ArrowRight", "ArrowRight", "ArrowRight")
    ).resolves.toStrictEqual(["Once", "On a date", "Every week"]);
    await expect(saved()).resolves.toMatchObject({
      routine: {
        schedule: { days: [1, 2, 3, 4, 5], times: ["09:00", "14:00"] },
      },
    });
  });

  it("brings back the agent that leads a channel", async () => {
    await open({
      group: "",
      show: () => <LeadField />,
      state: { agents: [LIA, THEO] },
    });
    const [group] = document.querySelectorAll('[role="radiogroup"]');
    await focus(group!.querySelector('[tabindex="0"]')!);
    await walk("ArrowRight", "ArrowRight", "ArrowRight");
    expect(
      JSON.parse(document.querySelector("output")!.textContent)
    ).toStrictEqual({ agentId: "a2", answers: "lead" });
  });

  it("keeps an answer written by hand, and sends it only while it is the one picked", async () => {
    await open({
      group: "",
      show: () => <QuestionPage id="q1" />,
      state: {
        inbox: {
          approvals: [],
          questions: [
            {
              agentId: "a1",
              answers: [{ other: "7%" }],
              askedTo: "ana",
              createdAt: 1,
              deadlineAt: 2,
              decisions: [
                {
                  kind: "single",
                  options: [{ label: "5%" }, { label: "10%" }],
                  question: "Which discount?",
                },
              ],
              id: "q1",
              requestedBy: "bia",
              state: "open",
              text: "Which discount?",
            },
          ],
        },
      },
    });
    expect(written()).toBe("7%");
    await around("Which discount?", "ArrowRight");
    expect(written()).toBe("7%");
    await press("ArrowLeft");
    expect([active().textContent, written()]).toStrictEqual(["10%", undefined]);
    asked.mockClear();
    await settled(() => {
      document
        .querySelector("form")!
        .dispatchEvent(
          new window.Event("submit", { bubbles: true, cancelable: true })
        );
    });
    const [, sent] = asked.mock.calls.find(
      ([method]) => method === "answerQuestion"
    )!;
    expect(JSON.stringify(sent)).toContain("10%");
    expect(JSON.stringify(sent)).not.toContain("7%");
  });
});
