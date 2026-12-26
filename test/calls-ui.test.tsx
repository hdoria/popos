// The screens of a call (docs/postgres-calls.md) with the real store, over a
// server and a media client of the test's own: who is called and answers or
// doesn't, what can't be used, and every way out. The whole way through it, with
// real sound and pictures, is test/postgres-web-calls-ui.test.ts.
import { runInNewContext } from "node:vm";

import { parseHTML } from "linkedom";
import { act } from "react";
import type { ReactNode } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  DeviceKind,
  Trouble,
  Wants,
} from "../src/renderer/src/call-devices";
import type {
  AgentDoing,
  MediaNews,
  Picture,
} from "../src/renderer/src/call-media";
import { postgresSnapshot } from "../src/server/postgres-chat";
import { ACCESS_SHIM } from "../src/server/web-shim";
import type { AgentServiceState } from "../src/shared/agents";
import type { Call, CallPerson, EnteredCall } from "../src/shared/calls";
import type { CoreEvent, Method, Params, Result } from "../src/shared/rpc";
import type { Agent, Conversation } from "../src/shared/types";
import { latch } from "./helpers/latch";

const noop = (): void => {};
const PICTURE: Picture = {
  attach: noop,
  detach: noop,
};
const { document, window } = parseHTML(
  '<html><body><div id="root"></div></body></html>'
);
// The conversation the page says is being read, each time it changes.
const seen: (string | null)[] = [];
const NEWS = { addEventListener: noop, removeEventListener: noop };
Object.assign(window, {
  isSecureContext: true,
  location: { hash: "", href: "https://popos.test/" },
  tucano: { onNavigate() {}, viewing: (id: string | null) => seen.push(id) },
});

// What this browser keeps, and how the page was opened.
const kept = new Map<string, string>();
const storage = {
  getItem: (key: string) => kept.get(key) ?? null,
  removeItem: (key: string) => {
    kept.delete(key);
  },
  setItem: (key: string, value: string) => {
    kept.set(key, value);
  },
};
class Opening {
  type = "navigate";
}
const opening = new Opening();
Object.assign(globalThis, {
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  getComputedStyle: () => ({ getPropertyValue: () => "" }),
  Node: window.Node,
  PerformanceNavigationTiming: Opening,
  cancelAnimationFrame: noop,
  document,
  localStorage: storage,
  matchMedia: () => ({ ...NEWS, matches: false }),
  requestAnimationFrame: () => 1,
  sessionStorage: storage,
  window,
});
vi.stubGlobal("performance", {
  getEntriesByType: () => [opening],
  now: () => Date.now(),
});
vi.stubGlobal(
  "AudioContext",
  // oxlint-disable-next-line eslint/prefer-arrow-callback -- made with `new`, which an arrow refuses
  vi.fn<() => object>(function silence() {
    return {
      close: async () => {
        await Promise.resolve();
      },
      createAnalyser: () => ({ fftSize: 8, getByteTimeDomainData: noop }),
      createMediaStreamSource: () => ({ connect: noop }),
      state: "suspended",
    };
  })
);

// Each device: what asking for it answers, and how many are open.
let open = 0;
let permitting: Promise<void> | undefined;
const devices: Record<"audio" | "video", string | undefined> = {
  audio: undefined,
  video: undefined,
};
// How many times the screen was kept on, and how many of them are still.
let awake = 0;
let locks = 0;
let locking: Promise<void> | undefined;
vi.stubGlobal("navigator", {
  wakeLock: {
    request: async () => {
      awake += 1;
      await locking;
      locks += 1;
      return {
        release: async () => {
          locks -= 1;
          await Promise.resolve();
        },
      };
    },
  },
  language: "en",
  userAgent: "",
  mediaDevices: {
    enumerateDevices: async () => await Promise.resolve([]),
    getUserMedia: async (what: { audio?: unknown }) => {
      const refusal = devices[what.audio === undefined ? "video" : "audio"];
      await permitting;
      if (refusal !== undefined) {
        throw new DOMException("", refusal);
      }
      open += 1;
      return {
        getTracks: () => [
          {
            stop: () => {
              open -= 1;
            },
          },
        ],
      };
    },
  },
});
// What the server says of an entry the media client lost.
let validate = 503;
let checking: Promise<void> | undefined;
vi.stubGlobal("fetch", async () => {
  await checking;
  return new Response(null, { status: validate });
});

const asked: [Method, unknown][] = [];
let answers: { [M in Method]?: () => Result<M> | Promise<Result<M>> } = {};
let emit: (event: CoreEvent) => void = noop;
vi.mock(import("../src/renderer/src/rpc"), () => ({
  call: async <M extends Method>(
    method: M,
    ...[p]: Params<M> extends undefined ? [] : [Params<M>]
  ): Promise<Result<M>> => {
    asked.push([method, p]);
    const answer: (typeof answers)[M] = answers[method];
    if (answer === undefined) {
      throw new Error(`Nothing answers ${method}`);
    }
    return await answer();
  },
  connect: async (apply: typeof emit) => {
    emit = apply;
    await Promise.resolve();
  },
  disconnect() {},
}));
vi.mock(import("open-bot-avatar/dom"), () => ({
  mountAvatar: vi.fn<() => { destroy: () => void; update: () => void }>(() => ({
    destroy: noop,
    update: noop,
  })),
}));

// The media client: what it was asked, and a way to speak for it.
const media: string[] = [];
let wanted: Wants | undefined;
let hear: (news: Partial<MediaNews>) => void = noop;
let drop: (kind: DeviceKind, trouble: Trouble) => void = noop;
let reached = true;
// The way to the media, while it opens.
let reaching: Promise<void> | undefined;
let refuses: string | undefined;
let refusalWords = "";
// A device waiting for the person to allow it.
let allowing: Promise<void> | undefined;
vi.mock(import("../src/renderer/src/call-media"), () => ({
  openMedia: async (address, wants, listener, dropped) => {
    drop = dropped;
    media.push(`open ${new URL(address).pathname}`);
    wanted = wants;
    await reaching;
    if (!reached) {
      throw new Error("no way there");
    }
    hear = (news) => {
      listener({
        agents: new Map(),
        line: "on",
        seats: new Map(),
        shown: undefined,
        silent: false,
        ...news,
      });
    };
    hear({});
    return {
      leave: () => {
        media.push("leave");
      },
      play: async () => {
        media.push("play");
        await Promise.resolve();
      },
      turn: async (kind, on) => {
        media.push(`${kind} ${on ? "on" : "off"}`);
        await allowing;
        if (refuses !== undefined) {
          throw new DOMException(refusalWords, refuses);
        }
      },
    };
  },
}));

const { createRoot } = await import("react-dom/client");
const { CallButton, CallCard } =
  await import("../src/renderer/src/components/ConversationCall");
const { App } = await import("../src/renderer/src/App");
const { CallPreview } =
  await import("../src/renderer/src/components/CallPreview");
const { CallRings } = await import("../src/renderer/src/components/CallRing");
const { CallStage } = await import("../src/renderer/src/components/CallStage");
const { enterCall, leaveCall } = await import("../src/renderer/src/call-room");
const { keepProposalDraft, proposalDraft } =
  await import("../src/renderer/src/proposal-drafts");
const { closeWithAccess } = await import("../src/renderer/src/signed-out");
const { setServed } = await import("../src/renderer/src/served");
const store = await import("../src/renderer/src/store");

