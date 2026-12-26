// The call this page is in (docs/postgres-calls.md): coming in, staying,
// leaving, and coming back by itself when the page opens again after the server
// restarted. One at a time. It outlives the screens, so going to another
// conversation hangs up nothing.
import type { Call, EnteredCall } from "../../shared/calls";
import type { CoreEvent } from "../../shared/rpc";
import {
  closedSinceCamera,
  onCameraOff,
  readWants,
  screenTrouble,
  troubleOf,
} from "./call-devices";
import type { DeviceKind, SharedKind, Trouble, Wants } from "./call-devices";
import type { AgentDoing, Media, MediaNews, Seat } from "./call-media";
import { callIn, callNow, isIn, noCallIn, openedWithCalls } from "./calls";
import { call as rpc } from "./rpc";
import { watched } from "./watched";

export interface Mine {
  agents: ReadonlyMap<string, AgentDoing>;
  callId: string;
  conversationId: string;
  entry: string;
  // `elsewhere`: this person came in from another page or device since.
  line: "connecting" | "elsewhere" | MediaNews["line"];
  seats: ReadonlyMap<string, Seat>;
  // Whose screen to show, of the others.
  shown?: string | undefined;
  silent: boolean;
  trouble: Partial<Record<SharedKind, Trouble>>;
  wants: Wants;
}

// A conversation's call, started if there is none; or only this call.
export type Where = { callId: string } | { conversationId: string };

type CallEvent = CoreEvent & { type: "call" | "call_ended" };

const KEPT = "tucano.inCall";
const ASK_MS = 5000;

const mine = watched<Mine | undefined>(undefined);
export const useMine = mine.use;
export const mineNow = mine.get;

// The call this page was in is over for it, and why: `out` when only for this
// person. `because`: the server's own words for not letting it back in.
export type Over =
  | { because: string }
  | { personId: string; why: "declined" | "missed" }
  | { why: "out" | "over" };

const over = watched<Over | undefined>(undefined);
export const useOver = over.use;
export const toldOver = (): void => {
  over.set(undefined);
};

let media: Media | undefined;
// Stops hearing that the app turned the camera off.
let deaf: (() => void) | undefined;

// For this tab alone, and only while it is in the call: opened again by a
// reload, it comes back in.
function keep(now: Mine | undefined): void {
  try {
    if (now === undefined || now.line === "elsewhere") {
      sessionStorage.removeItem(KEPT);
    } else {
      const { callId, entry, wants } = now;
      sessionStorage.setItem(KEPT, JSON.stringify({ callId, entry, ...wants }));
    }
  } catch {
    // This browser keeps nothing for the page: a reload leaves the call.
  }
}

function change(entry: string, news: Partial<Mine>): void {
  const now = mine.get();
  if (now?.entry === entry) {
    mine.set({ ...now, ...news });
    if (news.wants !== undefined) {
      keep(mine.get());
    }
  }
}

function hangUp(): void {
  deaf?.();
  deaf = undefined;
  media?.leave();
  media = undefined;
  mine.set(undefined);
  keep(undefined);
}

const addressOf = ({ callId, entry }: Pick<Mine, "callId" | "entry">): URL =>
  new URL(`calls/${callId}/${entry}`, window.location.href);

// Asked once the media client gave up: the server refuses an entry that another
// one took the place of, and only that one.
async function whyLost(
  now: Pick<Mine, "callId" | "entry">
): Promise<"elsewhere" | "lost"> {
  try {
    const { status } = await fetch(`${addressOf(now).href}/rtc/v1/validate`, {
      signal: AbortSignal.timeout(ASK_MS),
    });
    return status === 403 ? "elsewhere" : "lost";
  } catch {
    return "lost";
  }
}

async function lost(entry: string): Promise<void> {
  const now = mine.get();
  if (now?.entry === entry) {
    media = undefined;
    change(entry, {
      agents: new Map(),
      line: "retrying",
      seats: new Map(),
      shown: undefined,
    });
    change(entry, { line: await whyLost(now) });
    keep(mine.get());
  }
}

