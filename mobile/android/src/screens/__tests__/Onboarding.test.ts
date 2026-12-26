import { type ReactNode, createElement } from "react";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { Agent } from "../../core/Models";
import type { OpeningStep } from "../../core/Preferences";
import { OnboardingFlow } from "../Onboarding";
import { type Piece, clearScreen, onScreen } from "./onScreen";

const phone = vi.hoisted(() => ({
  about: null as string | null,
  // The last to ask for it comes first, and the ones before only when it doesn't take it.
  back: (): boolean => phone.backs.findLast((back) => back()) !== undefined,
  backs: [] as (() => boolean)[],
  store: {} as Record<string, unknown>,
}));
const named = vi.hoisted(
  () =>
    (...names: string[]): Record<string, string> =>
      Object.fromEntries(names.map((name) => [name, name]))
);
vi.mock("react", async (original) => ({
  ...(await original<object>()),
  ...(await import("./onScreen")).hooks,
  useContext: () => null,
}));
vi.mock("react-native", () => {
  class Value {
    addListener = () => "";
    interpolate = () => 0;
    removeListener = () => null;
    setValue = () => null;
  }
  return {
    ...named(
      "ActivityIndicator",
      "Pressable",
      "ScrollView",
      "Text",
      "TextInput",
      "View"
    ),
    Animated: {
      Value,
      View: "Animated.View",
      createAnimatedComponent: (piece: unknown) => piece,
    },
    BackHandler: {
      addEventListener: (_: string, back: () => boolean) => {
        phone.backs.push(back);
        return { remove: () => null };
      },
    },
    Keyboard: {
      addListener: () => ({ remove: () => null }),
      dismiss: () => null,
    },
    Linking: {},
    Platform: { OS: "android" },
    StyleSheet: { create: (styles: unknown) => styles },
  };
});
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({}),
}));
vi.mock("react-native-svg", () => ({ default: "Svg", Rect: "Rect" }));
vi.mock("expo-haptics", () => ({}));
vi.mock("../../app/Help", () => ({ Help: {} }));
vi.mock("../../app/Store", () => ({ useStore: () => phone.store }));
vi.mock("../../ui/Components", () =>
  named("AgentFace", "FaceStack", "PersonFace")
);
vi.mock("../../ui/Design", () => ({
  ...named("BigButton", "Field", "Headline", "Icon", "QuietButton"),
  Icons: { AutoMirrored: { Rounded: {} } },
}));
vi.mock("../../ui/L10n", () => ({ t: (text: string) => text }));
vi.mock("../../ui/Presence", () => ({ Suggestions: { examples: () => [] } }));
vi.mock("../../ui/Theme", () => ({
  alpha: () => "",
  body: () => ({}),
  display: () => ({}),
  lerp: () => "",
  useTheme: () => ({ agent: () => "", agentSoft: () => "", agentText: () => "" }),
}));
vi.mock("../AgentEditor", () => named("AgentEditor"));
vi.mock("../Home", () => ({ LocalServers: null }));
vi.mock("../Join", () => named("ProblemLine"));
vi.mock("../StartPieces", () => ({
  ...named("AnimatedVisibility", "OnboardingBar", "ToucanOnBlob", "ToucanTile"),
  AnimatedContent: (props: {
    children: (state: unknown) => ReactNode;
    targetState: unknown;
  }) => props.children(props.targetState),
  BlobShape: class {},
  OnboardingMemo: {
    about: async () => phone.about,
    clear: () => null,
    clearAbout: () => {
      phone.about = null;
    },
    invited: async () => false,
  },
  animate: () => ({ start: () => null, stop: () => null }),
  listAnd: () => "",
  reduceMotion: () => true,
  shadow: () => ({}),
}));
vi.mock("../TalkDictation", () => ({
  rememberDictation: () => ({ problem: null, stop: () => null }),
}));
vi.mock("../WebView", () => ({ forgetServerPage: () => null }));

let left: [OpeningStep, boolean][];
let said: string[];
let done: () => void;

const settled = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve);
  });
const shown = async (): Promise<Piece[]> => {
  const flow = createElement(OnboardingFlow, { done, leave: () => null });
  onScreen(flow);
  await settled();
  return onScreen(flow);
};
const titles = async (): Promise<unknown[]> =>
  (await shown()).map(({ props }) => props.title);
/** Touches a button, by its title or by the words in it, as many times as said. */
const tap = async (words: string, times = 1): Promise<void> => {
  const all = await shown();
  const button =
    all.find(({ props }) => props.title === words) ??
    all
      .find(({ props }) => props.children === words)
      ?.within.findLast(({ type }) => type === "Pressable");
  const touch = button?.props.onClick ?? button?.props.onPress;
  if (touch === undefined) {
    throw new Error(`Nothing to touch says ${words}`);
  }
  for (let time = 0; time < times; time += 1) {
    touch();
  }
};

const FOUND = "Conectar";
const DEAL = "Combinado, continuar";
const TEAM = "Começar";