const PAIR: Conversation = {
  id: "pair",
  kind: "channel",
  members: [],
  name: "",
  pair: true,
  people: [
    { id: "me", since: 1 },
    { id: "ana", since: 1 },
  ],
};
const SALES: Conversation = {
  id: "sales",
  kind: "channel",
  members: [],
  name: "sales",
};
const LIA: Agent = {
  archived: false,
  color: "violet",
  computer: false,
  effort: "medium",
  grants: {},
  handle: "lia",
  id: "lia",
  instructions: "",
  limit: 0,
  memory: "auto",
  modelId: "claude:opus",
  name: "Lia",
  role: "",
  used: 0,
};
const LIAS: Conversation = {
  id: "lias",
  kind: "dm",
  members: ["lia"],
  name: "lia",
};
const METHODS: Method[] = ["declineCall", "joinCall", "leaveCall", "startCall"];

const joined = (id: string): CallPerson => ({ id, joinedAt: 1 });
const rung = (id: string): CallPerson => ({ id, ringsUntil: 1 });
const callIn = (
  { id }: Conversation,
  people: CallPerson[],
  startedBy = "ana"
): Call => ({
  conversationId: id,
  id: `call-${id}`,
  people,
  startedAt: 1,
  startedBy,
});

const answersPair = (): EnteredCall => ({
  ...callIn(PAIR, [joined("ana"), joined("me")]),
  entry: "entry-2",
});

let root: Root;
// Access ends as the page is told: by the server, in an answer.
const signOut = async (): Promise<void> => {
  await settle(() => {
    runInNewContext(`${ACCESS_SHIM}; access.answer(401)`, {
      Event: window.Event,
      document,
      window,
    });
  });
};
const settle = async (what: () => void = noop): Promise<void> => {
  await act(async () => {
    what();
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  });
};
const Page = ({ conversation }: { conversation: Conversation }): ReactNode => {
  const dialog = store.useStore((s) => s.dialog);
  return (
    <>
      <CallStage />
      <CallButton conversation={conversation} />
      <CallCard conversationId={conversation.id} />
      {dialog?.kind === "call" && (
        <CallPreview
          conversation={conversation}
          onClose={() => {
            store.openDialog(null);
          }}
        />
      )}
      <CallRings />
      <output>
        {store.useStore((s) =>
          s.toasts
            .filter((one) => one.leaving !== true)
            .map(({ text }) => text)
            .join("|")
        )}
      </output>
    </>
  );
};
const show = async (
  conversation: Conversation,
  {
    agent = LIA,
    calls,
    methods = METHODS,
    paused = false,
    service = "available",
    voice = false,
  }: {
    agent?: Agent;
    calls?: Call[];
    methods?: Method[];
    paused?: boolean;
    service?: AgentServiceState;
    voice?: boolean;
  } = {}
): Promise<void> => {
  const snapshot = postgresSnapshot(
    {
      agents: [agent],
      boardReplies: [],
      conversations: [PAIR, SALES, LIAS],
      former: [],
      managesAgents: false,
      messages: [],
      pendingDms: [],
      people: [
        { about: "", id: "ana", name: "Ana Prado", role: "owner" },
        { about: "", id: "me", name: "Bia Lima", role: "member" },
      ],
      you: "me",
      ...(calls ? { calls } : {}),
    },
    {
      agents: { manage: false, service },
      installation: "Team",
      methods,
      name: "Bia Lima",
      prefs: { language: "en" },
    }
  );
  // Put off, as anyone in a call before it is done did.
  if (snapshot.postgres !== undefined) {
    snapshot.postgres.firstSetup = { later: true };
    if (voice) {
      snapshot.postgres.agentVoice = true;
    }
  }
  if (paused) {
    snapshot.settings.paused = true;
  }
  const entered = (people: CallPerson[]) => () => ({
    ...callIn(conversation, people, "me"),
    entry: "entry-1",
  });
  answers = {
    declineCall: noop,
    joinCall: entered([joined("ana"), joined("me")]),
    leaveCall: noop,
    snapshot: () => snapshot,
    startCall: entered(
      conversation.pair === true ? [joined("me"), rung("ana")] : [joined("me")]
    ),
  };
  await store.start();
  await settle(() => {
    root.render(<Page conversation={conversation} />);
  });
  await settle();
};
const words = (): string => document.querySelector("#root")?.textContent ?? "";
const named = (name: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll("button")].find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent).trim() === name
  );
// Under the picture of whoever came in last.
const lastSeat = (): string =>
  [...document.querySelectorAll(".call-seat__name")].at(-1)?.textContent ?? "";
// The last one with that name: a window over the page has its own.
const click = async (name: string): Promise<void> => {
  const button = [...document.querySelectorAll("button")].findLast(
    (b) => (b.getAttribute("aria-label") ?? b.textContent).trim() === name
  );
  if (button === undefined) {
    throw new Error(`no button ${name}`);
  }
  await settle(() => {
    button.dispatchEvent(new window.Event("click", { bubbles: true }));
  });
};
const heard = async (event: CoreEvent): Promise<void> => {
  await settle(() => {
    emit(event);
  });
};
// A call goes round to everyone in the conversation, whoever started it too.
const under = async (call: Call): Promise<void> => {
  await heard({ call, conversationId: call.conversationId, type: "call" });
};
const methods = (): Method[] =>
  asked.map(([method]) => method).filter((m) => METHODS.includes(m));
const enter = async (conversation: Conversation): Promise<void> => {
  await show(conversation);
  await click(conversation.pair === true ? "Call" : "Meet");
  await click(conversation.pair === true ? "Call" : "Start");
  await under(
    callIn(
      conversation,
      conversation.pair === true ? [joined("me"), rung("ana")] : [joined("me")],
      "me"
    )
  );
};

// Whether this browser can show the screen, which a phone's can't.
const showsScreens = (can: boolean): void => {
  if (can) {
    Object.assign(navigator.mediaDevices, { getDisplayMedia: noop });
  } else {
    Reflect.deleteProperty(navigator.mediaDevices, "getDisplayMedia");
  }
};

const talk = async (): Promise<void> => {
  await show(LIAS, { voice: true });
  await click("Call");
  await click("Call");
  await under(callIn(LIAS, [joined("me")], "me"));
};

const doing = (what: AgentDoing): Partial<MediaNews> => ({
  agents: new Map([["lia", what]]),
});

const pass = (ms: number): void => {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
};

// What the page says when sharing the screen ends this way.
const shareTrouble = async (name: string, message = ""): Promise<unknown> => {
  refuses = name;
  refusalWords = message;
  await click("Share your screen");
  return document.querySelector(".call-trouble")?.textContent;
};

// In the desktop app, whose window can close; `told` are who hears of it.
// `closed`: what the app answers of whether it closed since the camera was on.
const inAppWindow = (
  closed: () => Promise<unknown> = async () => await Promise.resolve(false)
): {
  closeWindow: () => Promise<void>;
  // How many times nobody was left to hear of it.
  deaf: () => number;
  told: Set<() => void>;
} => {
  const told = new Set<() => void>();
  let deaf = 0;
  Object.assign(window, {
    tucanoDesktop: {
      camera: true,
      onWindowClosed: (off: () => void) => {
        told.add(off);
        return () => {
          told.delete(off);
          deaf += told.size === 0 ? 1 : 0;
        };
      },
      windowClosed: closed,
    },
  });
  return {
    closeWindow: async () => {
      await settle(() => {
        for (const off of told) {
          off();
        }
      });
    },
    deaf: () => deaf,
    told,
  };
};

const KEPT_CALL =
  '{"callId":"call-sales","entry":"entry-0","camera":true,"microphone":true}';

// The page opened again, in the call it was in.
const reloaded = async (as = KEPT_CALL): Promise<void> => {
  opening.type = "reload";
  kept.set("tucano.inCall", as);
  await show(SALES, {
    calls: [callIn(SALES, [joined("ana"), joined("me")])],
  });
};