// How a device is now, and what went wrong with it, which stays on screen.
function turned(
  entry: string,
  kind: SharedKind,
  on: boolean,
  trouble: Trouble | undefined
): void {
  const now = mine.get();
  if (now?.entry !== entry) {
    return;
  }
  const { [kind]: _before, ...rest } = now.trouble;
  change(entry, {
    trouble: trouble === undefined ? rest : { ...rest, [kind]: trouble },
    // Not reaching the call says nothing of the device: it is wanted still. The
    // screen isn't: nobody shows it again without choosing.
    ...(kind === "screen"
      ? {}
      : {
          wants: {
            ...now.wants,
            [kind]: on && (trouble === undefined || trouble === "unsent"),
          },
        }),
  });
}

async function turnIn(
  entry: string,
  line: Media,
  kind: DeviceKind,
  on: boolean
): Promise<void> {
  let trouble: Trouble | undefined;
  try {
    await line.turn(kind, on);
  } catch (error) {
    // Off, it hears and sees nothing, whatever LiveKit made of being told.
    trouble = on ? troubleOf(error) : undefined;
  }
  turned(entry, kind, on, trouble);
}

// The camera or the microphone, on or off.
export async function turn(kind: DeviceKind, on: boolean): Promise<void> {
  const now = mine.get();
  if (now !== undefined && media !== undefined) {
    await turnIn(now.entry, media, kind, on);
  }
}

// The person's screen, or one of their windows, chosen now.
export async function share(on: boolean): Promise<void> {
  const now = mine.get();
  if (now === undefined || media === undefined) {
    return;
  }
  let trouble: Trouble | undefined;
  try {
    await media.turn("screen", on);
  } catch (error) {
    trouble = on ? screenTrouble(error) : undefined;
  }
  turned(now.entry, "screen", on, trouble);
}

// Even before it is on: coming into a call, it may be about to, and one that is
// opening may fail for this alone. Off comes after, and takes that with it.
function cameraIsOff(): void {
  const now = mine.get();
  if (now !== undefined) {
    turned(now.entry, "camera", false, undefined);
    void turn("camera", false);
  }
}

// What they asked to come in with, until this page is in the call: with the
// camera off once the app turned it off, whatever they chose before.
function heeding(asked: Wants): { stop: () => void; wants: () => Wants } {
  let wants = asked;
  const stop = onCameraOff(() => {
    wants = { ...wants, camera: false };
  });
  return { stop, wants: () => wants };
}

async function connect({ callId, entry, wants }: Mine): Promise<void> {
  deaf?.();
  deaf = onCameraOff(cameraIsOff);
  const here = (): boolean => mine.get()?.entry === entry;
  let opened: Media;
  try {
    const { openMedia } = await import("./call-media");
    if (!here()) {
      return;
    }
    const { href } = addressOf({ callId, entry });
    opened = await openMedia(
      href,
      wants,
      (news) => {
        if (news.line === "lost") {
          void lost(entry);
        } else {
          change(entry, news);
        }
      },
      (kind, trouble) => {
        turned(entry, kind, true, trouble);
      }
    );
  } catch {
    await lost(entry);
    return;
  }
  if (!here()) {
    opened.leave();
    return;
  }
  media = opened;
  if (wants.microphone) {
    await turnIn(entry, opened, "microphone", true);
  }
  // The microphone may have waited for the person to allow it: since then they
  // may have changed their mind, or be in another call.
  if (here() && mine.get()?.wants.camera === true) {
    await turnIn(entry, opened, "camera", true);
  }
}

async function tellLeft({
  callId,
  entry,
}: Pick<Mine, "callId" | "entry">): Promise<void> {
  try {
    await rpc("leaveCall", { callId, entry });
  } catch {
    // Without a line, the server takes this page out by itself.
  }
}

async function come(
  where: Where,
  wants: () => Wants,
  // Any of them aborted, nobody is waiting to come in any more.
  given: readonly (AbortSignal | undefined)[],
  // The call this page was in when they asked.
  from: string | undefined
): Promise<void> {
  const gaveUp = (): boolean => given.some((one) => one?.aborted === true);
  if (gaveUp()) {
    return;
  }
  const entered: EnteredCall =
    "callId" in where
      ? await rpc("joinCall", where)
      : await rpc("startCall", where);
  const { conversationId, entry, id: callId } = entered;
  // They gave up, or left the call it was coming back to.
  if (gaveUp() || (from === callId && mine.get() === undefined)) {
    await tellLeft({ callId, entry });
    return;
  }
  // Left only now: refused, the person stays in the one they were in.
  const before = mine.get();
  hangUp();
  const now: Mine = {
    agents: new Map(),
    callId,
    conversationId,
    entry,
    line: "connecting",
    seats: new Map(),
    silent: false,
    trouble: {},
    wants: wants(),
  };
  mine.set(now);
  keep(now);
  void connect(now);
  if (before !== undefined && before.callId !== callId) {
    await tellLeft(before);
  }
}