beforeEach(() => {
  clearScreen();
  phone.backs = [];
  left = [];
  said = [];
  done = vi.fn<() => void>();
  phone.about = null;
  phone.store = {
    agents: [],
    arrival: { agentIds: [], byId: null },
    firstSetup: { agentId: null, later: false },
    isAdmin: true,
    lacksFirstAgent: true,
    launch: (work: () => Promise<unknown>) => void work(),
    leftStep: async (step: OpeningStep, later: boolean) =>
      void left.push([step, later]),
    managesAgents: true,
    me: { about: "", firstName: "Mia", id: "me", name: "Mia", role: "owner" },
    needsName: false,
    people: [],
    phase: "live",
    server: { id: "one", name: "", origin: "https://popos.test", pin: null },
    settings: { workspaceName: "" },
    team: [],
    tellAbout: async (_: string, about: string) => void said.push(about),
    you: "me",
  };
});

describe("the first opening", () => {
  test("an agent left for later is told to the server, and it goes on", async () => {
    await tap(FOUND);
    await tap(DEAL);
    await tap("Depois");
    expect(left).toStrictEqual([
      ["found", false],
      ["deal", false],
      ["firstAgent", true],
    ]);
    await expect(titles()).resolves.toContain(TEAM);
  });

  test("goes past the first agent once there is one, both ways", async () => {
    await tap(FOUND);
    await tap(DEAL);
    await tap("Depois");
    await shown();
    phone.store.lacksFirstAgent = false; // made on another phone meanwhile
    phone.back();
    await expect(titles()).resolves.toContain(DEAL);
    await tap(DEAL);
    await expect(titles()).resolves.toContain(TEAM);
  });

  test("goes past the first agent when the right to make one goes, without putting it off", async () => {
    await tap(FOUND);
    await tap(DEAL);
    await shown();
    phone.store.managesAgents = false;
    await expect(titles()).resolves.toContain(TEAM);
    expect(left.at(-1)).toStrictEqual(["firstAgent", false]);
  });

  test("the agreement goes on again after coming back to it, one step at a time", async () => {
    phone.about = "Paints";
    await tap(FOUND);
    await tap(DEAL, 2);
    await shown();
    expect(said).toStrictEqual(["Paints"]);
    phone.back();
    await expect(titles()).resolves.toContain(DEAL);
    await tap(DEAL);
    await tap("Depois");
    await tap(TEAM);
    expect(left.map(([step]) => step)).toStrictEqual([
      "found",
      "deal",
      "deal",
      "firstAgent",
      "team",
    ]);
    expect(done).toHaveBeenCalledOnce();
  });

  test("a name on its way holds the step as it is, and one nobody knows of keeps what was typed", async () => {
    const asked: { fail: (why: Error) => void; name: string; save: () => void }[] = [];
    phone.store.needsName = true;
    phone.store.setMyName = (name: string) =>
      new Promise<void>((save, fail) => {
        asked.push({ fail, name, save });
      });
    const field = async (): Promise<Piece["props"] | undefined> =>
      (await shown()).find(({ type }) => type === "Field")?.props;
    await tap(FOUND);
    await tap(DEAL);
    const open = await field();
    open?.onValueChange?.("Mia Prado");
    await tap("Continuar", 2);
    open?.onValueChange?.("Mia Souza"); // before the next drawing
    const held = await field();
    expect([held?.value, held?.editable]).toStrictEqual(["Mia Prado", false]);
    phone.back();
    (await shown()).find(({ type }) => type === "OnboardingBar")?.props.back?.();
    await expect(field()).resolves.toMatchObject({ value: "Mia Prado" });

    asked[0]?.fail(new Error("Nobody knows"));
    await shown();
    await expect(field()).resolves.toMatchObject({
      editable: true,
      value: "Mia Prado",
    });
    await tap("Continuar");
    asked[1]?.save();
    await shown();
    await expect(field()).resolves.toBeUndefined();
    expect(asked.map(({ name }) => name)).toStrictEqual([
      "Mia Prado",
      "Mia Prado",
    ]);
    expect(left.map(([step]) => step)).toStrictEqual(["found", "deal", "you"]);
  });
});

describe("the team a person meets when they arrive", () => {
  const MEET =
    "Cada agente faz uma coisa bem. Fale com eles como falaria com um colega.";
  const NONE = "Ainda não há agente que responda a você.";
  const PAUSED = "Os agentes estão pausados agora.";
  const lead = async (): Promise<unknown[]> =>
    (await shown())
      .filter(
        ({ props }) =>
          (props as { accessibilityLiveRegion?: string })
            .accessibilityLiveRegion === "polite"
      )
      .map(({ props }) => [props.children].flat().at(-1));

  beforeEach(() => {
    phone.store.firstSetup = null;
    phone.store.lacksFirstAgent = false;
    phone.store.arrival = { agentIds: ["a"], byId: null };
    phone.store.agent = (id: string) =>
      Agent.decode({ handle: "lia", id, name: "Lia" });
  });

  test("is paused while the pause lasts, and the step stays open", async () => {
    await tap(FOUND);
    await tap(DEAL);
    await expect(lead()).resolves.toStrictEqual([MEET]);
    phone.store.saysPaused = true;
    await expect(lead()).resolves.toStrictEqual([PAUSED]);
    phone.store.saysPaused = false;
    await expect(lead()).resolves.toStrictEqual([MEET]);
  });

  test("has no one to pause when no agent answers them", async () => {
    phone.store.saysPaused = true;
    phone.store.arrival = { agentIds: [], byId: null };
    await tap(FOUND);
    await tap(DEAL);
    await expect(lead()).resolves.toStrictEqual([NONE]);
  });
});