describe("the screens of a call", () => {
  beforeEach(() => {
    const at = document.createElement("div");
    at.id = "root";
    document.body.replaceChildren(at);
    root = createRoot(at);
    asked.length = 0;
    media.length = 0;
    devices.audio = undefined;
    devices.video = undefined;
    refuses = undefined;
    refusalWords = "";
    allowing = undefined;
    permitting = undefined;
    reaching = undefined;
    checking = undefined;
    locking = undefined;
    awake = 0;
    locks = 0;
    open = 0;
    reached = true;
    validate = 503;
    opening.type = "navigate";
    kept.clear();
  });
  afterEach(async () => {
    await settle(() => {
      void leaveCall();
      root.unmount();
    });
    for (const { id } of store.getState().toasts) {
      store.dismissToast(id);
    }
    setServed({});
  });

  it("offers a call only where the server has somewhere for it to go", async () => {
    await show(PAIR);
    expect(named("Call")).toBeDefined();
    await show(PAIR, { methods: [] });
    expect(named("Call")).toBeUndefined();
    await show({ ...SALES, archived: true });
    expect(named("Meet")).toBeUndefined();
  });

  it("offers a call to an agent only where agents have a voice", async () => {
    await show(LIAS);
    expect(named("Call")).toBeUndefined();
    await show(LIAS, { voice: true });
    expect(named("Call")).toBeDefined();
    await show(LIAS, { agent: { ...LIA, archived: true }, voice: true });
    expect(named("Call")).toBeUndefined();
    await show(LIAS, { service: "unavailable", voice: true });
    expect(named("Call")).toBeUndefined();
    await show(LIAS, { paused: true, voice: true });
    expect(named("Call")).toBeUndefined();
  });

  it("says who hears them before they call an agent, and shows it no camera", async () => {
    kept.set("tucano.call", '{"camera":true,"microphone":true}');
    await show(LIAS, { voice: true });
    await click("Call");
    expect(words()).toContain("Call with Lia");
    expect(words()).toContain("Your voice is transcribed by Deepgram");
    expect(named("Turn the camera off")).toBeUndefined();
    expect(open).toBe(1);
    await click("Call");
    expect(asked).toContainEqual(["startCall", { conversationId: "lias" }]);
    expect(wanted).toStrictEqual({ camera: false, microphone: true });
    // The next call with people starts as the last one did.
    expect(kept.get("tucano.call")).toContain('"camera":true');
    expect(named("Turn the camera on")).toBeUndefined();
    await click("Hang up");
    expect(asked.at(-1)?.[0]).toBe("leaveCall");
  });

  it("tells what the agent in the call is doing", async () => {
    await talk();
    const mine = { muted: false, speaking: false, unheard: false };
    const seats = new Map([["me", mine]]);
    const said = (news: Partial<MediaNews>): string => {
      act(() => {
        hear({ seats, ...news });
      });
      return lastSeat();
    };
    expect(said(doing("listening"))).toBe("LiaListening");
    expect(said(doing("thinking"))).toBe("LiaThinking");
    expect(said(doing("speaking"))).toBe("LiaSpeaking");
    expect(said(doing("working"))).toBe("LiaWorking on it");
    const muted = new Map([["me", { ...mine, muted: true }]]);
    expect(said({ ...doing("listening"), seats: muted })).toBe(
      "LiaYour microphone is off"
    );
    // Off, it keeps nobody from seeing what the agent does.
    expect(said({ ...doing("thinking"), seats: muted })).toBe("LiaThinking");
    expect(said({ ...doing("speaking"), seats: muted })).toBe("LiaSpeaking");
    expect(said({ ...doing("working"), seats: muted })).toBe(
      "LiaWorking on it"
    );
    // Without a line, this page knows nothing of what the agent does.
    expect(said({ ...doing("listening"), line: "retrying" })).toBe("Lia");
    expect(said(doing("listening"))).toBe("LiaListening");
    // It isn't being alone: the agent is there.
    expect(words()).not.toContain("Only you are here");
  });

  it("says that the agent never came, or is gone", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await talk();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      expect(lastSeat()).toBe("LiaConnecting…");
      pass(8000);
      act(() => {
        hear(doing("listening"));
      });
      expect(lastSeat()).not.toContain("Connecting");
      // It came, so this is another wait, as long as the first.
      act(() => {
        hear({});
      });
      pass(9999);
      expect(lastSeat()).toBe("LiaConnecting…");
      pass(1);
      expect(lastSeat()).toBe("LiaThe agent isn't in the call");
      act(() => {
        hear({ line: "retrying" });
      });
      expect(lastSeat()).toBe("Lia");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows on another device the call they have with an agent", async () => {
    await show(LIAS, {
      calls: [callIn(LIAS, [joined("me")], "me")],
      voice: true,
    });
    expect(words()).toContain("You are in it from another tab or device.");
    expect(named("Call")).toBeUndefined();
    await click("Join here");
    expect(words()).toContain("Your voice is transcribed by Deepgram");
    expect(named("Turn the camera on")).toBeUndefined();
    answers.joinCall = () => ({
      ...callIn(LIAS, [joined("me")], "me"),
      entry: "entry-2",
    });
    await click("Join");
    expect(asked).toContainEqual(["joinCall", { callId: "call-lias" }]);
    expect(words()).not.toContain("You are in it from another");
    expect(named("Hang up")).toBeDefined();
  });

  it("calls the other person, heard and not seen, and says who is being called", async () => {
    await enter(PAIR);
    expect(asked).toContainEqual(["startCall", { conversationId: "pair" }]);
    expect(media).toStrictEqual([
      "open /calls/call-pair/entry-1",
      "microphone on",
    ]);
    expect(words()).toContain("Calling Ana Prado…");
    await click("Leave the call");
    expect(asked.at(-1)).toStrictEqual([
      "leaveCall",
      { callId: "call-pair", entry: "entry-1" },
    ]);
    expect(media.at(-1)).toBe("leave");
    expect(words()).not.toContain("Calling");
  });

  it.each([
    ["declined", "Ana Prado declined the call."],
    ["missed", "Ana Prado didn't answer."],
    ["over", "The call is over."],
  ] as const)("says once that a call ended %s", async (why, said) => {
    await enter(PAIR);
    await heard({
      callId: "call-pair",
      conversationId: "pair",
      type: "call_ended",
      why,
    });
    expect(words()).toContain(said);
    expect(named("Leave the call")).toBeUndefined();
    expect(media.at(-1)).toBe("leave");
    for (const { id } of store.getState().toasts) {
      store.dismissToast(id);
    }
    await show(SALES);
    expect(words()).not.toContain(said);
    // The server already knows.
    expect(methods()).toStrictEqual(["startCall"]);
  });

  it("rings on any page, and answers with the camera off however it was last", async () => {
    kept.set("tucano.call", '{"camera":true,"microphone":false}');
    await show(SALES);
    answers.joinCall = answersPair;
    await under(callIn(PAIR, [joined("ana"), rung("me")]));
    expect(words()).toContain("Ana Prado is calling you");
    await click("Answer");
    await under(callIn(PAIR, [joined("ana"), joined("me")]));
    expect(words()).not.toContain("is calling you");
    expect(asked).toContainEqual(["joinCall", { callId: "call-pair" }]);
    expect(media).toStrictEqual([
      "open /calls/call-pair/entry-2",
      "microphone on",
    ]);
  });

  it("declines without entering, and stops ringing when the call ends", async () => {
    await show(PAIR);
    await under(callIn(PAIR, [joined("ana"), rung("me")]));
    // The card is for whoever isn't being called.
    expect(words()).not.toContain("Call under way");
    await click("Decline");
    expect(methods()).toStrictEqual(["declineCall"]);
    await heard({
      callId: "call-pair",
      conversationId: "pair",
      type: "call_ended",
      why: "declined",
    });
    expect(words()).not.toContain("is calling you");
    // Not a word to whoever wasn't in it.
    expect(words()).not.toContain("declined");
    expect(media).toStrictEqual([]);
  });

  it("shows a channel's call on a card, without ringing", async () => {
    await show(SALES, { calls: [callIn(SALES, [joined("ana")])] });
    expect(words()).toContain("Call under way");
    expect(words()).toContain("Ana Prado");
    expect(words()).not.toContain("is calling you");
    expect(named("Meet")).toBeUndefined();
    await click("Join");
    await click("Join");
    expect(methods()).toStrictEqual(["joinCall"]);
  });

  it("keeps the preview open with the server's own words when it refuses", async () => {
    await show(SALES);
    answers.startCall = () => {
      throw new Error("Calls are not available right now.");
    };
    await click("Meet");
    await click("Start");
    expect(words()).toContain("Calls are not available right now.");
    expect(named("Leave the call")).toBeUndefined();
    expect(media).toStrictEqual([]);
  });

  it.each([
    ["NotAllowedError", "The browser blocked the microphone."],
    ["NotFoundError", "No microphone was found on this device."],
    ["NotReadableError", "The microphone didn't open."],
  ])("lets in whoever has no microphone (%s)", async (refusal, said) => {
    devices.audio = refusal;
    await show(SALES);
    await click("Meet");
    expect(words()).toContain(said);
    await click("Start");
    expect(named("Leave the call")).toBeDefined();
    expect(media).toStrictEqual(["open /calls/call-sales/entry-1"]);
  });

  it("says what is wrong with a camera turned on during the call, and stays", async () => {
    await enter(SALES);
    refuses = "NotReadableError";
    await click("Turn the camera on");
    expect(words()).toContain("The camera didn't open.");
    // The device is fine: it's wanted again when they come back in.
    refuses = "NetworkError";
    await click("Turn the camera on");
    expect(words()).toContain("The camera didn't reach the call.");
    expect(kept.get("tucano.inCall")).toContain('"camera":true');
    refuses = undefined;
    await click("Turn the camera on");
    expect(words()).not.toContain("The camera didn't");
    expect(named("Leave the call")).toBeDefined();
  });

  it("offers no camera in an app from before it, and says where there is one", async () => {
    Object.assign(window, { tucanoDesktop: {} });
    kept.set("tucano.call", '{"camera":true,"microphone":true}');
    try {
      await show(SALES);
      await click("Meet");
      expect(words()).toContain("This version of the app has no camera.");
      expect(named("Turn the camera on")?.disabled).toBeTruthy();
    } finally {
      Reflect.deleteProperty(window, "tucanoDesktop");
    }
  });

  it("offers the camera in an app that gives it, and says who refused it there", async () => {
    Object.assign(window, { tucanoDesktop: { camera: true } });
    try {
      await enter(SALES);
      refuses = "NotAllowedError";
      await click("Turn the camera on");
      expect(words()).toContain("The app has no permission to use the camera.");
      expect(words()).not.toContain("The browser blocked");
    } finally {
      Reflect.deleteProperty(window, "tucanoDesktop");
    }
  });

  it("offers to share the screen only where that can be done", async () => {
    await enter(SALES);
    // As on a phone.
    expect(named("Share your screen")).toBeUndefined();
    showsScreens(true);
    try {
      await enter(SALES);
      expect(named("Share your screen")?.disabled).toBeFalsy();
      Object.assign(window, { tucanoDesktop: { camera: true } });
      await enter(SALES);
      expect(named("Share your screen")).toBeUndefined();
      Object.assign(window, { tucanoDesktop: { camera: true, screen: true } });
      await enter(SALES);
      expect(named("Share your screen")).toBeDefined();
    } finally {
      showsScreens(false);
    }
  });

  it("turns the camera off with the app's window, before the call and in it, and says nothing went wrong", async () => {
    const { closeWindow, told } = inAppWindow();
    try {
      await show(SALES);
      await click("Meet");
      await click("Turn the camera on");
      expect(open).toBe(2);
      // Nobody is in a call yet: the microphone goes off too.
      await closeWindow();
      expect(open).toBe(0);
      expect(named("Unmute the microphone")).toBeDefined();
      await click("Turn the camera on");
      await click("Start");
      expect(media.at(-1)).toBe("camera on");
      await closeWindow();
      expect(media.at(-1)).toBe("camera off");
      expect(named("Turn the camera on")).toBeDefined();
      expect(kept.get("tucano.inCall")).toContain('"camera":false');
      expect(words()).not.toContain("The camera didn't");
      await click("Leave the call");
      expect(told.size).toBe(0);
    } finally {
      Reflect.deleteProperty(window, "tucanoDesktop");
    }
  });

  it("says why the screen couldn't be shared, and nothing to whoever chose not to", async () => {
    showsScreens(true);
    try {
      await enter(SALES);
      const denied = "Permission denied";
      await expect(
        shareTrouble("NotAllowedError", denied)
      ).resolves.toBeUndefined();
      await expect(
        shareTrouble("NotAllowedError", `${denied} by system`)
      ).resolves.toContain("doesn't let the browser show the screen");
      await expect(shareTrouble("NotFoundError")).resolves.toContain(
        "doesn't let the browser show the screen"
      );
      await expect(shareTrouble("NotReadableError")).resolves.toContain(
        "couldn't be shared"
      );
      await expect(shareTrouble("NetworkError")).resolves.toContain(
        "didn't reach the call"
      );
      await expect(
        shareTrouble("NotAllowedError", denied)
      ).resolves.toBeUndefined();
      expect(named("Leave the call")).toBeDefined();
    } finally {
      showsScreens(false);
    }
  });

  it("tells whoever shares their screen, who can stop there, and doesn't share it again by itself", async () => {
    showsScreens(true);
    try {
      await enter(SALES);
      await click("Share your screen");
      const own = {
        muted: false,
        screen: PICTURE,
        speaking: false,
        unheard: false,
      };
      await settle(() => {
        hear({ seats: new Map([["me", own]]) });
      });
      expect(words()).toContain("You are sharing your screen.");
      // Shown to them too, it would hold itself, over and over.
      expect(document.querySelector(".call-screen")).toBeNull();
      expect(named("Stop sharing your screen")).toBeDefined();
      expect(kept.get("tucano.inCall")).not.toContain("screen");
      await click("Stop");
      expect(media.slice(-2)).toStrictEqual(["screen on", "screen off"]);
      await settle(() => {
        hear({});
      });
      expect(words()).not.toContain("You are sharing your screen.");
    } finally {
      showsScreens(false);
    }
  });

  it("shows someone else's screen, says whose it is, and marks who shares", async () => {
    await enter(SALES);
    await under(callIn(SALES, [joined("me"), joined("ana")]));
    const seat = { muted: false, speaking: false, unheard: false };
    const shares = new Map([["ana", { ...seat, screen: PICTURE }]]);
    await settle(() => {
      hear({ seats: shares, shown: "ana" });
    });
    expect(document.querySelector(".call-screen")?.textContent).toBe(
      "Ana Prado is sharing their screen"
    );
    expect(lastSeat()).toContain("Sharing the screen:Ana Prado");
    await settle(() => {
      hear({ seats: new Map([["ana", seat]]) });
    });
    expect(document.querySelector(".call-screen")).toBeNull();
    expect(lastSeat()).not.toContain("Sharing");
    // The line gone, nothing of it stays on screen.
    await settle(() => {
      hear({ seats: shares, shown: "ana" });
    });
    await settle(() => {
      hear({ line: "lost" });
    });
    expect(document.querySelector(".call-screen")).toBeNull();
  });

  it("leaves the camera off when the app's window closes while the call still connects", async () => {
    const { closeWindow } = inAppWindow();
    try {
      const held = latch();
      reaching = held.opened;
      await show(SALES);
      await click("Meet");
      await click("Turn the camera on");
      await click("Start");
      expect(media.at(-1)).toContain("open");
      await closeWindow();
      await settle(held.open);
      expect(media).toContain("microphone on");
      expect(media).not.toContain("camera on");
    } finally {
      Reflect.deleteProperty(window, "tucanoDesktop");
    }
  });

  it("leaves the camera off when the app's window closes while the microphone waits to be allowed", async () => {
    const { closeWindow } = inAppWindow();
    try {
      const held = latch();
      allowing = held.opened;
      await show(SALES);
      await click("Meet");
      await click("Turn the camera on");
      await click("Start");
      expect(media.at(-1)).toBe("microphone on");
      await closeWindow();
      await settle(held.open);
      expect(media).not.toContain("camera on");
      expect(named("Turn the camera on")).toBeDefined();
    } finally {
      Reflect.deleteProperty(window, "tucanoDesktop");
    }
  });

  it.each(["NotReadableError", "NotFoundError"])(
    "says nothing of a camera that was opening as the app's window closed (%s)",
    async (refusal) => {
      const { closeWindow } = inAppWindow();
      try {
        await enter(SALES);
        const held = latch();
        allowing = held.opened;
        refuses = refusal;
        await click("Turn the camera on");
        await closeWindow();
        await settle(held.open);
        expect(media.slice(-2)).toStrictEqual(["camera on", "camera off"]);
        expect(named("Turn the camera on")).toBeDefined();
        expect(document.querySelector(".call-trouble")).toBeNull();
      } finally {
        Reflect.deleteProperty(window, "tucanoDesktop");
      }
    }
  );

  it.each([
    [
      "closed as the page opened again",
      async () => await Promise.resolve(true),
    ],
    [
      "may have, and the app doesn't say",
      async () => await Promise.reject(new Error("No handler registered")),
    ],
    [
      "may have, and the app says neither yes nor no",
      async () => await Promise.resolve("no"),
    ],
  ])(
    "comes back with the camera off when the app's window %s",
    async (_what, closed) => {
      inAppWindow(closed);
      try {
        await reloaded();
        expect(media).toContain("microphone on");
        expect(media).not.toContain("camera on");
        expect(kept.get("tucano.inCall")).toContain('"camera":false');
      } finally {
        Reflect.deleteProperty(window, "tucanoDesktop");
      }
    }
  );

  it("comes back, with the camera off, when the app never says whether its window closed", async () => {
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ["setTimeout", "clearTimeout"],
    });
    const never = latch();
    inAppWindow(async () => {
      await never.opened;
    });
    try {
      await reloaded();
      expect(methods()).toStrictEqual([]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      await settle();
      expect(methods()).toStrictEqual(["joinCall"]);
      expect(media).toContain("microphone on");
      expect(media).not.toContain("camera on");
      expect(kept.get("tucano.inCall")).toContain('"camera":false');
    } finally {
      vi.useRealTimers();
      Reflect.deleteProperty(window, "tucanoDesktop");
    }
  });

  it("comes back with the camera off in an app that can't say whether its window closed", async () => {
    Object.assign(window, { tucanoDesktop: { camera: true } });
    try {
      await reloaded();
      expect(media).toContain("microphone on");
      expect(media).not.toContain("camera on");
    } finally {
      Reflect.deleteProperty(window, "tucanoDesktop");
    }
  });

  it("comes back with the camera on when the app's window never closed since", async () => {
    const closed = vi.fn<() => Promise<unknown>>().mockResolvedValue(false);
    inAppWindow(closed);
    try {
      await reloaded();
      expect(media).toContain("camera on");
      expect(closed).toHaveBeenCalledOnce();
    } finally {
      Reflect.deleteProperty(window, "tucanoDesktop");
    }
  });

  it("asks nothing of the app's window to come back without the camera, or to come in", async () => {
    const closed = vi.fn<() => Promise<unknown>>().mockResolvedValue(true);
    inAppWindow(closed);
    try {
      await reloaded(KEPT_CALL.replace("true", "false"));
      expect(media).toStrictEqual([
        "open /calls/call-sales/entry-1",
        "microphone on",
      ]);
      await click("Leave the call");
      media.length = 0;
      await show(PAIR);
      const entering = enterCall(
        { conversationId: "pair" },
        { camera: true, microphone: true }
      );
      await settle();
      await entering;
      expect(media).toContain("camera on");
      expect(closed).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, "tucanoDesktop");
    }
  });

  it("hears the app's window at every moment from coming in or back until it leaves", async () => {
    const { deaf } = inAppWindow();
    try {
      await show(SALES);
      const entering = enterCall(
        { conversationId: "sales" },
        { camera: true, microphone: true }
      );
      await settle();
      await entering;
      expect(media).toContain("camera on");
      expect(deaf()).toBe(0);
      await click("Leave the call");
      expect(deaf()).toBe(1);
      await reloaded();
      expect(media.at(-1)).toBe("camera on");
      expect(deaf()).toBe(1);
      await click("Leave the call");
      expect(deaf()).toBe(2);
    } finally {
      Reflect.deleteProperty(window, "tucanoDesktop");
    }
  });

  it("waits for the app before it comes back, and hears the window close meanwhile", async () => {
    const answer = latch();
    const { closeWindow, told } = inAppWindow(async () => {
      await answer.opened;
      return false;
    });
    try {
      await reloaded();
      expect(methods()).toStrictEqual([]);
      await closeWindow();
      await settle(answer.open);
      expect(methods()).toStrictEqual(["joinCall"]);
      expect(media).toContain("microphone on");
      expect(media).not.toContain("camera on");
      await click("Leave the call");
      expect(told.size).toBe(0);
    } finally {
      Reflect.deleteProperty(window, "tucanoDesktop");
    }
  });

  it("comes in with the camera off when the app's window closes before the server answers", async () => {
    const { closeWindow, told } = inAppWindow();
    try {
      await show(SALES);
      const held = latch();
      answers.startCall = async () => {
        await held.opened;
        return { ...callIn(SALES, [joined("me")]), entry: "entry-1" };
      };
      await click("Meet");
      await click("Turn the camera on");
      await click("Start");
      await closeWindow();
      await settle(held.open);
      expect(media).toContain("microphone on");
      expect(media).not.toContain("camera on");
      expect(kept.get("tucano.inCall")).toContain('"camera":false');
      expect(named("Turn the camera on")).toBeDefined();
      await click("Leave the call");
      expect(told.size).toBe(0);
    } finally {
      Reflect.deleteProperty(window, "tucanoDesktop");
    }
  });

  it("comes back after a reload with the camera off when the app's window closes meanwhile", async () => {
    const { closeWindow, told } = inAppWindow();
    try {
      const held = latch();
      checking = held.opened;
      opening.type = "reload";
      kept.set(
        "tucano.inCall",
        '{"callId":"call-sales","entry":"entry-0","camera":true,"microphone":true}'
      );
      await show(SALES, {
        calls: [callIn(SALES, [joined("ana"), joined("me")])],
      });
      expect(methods()).toStrictEqual([]);
      await closeWindow();
      await settle(held.open);
      expect(methods()).toStrictEqual(["joinCall"]);
      expect(media).toContain("microphone on");
      expect(media).not.toContain("camera on");
      await click("Leave the call");
      expect(told.size).toBe(0);
    } finally {
      Reflect.deleteProperty(window, "tucanoDesktop");
    }
  });

  it("says that a page without HTTPS gets no microphone, whatever the browser says", async () => {
    Object.assign(window, { isSecureContext: false });
    refuses = "TypeError";
    try {
      await show(SALES);
      answers.joinCall = answersPair;
      await under(callIn(PAIR, [joined("ana"), rung("me")]));
      await click("Answer");
      expect(words()).toContain("only work over HTTPS");
    } finally {
      Object.assign(window, { isSecureContext: true });
    }
  });

  it("asks for a click when the browser holds the sound", async () => {
    await enter(SALES);
    await settle(() => {
      hear({ silent: true });
    });
    await click("Turn sound on");
    expect(media.at(-1)).toBe("play");
  });

  it("offers to join again when the media never opens", async () => {
    reached = false;
    await enter(SALES);
    expect(words()).toContain("The connection to the call dropped.");
    reached = true;
    await click("Join again");
    expect(asked.at(-1)).toStrictEqual(["joinCall", { callId: "call-sales" }]);
    expect(words()).not.toContain("dropped");
  });

  it("tells being taken over by another tab from losing the line", async () => {
    await enter(SALES);
    validate = 403;
    await settle(() => {
      hear({ line: "lost" });
    });
    expect(words()).toContain("You joined this call from another tab");
    await click("Close");
    expect(words()).not.toContain("You joined this call");
  });

  it("doesn't take the call back by itself from where the person went", async () => {
    const calls = [callIn(SALES, [joined("ana"), joined("me")])];
    await enter(SALES);
    const before = kept.get("tucano.inCall") ?? "";
    expect(before).toContain("entry-1");
    validate = 403;
    await settle(() => {
      hear({ line: "lost" });
    });
    asked.length = 0;
    opening.type = "reload";
    await show(SALES, { calls });
    expect(methods()).toStrictEqual([]);
    // Reloaded before it noticed: the server still knows.
    kept.set("tucano.inCall", before);
    await show(SALES, { calls });
    expect(methods()).toStrictEqual([]);
  });

  it("takes out whoever the server took out, whether by the call or the conversation", async () => {
    await enter(SALES);
    await under(callIn(SALES, [joined("ana")]));
    expect(words()).toContain("You are no longer in the call.");
    expect(media.at(-1)).toBe("leave");
    media.length = 0;
    await enter(SALES);
    await heard({ id: "sales", type: "conversation_removed" });
    expect(named("Leave the call")).toBeUndefined();
    expect(media.at(-1)).toBe("leave");
  });

  it("comes back as it was after a reload, and only after one", async () => {
    const calls = [callIn(SALES, [joined("ana"), joined("me")])];
    const before =
      '{"callId":"call-sales","entry":"entry-0","camera":true,"microphone":false}';
    kept.set("tucano.inCall", before);
    await show(SALES, { calls });
    // A copy of the tab, or the same one gone elsewhere and back.
    expect(methods()).toStrictEqual([]);
    expect(words()).toContain("You are in it from another tab or device.");

    opening.type = "reload";
    kept.set("tucano.inCall", before);
    await show(SALES, { calls });
    expect(methods()).toStrictEqual(["joinCall"]);
    expect(media).toStrictEqual([
      "open /calls/call-sales/entry-1",
      "camera on",
    ]);
  });

  it("leaves out, after a reload, whoever was taken out or left by another device", async () => {
    opening.type = "reload";
    kept.set(
      "tucano.inCall",
      '{"callId":"call-sales","entry":"entry-0","microphone":true}'
    );
    await show(SALES, { calls: [callIn(SALES, [joined("ana")])] });
    expect(methods()).toStrictEqual([]);
    expect(words()).toContain("Call under way");
  });

  it("says the call ended while the page was closed", async () => {
    opening.type = "reload";
    kept.set(
      "tucano.inCall",
      '{"callId":"gone","entry":"entry-0","microphone":true}'
    );
    await show(SALES);
    expect(words()).toContain("The call is over.");
    expect(methods()).toStrictEqual([]);
  });

  it("leaves the call they were in once they are in the other", async () => {
    await enter(SALES);
    const first = hear;
    asked.length = 0;
    answers.joinCall = answersPair;
    await under(callIn(PAIR, [joined("ana"), rung("me")]));
    await click("Answer");
    expect(asked).toStrictEqual([
      ["joinCall", { callId: "call-pair" }],
      ["leaveCall", { callId: "call-sales", entry: "entry-1" }],
    ]);
    expect(media.slice(-3)).toStrictEqual([
      "leave",
      "open /calls/call-pair/entry-2",
      "microphone on",
    ]);
    // What the first one still says is no longer heard.
    await settle(() => {
      first({ line: "lost" });
    });
    expect(words()).not.toContain("dropped");
    expect(named("Leave the call")).toBeDefined();
  });

  it("stays in the call they are in when the other one is over", async () => {
    await enter(SALES);
    answers.joinCall = () => {
      throw new Error("This call is over.");
    };
    await under(callIn(PAIR, [joined("ana"), rung("me")]));
    await click("Answer");
    expect(words()).toContain("This call is over.");
    expect(named("Leave the call")).toBeDefined();
    expect(methods()).not.toContain("leaveCall");
    expect(media).not.toContain("leave");
  });

  it("stays out when they leave while it is coming back", async () => {
    await enter(SALES);
    await settle(() => {
      hear({ line: "lost" });
    });
    media.length = 0;
    const held = latch();
    answers.joinCall = async () => {
      await held.opened;
      return { ...callIn(SALES, [joined("me")]), entry: "entry-2" };
    };
    await click("Join again");
    await click("Leave the call");
    await settle(held.open);
    expect(asked.at(-1)).toStrictEqual([
      "leaveCall",
      { callId: "call-sales", entry: "entry-2" },
    ]);
    expect(named("Leave the call")).toBeUndefined();
    expect(media).toStrictEqual([]);
  });

  it("stays out when they leave before the server is asked to let them back", async () => {
    await enter(SALES);
    await settle(() => {
      hear({ line: "lost" });
    });
    const held = latch();
    // Another way in, given up while the server takes its time.
    answers.startCall = async () => {
      await held.opened;
      return { ...callIn(PAIR, [joined("me")]), entry: "entry-9" };
    };
    const given = new AbortController();
    const other = enterCall(
      { conversationId: "pair" },
      { camera: false, microphone: true },
      given.signal
    );
    await settle();
    given.abort();
    await click("Join again");
    await click("Leave the call");
    media.length = 0;
    await settle(held.open);
    await other;
    expect(named("Leave the call")).toBeUndefined();
    expect(media).toStrictEqual([]);
  });

  it("says why a device went off by itself, and wants again only one that works", async () => {
    await enter(SALES);
    await settle(() => {
      drop("microphone", "unsent");
    });
    expect(words()).toContain("The microphone didn't reach the call");
    expect(kept.get("tucano.inCall")).toContain('"microphone":true');
    await settle(() => {
      drop("microphone", "missing");
    });
    expect(words()).toContain("No microphone was found on this device.");
    expect(kept.get("tucano.inCall")).toContain('"microphone":false');
  });

  it("says once in a call that a muted microphone stays in use", async () => {
    await enter(SALES);
    const said = "goes on showing the microphone in use";
    const seat = { muted: false, speaking: false, unheard: false };
    await settle(() => {
      hear({ seats: new Map([["me", seat]]) });
    });
    expect(words()).not.toContain(said);
    await click("Mute the microphone");
    expect(words()).toContain(said);
    for (const { id } of store.getState().toasts) {
      store.dismissToast(id);
    }
    await settle();
    // Drawn again, as when the line is lost and back, it is the same call.
    await settle(() => {
      hear({ line: "lost" });
    });
    await click("Join again");
    await settle(() => {
      hear({ seats: new Map([["me", seat]]) });
    });
    await click("Mute the microphone");
    expect(words()).not.toContain(said);
  });

  it("says nothing of the microphone to whoever left as they muted it", async () => {
    await show(PAIR);
    answers.joinCall = answersPair;
    await under(callIn(PAIR, [joined("ana"), rung("me")]));
    await click("Answer");
    await under(callIn(PAIR, [joined("ana"), joined("me")]));
    await settle(() => {
      const seat = { muted: false, speaking: false, unheard: false };
      hear({ seats: new Map([["me", seat]]) });
    });
    const held = latch();
    allowing = held.opened;
    await click("Mute the microphone");
    await click("Leave the call");
    await settle(held.open);
    expect(words()).not.toContain("microphone in use");
  });

  it("keeps the screen on while in the call, and never after", async () => {
    await enter(SALES);
    expect(locks).toBe(1);
    // The browser took it back as the page went out of sight.
    locks = 0;
    const back = (): void => {
      document.dispatchEvent(new window.Event("visibilitychange"));
    };
    Object.assign(document, { hidden: true });
    await settle(back);
    expect(awake).toBe(1);
    Object.assign(document, { hidden: false });
    await settle(back);
    expect(locks).toBe(1);
    // Off the call without having left it, there is nothing to stay on for.
    locks = 2;
    await settle(() => {
      hear({ line: "lost" });
    });
    expect(locks).toBe(0);
    const held = latch();
    locking = held.opened;
    await click("Join again");
    await click("Leave the call");
    await settle(held.open);
    expect(locks).toBe(0);
    awake = 0;
    await settle(back);
    expect(awake).toBe(0);
  });

  it("takes the keyboard's place only when nothing else has it", async () => {
    const writing = document.createElement("textarea");
    let at: Element = writing;
    Object.defineProperty(document, "activeElement", {
      configurable: true,
      get: () => at,
    });
    const focus = vi.spyOn(window.HTMLElement.prototype, "focus");
    const taken = () =>
      focus.mock.contexts.filter(
        (one) => one === document.querySelector(".call-stage")
      ).length;
    try {
      await enter(SALES);
      await settle(() => {
        hear({ line: "lost" });
      });
      expect(taken()).toBe(0);
      // The button they used went with the call's buttons.
      at = document.body;
      await click("Join again");
      await settle(() => {
        hear({ line: "on" });
      });
      expect(taken()).toBe(1);
    } finally {
      focus.mockRestore();
      Reflect.deleteProperty(document, "activeElement");
    }
  });

  it("tells whoever doesn't see it who came in, who left and who speaks", async () => {
    const news = (): string =>
      [...document.querySelectorAll(".call-stage .sr-only[role=status]")]
        .map((one) => one.textContent)
        .join("|");
    await enter(SALES);
    expect(news()).toBe("");
    await under(callIn(SALES, [joined("me"), joined("ana")]));
    expect(news()).toBe("Ana Prado joined the call.");
    const seat = { muted: false, speaking: false, unheard: false };
    await settle(() => {
      hear({ seats: new Map([["ana", { ...seat, speaking: true }]]) });
    });
    const ana = [...document.querySelectorAll(".call-seat")].at(-1);
    expect(ana?.textContent).toContain("Speaking:Ana Prado");
    await settle(() => {
      const after = { ...seat, muted: true, speaking: true };
      hear({ seats: new Map([["ana", after]]) });
    });
    expect(ana?.textContent).not.toContain("Speaking");
    await settle(() => {
      hear({ seats: new Map([["ana", seat]]) });
    });
    expect(ana?.textContent).not.toContain("Speaking");
    await under(callIn(SALES, [joined("me")]));
    expect(news()).toBe("Ana Prado left the call.");
    // Being called isn't being in it.
    await under(callIn(SALES, [joined("me"), rung("ana")]));
    expect(news()).toBe("Ana Prado left the call.");
  });

  it("doesn't tell whoever comes in of who was there before them", async () => {
    await show(PAIR);
    answers.joinCall = answersPair;
    await under(callIn(PAIR, [joined("ana"), rung("me")]));
    await click("Answer");
    await under(callIn(PAIR, [joined("ana"), joined("me")]));
    expect(words()).not.toContain("joined the call");
  });

  it("keeps the preview opened after a cancelled one", async () => {
    await show(SALES);
    const held = latch();
    answers.startCall = async () => {
      await held.opened;
      return { ...callIn(SALES, [joined("me")]), entry: "entry-1" };
    };
    await click("Meet");
    await click("Start");
    await click("Cancel");
    await click("Meet");
    await settle(held.open);
    expect(named("Start")).toBeDefined();
  });

  it("leaves off a camera turned off while the microphone waited to be allowed", async () => {
    const held = latch();
    allowing = held.opened;
    kept.set("tucano.call", '{"camera":true,"microphone":true}');
    await enter(SALES);
    allowing = undefined;
    await click("Turn the camera on");
    await settle(() => {
      hear({
        seats: new Map([
          [
            "me",
            {
              muted: true,
              picture: PICTURE,
              speaking: false,
              unheard: false,
            },
          ],
        ]),
      });
    });
    await click("Turn the camera off");
    await settle(held.open);
    expect(media.at(-1)).toBe("camera off");
  });

  it("lets them mute while the camera takes its time", async () => {
    await enter(SALES);
    const held = latch();
    allowing = held.opened;
    await click("Turn the camera on");
    expect(named("Turn the camera on")?.disabled).toBeTruthy();
    expect(named("Unmute the microphone")?.disabled).toBeFalsy();
    await settle(held.open);
    expect(named("Turn the camera on")?.disabled).toBeFalsy();
  });

  it("never turns on in one call the camera chosen for another", async () => {
    let allow = noop;
    allowing = new Promise((resolve) => {
      allow = resolve;
    });
    kept.set("tucano.call", '{"camera":true,"microphone":true}');
    await enter(SALES);
    answers.joinCall = answersPair;
    await under(callIn(PAIR, [joined("ana"), rung("me")]));
    await click("Answer");
    await settle(allow);
    expect(media).toContain("open /calls/call-pair/entry-2");
    expect(media).not.toContain("camera on");
  });

  it("calls nobody when the preview is closed before the server answers", async () => {
    await show(PAIR);
    let answer = noop;
    const started = answers.startCall;
    answers.startCall = async () => {
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
      return (await started?.()) ?? answersPair();
    };
    await click("Call");
    await click("Call");
    await click("Cancel");
    await settle(answer);
    expect(asked.at(-1)).toStrictEqual([
      "leaveCall",
      { callId: "call-pair", entry: "entry-1" },
    ]);
    expect(named("Leave the call")).toBeUndefined();
    expect(media).toStrictEqual([]);
  });

  it("lets go of the devices of a preview, and enters with the chosen ones", async () => {
    kept.set(
      "tucano.call",
      '{"camera":true,"cameraId":"cam-2","microphone":true,"microphoneId":"mic-2"}'
    );
    await show(SALES);
    await click("Meet");
    expect(open).toBe(2);
    await click("Cancel");
    expect(open).toBe(0);
    await click("Meet");
    await click("Start");
    expect(open).toBe(0);
    expect(wanted).toMatchObject({ cameraId: "cam-2", microphoneId: "mic-2" });
  });

  it("lets go of every device, the call and what was written once this device is signed out", async () => {
    closeWithAccess(root);
    await enter(PAIR);
    await show(SALES);
    kept.set("tucano.call", '{"camera":true,"microphone":true}');
    await click("Meet");
    expect(open).toBe(2);
    keepProposalDraft("p1", { typed: { title: "Call Ana" } });
    expect(proposalDraft("p1")).not.toStrictEqual({});
    media.length = 0;
    await signOut();
    expect(document.body.textContent).toContain("signed out");
    expect(open).toBe(0);
    expect(media).toStrictEqual(["leave"]);
    expect(proposalDraft("p1")).toStrictEqual({});
  });

  it("enters no call the server answers for once this device is signed out", async () => {
    closeWithAccess(root);
    await show(SALES);
    const held = latch();
    answers.startCall = async () => {
      await held.opened;
      return { ...callIn(SALES, [joined("me")]), entry: "entry-1" };
    };
    // Not from the preview, which gives up as it closes: from a ring, or alone.
    const entering = enterCall(
      { conversationId: "sales" },
      { camera: false, microphone: true }
    );
    await settle();
    await signOut();
    await settle(held.open);
    await entering;
    expect(media).toStrictEqual([]);
    expect(kept.get("tucano.inCall")).toBeUndefined();
    expect(asked.at(-1)).toStrictEqual([
      "leaveCall",
      { callId: "call-sales", entry: "entry-1" },
    ]);
  });

  it("doesn't come back after a reload that ends signed out", async () => {
    closeWithAccess(root);
    opening.type = "reload";
    kept.set(
      "tucano.inCall",
      '{"callId":"call-sales","entry":"entry-0","microphone":true}'
    );
    const held = latch();
    checking = held.opened;
    await show(SALES, {
      calls: [callIn(SALES, [joined("ana"), joined("me")])],
    });
    await signOut();
    await settle(held.open);
    expect(methods()).toStrictEqual([]);
    expect(media).toStrictEqual([]);
  });

  it("doesn't come back when this device is signed out before the app answers for its window", async () => {
    closeWithAccess(root);
    const answer = latch();
    inAppWindow(async () => {
      await answer.opened;
      return false;
    });
    try {
      await reloaded();
      await signOut();
      await settle(answer.open);
      expect(methods()).toStrictEqual([]);
      expect(media).toStrictEqual([]);
    } finally {
      Reflect.deleteProperty(window, "tucanoDesktop");
    }
  });

  it("leaves the media that opens only after they left", async () => {
    const held = latch();
    reaching = held.opened;
    await enter(SALES);
    await click("Leave the call");
    expect(media).toStrictEqual(["open /calls/call-sales/entry-1"]);
    await settle(held.open);
    expect(media).toStrictEqual(["open /calls/call-sales/entry-1", "leave"]);
  });

  it("lets go of a device allowed only after its preview was closed", async () => {
    await show(SALES);
    const held = latch();
    permitting = held.opened;
    await click("Meet");
    await click("Cancel");
    await settle(held.open);
    expect(open).toBe(0);
  });

  it("leaves the call where it went, when this page is reloaded before it noticed", async () => {
    opening.type = "reload";
    validate = 403;
    kept.set(
      "tucano.inCall",
      '{"callId":"call-sales","entry":"entry-0","microphone":true}'
    );
    await show(SALES, {
      calls: [callIn(SALES, [joined("ana"), joined("me")])],
    });
    expect(methods()).toStrictEqual([]);
    expect(words()).toContain("You are in it from another tab or device.");
  });

  it("keeps the call at hand, and rings, while the first setup is open", async () => {
    await enter(SALES);
    await settle(() => {
      root.render(<App />);
    });
    expect(document.querySelector(".first-setup")).toBeNull();
    await settle(() => {
      store.putOffFirstSetup(false);
    });
    expect(document.querySelector(".first-setup")).not.toBeNull();
    // The microphone goes on: so does what turns it off.
    expect(media).not.toContain("leave");
    media.length = 0;
    await click("Unmute the microphone");
    expect(media).toStrictEqual(["microphone on"]);
    await under(callIn(PAIR, [joined("ana"), rung("me")]));
    expect(words()).toContain("Ana Prado is calling you");
    await click("Leave the call");
    expect(media.at(-1)).toBe("leave");
    expect(document.querySelector(".first-setup")).not.toBeNull();
  });

  it("tells who is still coming in, or never did, from who is heard", async () => {
    await enter(SALES);
    await under(callIn(SALES, [joined("me"), joined("ana")]));
    const mine = { muted: false, speaking: false, unheard: false };
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      act(() => {
        hear({ line: "retrying", seats: new Map([["me", mine]]) });
      });
      expect(lastSeat()).toBe("Ana Prado");
      act(() => {
        hear({ seats: new Map([["me", mine]]) });
      });
      expect(lastSeat()).toBe("Ana PradoConnecting…");
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(lastSeat()).toBe("Ana PradoNot connected");
      act(() => {
        hear({
          seats: new Map([
            ["me", mine],
            ["ana", { ...mine, unheard: true }],
          ]),
        });
      });
      expect(lastSeat()).toBe("Ana PradoNo sound");
      act(() => {
        hear({
          seats: new Map([
            ["me", mine],
            ["ana", mine],
          ]),
        });
      });
      expect(lastSeat()).toBe("Ana Prado");
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts the wait for someone from when they came in, not from each time it is drawn", async () => {
    await enter(SALES);
    await under(callIn(SALES, [joined("me"), joined("ana")]));
    const mine = { muted: false, speaking: false, unheard: false };
    const alone = new Map([["me", mine]]);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const said = (news: Partial<MediaNews>): string => {
        act(() => {
          hear(news);
        });
        return lastSeat();
      };
      expect(said({ seats: alone })).toBe("Ana PradoConnecting…");
      pass(7000);
      expect(said({ line: "retrying", seats: alone })).toBe("Ana Prado");
      expect(said({ seats: alone })).toBe("Ana PradoConnecting…");
      pass(3000);
      expect(lastSeat()).toBe("Ana PradoNot connected");
      expect(said({ line: "retrying", seats: alone })).toBe("Ana Prado");
      expect(said({ seats: alone })).toBe("Ana PradoNot connected");
      // She got there, and lost her line since: another wait.
      said({ seats: new Map([...alone, ["ana", mine]]) });
      expect(said({ seats: alone })).toBe("Ana PradoConnecting…");
      pass(10_000);
      expect(lastSeat()).toBe("Ana PradoNot connected");
      // As she did when she came in again.
      act(() => {
        const again = { id: "ana", joinedAt: 2 };
        const call = callIn(SALES, [joined("me"), again]);
        emit({ call, conversationId: "sales", type: "call" });
      });
      expect(lastSeat()).toBe("Ana PradoConnecting…");
      // Someone being called isn't on their way.
      act(() => {
        const call = callIn(SALES, [joined("me"), rung("ana")]);
        emit({ call, conversationId: "sales", type: "call" });
      });
      expect(lastSeat()).toBe("Calling Ana Prado…");
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes the preview of whoever answers a call instead", async () => {
    await show(SALES);
    await click("Meet");
    answers.joinCall = answersPair;
    await under(callIn(PAIR, [joined("ana"), rung("me")]));
    await click("Answer");
    expect(named("Start")).toBeUndefined();
    expect(open).toBe(0);
  });

  it("counts no message as read while the call covers the messages", async () => {
    await enter(SALES);
    await settle(() => {
      store.navigate({ id: "sales", kind: "conversation" });
    });
    expect(seen.at(-1)).toBe("sales");
    await click("Expand the call");
    expect(seen.at(-1)).toBeNull();
    await click("Shrink the call");
    expect(seen.at(-1)).toBe("sales");
    const read = ["markRead", { conversationId: "sales" }];
    expect(asked.at(-1)).toStrictEqual(read);
    // Nor by a page nobody is looking at.
    await click("Expand the call");
    asked.length = 0;
    Object.assign(document, { hidden: true });
    await click("Shrink the call");
    Object.assign(document, { hidden: false });
    expect(asked).not.toContainEqual(read);
  });
});