// One at a time: the last one asked for is the one this page stays in. `given`:
// aborted, the person gave up before the server answered.
let coming: Promise<void> = Promise.resolve();
let open = new AbortController();
export async function enterCall(
  where: Where,
  wants: Wants,
  given?: AbortSignal
): Promise<void> {
  const before = coming;
  const from = mine.get()?.callId;
  const { signal } = open;
  const asked = heeding(wants);
  const work = (async () => {
    try {
      await before;
    } catch {
      // Whoever asked for that one was told.
    }
    try {
      await come(where, asked.wants, [given, signal], from);
    } finally {
      asked.stop();
    }
  })();
  coming = work;
  await work;
}

export async function leaveCall(): Promise<void> {
  const now = mine.get();
  hangUp();
  if (now !== undefined) {
    await tellLeft(now);
  }
}

// The page is over: out of the call, and of any it was still coming into.
export async function closeCalls(): Promise<void> {
  open.abort();
  open = new AbortController();
  await leaveCall();
}

// The browser held the sound until a click: this is it.
export async function playSound(): Promise<void> {
  await media?.play();
}

export function heardCall(e: CallEvent, you: string): void {
  const now = mine.get();
  if (e.type === "call") {
    callNow(e.call);
    if (now?.callId === e.call.id && !isIn(e.call, you)) {
      hangUp();
      over.set({ why: "out" });
    }
    return;
  }
  const other = callIn(e.conversationId)?.people.find((p) => p.id !== you);
  noCallIn(e.conversationId);
  if (now?.callId === e.callId) {
    hangUp();
    over.set(
      e.why === "over" || other === undefined
        ? { why: "over" }
        : { personId: other.id, why: e.why }
    );
  }
}

// The conversation is gone for this person, and its call with it.
export function lostConversation(conversationId: string): void {
  noCallIn(conversationId);
  if (mine.get()?.conversationId === conversationId) {
    hangUp();
    over.set({ why: "out" });
  }
}

// The call this tab was in when it was opened again. A copy of the tab has it
// too, and would take the place of the first.
function takeKept(): Pick<Mine, "callId" | "entry" | "wants"> | undefined {
  try {
    const text = sessionStorage.getItem(KEPT);
    sessionStorage.removeItem(KEPT);
    const wants = readWants(text);
    const said: unknown = JSON.parse(text ?? "{}");
    const [opening] = performance.getEntriesByType("navigation");
    const reloaded =
      opening instanceof PerformanceNavigationTiming &&
      opening.type === "reload";
    return reloaded &&
      wants !== undefined &&
      typeof said === "object" &&
      said !== null &&
      "callId" in said &&
      typeof said.callId === "string" &&
      "entry" in said &&
      typeof said.entry === "string"
      ? { callId: said.callId, entry: said.entry, wants }
      : undefined;
  } catch {
    return undefined;
  }
}

// The page opened, with these calls under way.
export async function openedCalls(
  calls: readonly Call[],
  you: string
): Promise<void> {
  openedWithCalls(calls);
  const { signal } = open;
  const kept = takeKept();
  if (kept === undefined) {
    return;
  }
  const { callId } = kept;
  const call = calls.find(({ id }) => id === callId);
  if (call === undefined) {
    over.set({ why: "over" });
    return;
  }
  // They may have left it by another device, or gone there before this page
  // noticed: the conversation's card says so, and coming in is theirs to ask.
  if (!isIn(call, you)) {
    return;
  }
  // Heard from before the question on: the window may close while it is asked.
  const asked = heeding(kept.wants);
  try {
    const off = kept.wants.camera && (await closedSinceCamera());
    if ((await whyLost(kept)) === "elsewhere" || mine.get() !== undefined) {
      return;
    }
    const wants = asked.wants();
    await enterCall(
      { callId },
      { ...wants, camera: wants.camera && !off },
      signal
    );
  } catch (error) {
    over.set(
      error instanceof Error ? { because: error.message } : { why: "over" }
    );
  } finally {
    asked.stop();
  }
}
