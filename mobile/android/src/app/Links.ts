import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Linking from 'expo-linking';
import { useSyncExternalStore } from 'react';
import { SignInReturn, SignInsUnderWay, type SignInEnd } from '../core/Connections';
import type { Look } from '../core/Preferences';

export type Appearance = Look;

const listeners = new Set<() => void>();
let arrived: string | null = null;
let appearance: Appearance = 'system';
let black = false;

function changed(): void {
  for (const l of [...listeners]) l();
}

/** What came from outside: a tucano://connect link (Home asks before pairing), and this phone's look. */
export const Links = {
  /** A link opened from outside the app (a message, the camera, a page): Home reads it and clears it. */
  get arrived(): string | null {
    return arrived;
  },
  set arrived(url: string | null) {
    if (url === arrived) return;
    arrived = url;
    changed();
  },

  /** Development only: a pairing link given at launch, paired without asking (Home). */
  debugPair: null as string | null,
  /** Development only: a problem to show, and a conversation (by title) whose notification is tapped. */
  debugProblem: null as string | null,
  debugNotify: null as string | null,

  /** The look on this phone: the account's theme, kept here for the next start (Você › Aparência). */
  get appearance(): Appearance {
    return appearance;
  },
  setAppearance(value: Appearance): void {
    if (value === appearance) return;
    appearance = value;
    changed();
    void AsyncStorage.setItem(APPEARANCE, value).catch(() => {});
  },

  /** What came of a sign-in's link (SignInReturn). Only a yes or a no of the server's own spends it. */
  signInAnswered(state: string, end: SignInEnd): void {
    if (end.kind === 'connected' || end.kind === 'refused') keep(state, 0);
  },

  /** This phone has the page of a sign-in on that server: its way back may open it (Home). */
  signInBegun(server: string): void {
    underWay = SignInsUnderWay.begun(underWay, server, Date.now());
    void AsyncStorage.setItem(UNDER_WAY, JSON.stringify(underWay)).catch(() => {});
  },
  signInUnderWay(server: string): boolean {
    return SignInsUnderWay.at(underWay, server, Date.now());
  },

  /** Dark is black on this phone, for a screen that saves by it. */
  get black(): boolean {
    return black;
  },
  setBlack(value: boolean): void {
    black = value;
    void AsyncStorage.setItem(BLACK, String(value)).catch(() => {});
  },

  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  /**
   * At start (MainActivity's onCreate and onNewIntent): the look kept from before, the link the app
   * was opened with and every one after. Returns the way to stop listening.
   */
  async start(): Promise<() => void> {
    try {
      const saved = await AsyncStorage.getItem(APPEARANCE);
      const kept = await AsyncStorage.getItem(BLACK);
      if (kept === null) Links.setBlack(saved === 'oled'); // before the account had a theme, black was one of this phone's looks
      else black = kept === 'true';
      if (saved === 'light' || saved === 'dark' || saved === 'oled' || saved === 'system') {
        appearance = saved;
        changed();
      }
    } catch {}
    backs = await backsKept();
    underWay = SignInsUnderWay.read(await AsyncStorage.getItem(UNDER_WAY).catch(() => null));
    const sub = Linking.addEventListener('url', ({ url }) => take(url));
    try {
      // Expo's, and not React Native's `getInitialURL`: that one goes by the intent the activity was made with, and a
      // link that comes while the system brings the app back (closed behind the browser) arrives after it.
      const first = Linking.getLinkingURL();
      Linking.clearInitialURL();
      if (first !== null && !spent(first)) take(first);
    } catch {}
    if (__DEV__) debugFromEnv();
    return () => sub.remove();
  },
};

const APPEARANCE = 'appearance';
const BLACK = 'appearance-black';

/**
 * The ways back from a service, by their state (never the code), and until when each may be tried. Opened from the
 * recents, the app gets again the link it was once opened with. One the server answered is let go, and so is one that
 * came 10 minutes ago, which is how long the server keeps a sign-in (docs/postgres-connectors.md). Any other may never
 * have reached the server: the app was closed, the network fell, or this phone wasn't connected to it then.
 */
const BACK = 'signIns:back';
const LASTS_MS = 10 * 60_000;
let backs: readonly (readonly [state: string, until: number])[] = [];
/** Where sign-ins were begun on this phone, and until when each may come back: the server's id, and nothing of the sign-in. */
const UNDER_WAY = 'signIns:underWay';
let underWay: SignInsUnderWay = {};
const heard = new Set<string>(); // since the app opened: on their way, or done

function keep(state: string, until: number): void {
  backs = [...backs.filter(([s]) => s !== state), [state, until] as const].slice(-20);
  void AsyncStorage.setItem(BACK, JSON.stringify(backs)).catch(() => {});
}

async function backsKept(): Promise<typeof backs> {
  try {
    const kept: unknown = JSON.parse((await AsyncStorage.getItem(BACK)) ?? '[]');
    if (!Array.isArray(kept)) return [];
    return kept.filter((x): x is [string, number] => Array.isArray(x) && typeof x[0] === 'string' && typeof x[1] === 'number');
  } catch {
    return [];
  }
}

/** The link the app was opened with has nothing left to do. */
function spent(url: string): boolean {
  const state = SignInReturn.parse(url)?.state;
  return state !== undefined && (heard.has(state) || backs.some(([s, until]) => s === state && Date.now() >= until));
}

function take(url: string): void {
  if (__DEV__ && debugFromLink(url)) return;
  const state = SignInReturn.parse(url)?.state;
  if (state !== undefined) {
    heard.add(state);
    if (!backs.some(([s]) => s === state)) keep(state, Date.now() + LASTS_MS);
  }
  Links.arrived = url;
}

/**
 * Development only (never in a release build): pairs, shows a problem or taps a notification from
 * a link given at launch, so the emulator can be tested without the camera
 * (adb shell am start -a android.intent.action.VIEW -d 'tucano://debug?pair=<link>&problem=…&notify=…').
 */
function debugFromLink(url: string): boolean {
  if (!/^tucano:\/\/debug\b/i.test(url)) return false;
  const { queryParams } = Linking.parse(url);
  const one = (v: unknown): string | null => (typeof v === 'string' ? v : Array.isArray(v) && typeof v[0] === 'string' ? v[0] : null);
  Links.debugPair = one(queryParams?.pair) ?? Links.debugPair;
  Links.debugProblem = one(queryParams?.problem) ?? Links.debugProblem;
  Links.debugNotify = one(queryParams?.notify) ?? Links.debugNotify;
  changed();
  return true;
}

/** The same, from the environment the dev server was started with (EXPO_PUBLIC_TUCANO_PAIR, _PROBLEM, _NOTIFY). */
function debugFromEnv(): void {
  const pair = process.env.EXPO_PUBLIC_TUCANO_PAIR;
  const problem = process.env.EXPO_PUBLIC_TUCANO_PROBLEM;
  const notify = process.env.EXPO_PUBLIC_TUCANO_NOTIFY;
  if (pair) Links.debugPair = pair;
  if (problem) Links.debugProblem = problem;
  if (notify) Links.debugNotify = notify;
  if (pair || problem || notify) changed();
}

/** The link that arrived, re-rendering when another does (Compose's read of Links.arrived). */
export function useArrived(): string | null {
  return useSyncExternalStore(Links.subscribe, () => arrived);
}

/** This phone's look, re-rendering when it changes (Compose's read of Links.appearance). */
export function useAppearance(): Appearance {
  return useSyncExternalStore(Links.subscribe, () => appearance);
}
