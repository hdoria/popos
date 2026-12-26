import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Linking from 'expo-linking';
import { useSyncExternalStore } from 'react';
import { SignInReturn } from '../core/Connections';

export type Appearance = 'system' | 'light' | 'dark' | 'oled';

const listeners = new Set<() => void>();
let arrived: string | null = null;
let appearance: Appearance = 'system';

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

  /** This phone's look: "system", "light" or "dark" (Você › Aparência). */
  get appearance(): Appearance {
    return appearance;
  },
  setAppearance(value: Appearance): void {
    if (value === appearance) return;
    appearance = value;
    changed();
    void AsyncStorage.setItem(APPEARANCE, value).catch(() => {});
  },

  /** Nothing more comes of that sign-in's link (SignInReturn): the server answered it, or it isn't for this phone. */
  signInEnded(state: string): void {
    if (ended.includes(state)) return;
    ended = [...ended, state].slice(-20);
    void AsyncStorage.setItem(ENDED, JSON.stringify(ended)).catch(() => {});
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
      if (saved === 'light' || saved === 'dark' || saved === 'oled' || saved === 'system') {
        appearance = saved;
        changed();
      }
    } catch {}
    ended = await signInsEnded();
    const sub = Linking.addEventListener('url', ({ url }) => take(url));
    try {
      // Expo's, and not React Native's `getInitialURL`: that one goes by the intent the activity was made with, and a
      // link that comes while the system brings the app back (closed behind the browser) arrives after it.
      const first = Linking.getLinkingURL();
      Linking.clearInitialURL();
      const state = first === null ? undefined : SignInReturn.parse(first)?.state;
      if (first !== null && (state === undefined || !(ended.includes(state) || heard.has(state)))) take(first);
    } catch {}
    if (__DEV__) debugFromEnv();
    return () => sub.remove();
  },
};

const APPEARANCE = 'appearance';

/**
 * The ways back from a service that ended, by their state (never the code). Opened from the recents, the app gets
 * again the link it was once opened with; the server takes each one once, so a second time would only say it failed.
 * One that didn't end isn't here: the app may have been closed before its code reached the server.
 */
const ENDED = 'signIns:ended';
let ended: readonly string[] = [];
const heard = new Set<string>(); // since the app opened: on their way, or done

async function signInsEnded(): Promise<readonly string[]> {
  try {
    const kept: unknown = JSON.parse((await AsyncStorage.getItem(ENDED)) ?? '[]');
    return Array.isArray(kept) ? kept.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function take(url: string): void {
  if (__DEV__ && debugFromLink(url)) return;
  const state = SignInReturn.parse(url)?.state;
  if (state !== undefined) heard.add(state);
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
