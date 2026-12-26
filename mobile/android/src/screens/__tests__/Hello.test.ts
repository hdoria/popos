import { createElement } from "react";
import { beforeEach, expect, test, vi } from "vitest";

import { Agent } from "../../core/Models";
import { Hello } from "../Chat";
import { clearScreen, onScreen } from "./onScreen";

const phone = vi.hoisted(() => ({ store: {} as Record<string, unknown> }));
const named = vi.hoisted(
  () =>
    (...names: string[]): Record<string, string> =>
      Object.fromEntries(names.map((name) => [name, name]))
);
vi.mock("react", async (original) => ({
  ...(await original<object>()),
  ...(await import("./onScreen")).hooks,
}));
vi.mock("react-native", () => ({
  ...named(
    "ActivityIndicator",
    "FlatList",
    "Modal",
    "Pressable",
    "RefreshControl",
    "Text",
    "View"
  ),
  Easing: { bezier: () => null },
  Platform: { OS: "android" },
}));
vi.mock("react-native-safe-area-context", () => ({}));
vi.mock("expo-clipboard", () => ({}));
vi.mock("expo-haptics", () => ({}));
vi.mock("../../app/Help", () => ({ Help: {} }));
vi.mock("../../app/Nav", () => ({ Route: {} }));
vi.mock("../../app/ReadAloud", () => ({}));
vi.mock("../../app/Store", () => ({ useStore: () => phone.store }));
vi.mock("../../ui/Components", () => named("AgentFace"));
vi.mock("../../ui/Design", () => ({
  ...named("Flow", "Icon"),
  BubbleShape: class {},
  Icons: {},
}));
vi.mock("../../ui/L10n", () => ({ t: (text: string) => text }));
vi.mock("../../ui/Presence", () => ({
  Greeting: { line: () => "Oi!" },
  Suggestions: { examples: () => ["Resuma a semana"] },
}));
vi.mock("../../ui/Scaffolds", () => named("Sheet", "TopBar"));
vi.mock("../../ui/Theme", () => ({
  alpha: () => "",
  body: () => ({}),
  useTheme: () => ({ agentSoft: () => "", agentText: () => "" }),
}));
vi.mock("../../ui/When", () => ({ When: {} }));
vi.mock("../AgentPanels", () => named("SummarySheet"));
vi.mock("../AgentTest", () => named("AgentInTest"));
vi.mock("../Artifacts", () => named("ArtifactStrip"));
vi.mock("../Channels", () => named("ChannelSettings"));
vi.mock("../Proposals", () => named("ChatProposal"));
vi.mock("../Replies", () => named("GoingReplies", "NoNews", "ReplyAttempts"));
vi.mock("../TalkComposer", () => named("Composer"));
vi.mock("../TalkText", () => named("TalkText"));

beforeEach(clearScreen);

test("what to ask first waits for the pause to end", () => {
  let paused = false;
  phone.store = { me: null, pausedOver: (id: string) => paused && id === "d" };
  const said = (): unknown[] =>
    onScreen(
      createElement(Hello, {
        agent: Agent.decode({ handle: "lia", id: "a", name: "Lia" }),
        conversationId: "d",
      })
    )
      .filter(({ type }) => type === "Text")
      .map(({ props }) => props.children);
  expect(said()).toStrictEqual(["Oi!", "Resuma a semana"]);
  paused = true;
  expect(said()).toStrictEqual(["Oi!"]);
  paused = false;
  expect(said()).toStrictEqual(["Oi!", "Resuma a semana"]);
});
