import { createElement as h } from "react";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AgentsPaused, PausedMention, PausedNow, PausedOver } from "../Paused";
import { onScreen } from "./onScreen";

const phone = vi.hoisted(() => ({ store: {} as Record<string, unknown> }));
vi.mock("react-native", () => ({
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
}));
vi.mock("../../app/Store", () => ({ useStore: () => phone.store }));
vi.mock("../../ui/Design", () => ({ Icon: "Icon", Icons: {} }));
vi.mock("../../ui/L10n", () => ({
  t: (text: string, ...said: string[]) => text.replace("%@", said[0] ?? ""),
}));
vi.mock("../../ui/Theme", () => ({
  body: () => ({}),
  useTheme: () => ({}),
}));

const NOW = "Os agentes estão pausados agora.";
const said = (node: ReactElement): unknown[] =>
  onScreen(node)
    .filter((piece) => piece.type === "Text")
    .map((piece) => piece.props.children);

describe("the pause, as each one sees it", () => {
  let over: boolean;
  let asked: unknown[];
  let lacks: string | null;
  beforeEach(() => {
    over = false;
    lacks = null;
    asked = [];
    phone.store = {
      agent: (id: string) => (id === "a" ? { name: "Clara" } : null),
      conversation: (id: string) => ({
        isChannel: id === "c",
        name: id === "c" ? "team" : "a",
      }),
      isAdmin: false,
      launch: (work: () => unknown) => work(),
      paused: true,
      pausedOver: () => over,
      saysPaused: true,
      serves: (method: string) => method !== lacks,
      setPaused: (on: boolean) => asked.push(on),
    };
  });

  it("is on the tabs for everyone, and only an administrator can end it there", () => {
    expect(said(h(AgentsPaused))).toStrictEqual(["Agentes pausados"]);
    phone.store.isAdmin = true;
    expect(said(h(AgentsPaused))).toStrictEqual([
      "Agentes pausados",
      "Retomar",
    ]);
    onScreen(h(AgentsPaused))
      .find((piece) => piece.type === "Pressable")
      ?.props.onPress?.();
    expect(asked).toStrictEqual([false]);
    phone.store.paused = false;
    expect(said(h(AgentsPaused))).toStrictEqual([]);
  });

  it("offers no way to end it where the server has none", () => {
    phone.store.isAdmin = true;
    lacks = "pauseAgents";
    expect(said(h(AgentsPaused))).toStrictEqual(["Agentes pausados"]);
  });

  it("names the agent in a conversation with one, and is said once", () => {
    const direct = { conversationId: "d", threadRootId: null };
    const channel = { conversationId: "c", threadRootId: null };
    expect([
      said(h(PausedOver, channel)),
      said(h(PausedMention, channel)),
    ]).toStrictEqual([[], [NOW]]);
    over = true;
    expect([
      said(h(PausedOver, channel)),
      said(h(PausedMention, channel)),
    ]).toStrictEqual([[NOW], []]);
    expect(said(h(PausedOver, direct))).toStrictEqual([
      "Os agentes estão pausados. Suas mensagens para Clara ficam salvas, mas não vai ter resposta.",
    ]);
  });

  it("isn't what stops them by the @ while there is no AI service", () => {
    phone.store.saysPaused = false;
    expect(
      said(h(PausedMention, { conversationId: "c", threadRootId: null }))
    ).toStrictEqual([]);
  });

  it("is told by the reader of the screen where nothing is asked of them, and goes when it ends", () => {
    const [notice] = onScreen(h(PausedNow));
    expect(notice?.props).toMatchObject({
      accessibilityLiveRegion: "polite",
      children: NOW,
    });
    phone.store.saysPaused = false;
    expect(said(h(PausedNow))).toStrictEqual([]);
  });
});
