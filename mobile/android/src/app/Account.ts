import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";

import { type Look, appLanguage, lookOf } from "../core/Preferences";
import { L10n } from "../ui/L10n";
import { Links } from "./Links";
import type { Store } from "./Store";

type Language = ReturnType<typeof appLanguage>;

// Offline.ts erases it with the rest, when the access ends.
const keyOf = (serverId: string): string => `app:language-${serverId}`;

/** The language the account had when this phone last saw it, set before anything is drawn. */
const lastLanguage = async (serverId: string): Promise<Language> => {
  try {
    return appLanguage(await AsyncStorage.getItem(keyOf(serverId)));
  } catch {
    return null;
  }
};

/**
 * Speaks the account's language, and keeps it for this phone's next start. Undefined: the server
 * hasn't said, and it is the one kept. Returns the way to stop, when it is no longer the one to speak.
 */
export const speakAs = (
  serverId: string,
  said: Language | undefined,
  speak: (language: Language) => unknown
): (() => void) => {
  let alive = true;
  const start = async (): Promise<void> => {
    const last = await lastLanguage(serverId);
    if (alive) {
      speak(last);
    }
  };
  if (said === undefined) {
    void start();
  } else {
    speak(said);
    const keeping =
      said === null
        ? AsyncStorage.removeItem(keyOf(serverId))
        : AsyncStorage.setItem(keyOf(serverId), said);
    // Without it the next start shows the phone's language for a moment.
    keeping.catch(() => null);
  }
  return () => {
    alive = false;
  };
};

/**
 * This phone follows the person's own theme and language, wherever they changed them. The language
 * is the one the server confirmed: undefined until the last one seen here is read.
 */
export const useAccountLook = (store: Store): Language | undefined => {
  const serverId = store.server.id;
  const [spoken, setSpoken] = useState<Language | undefined>();
  const theme = useSyncExternalStore(store.subscribe, () =>
    store.loaded ? store.theme : null
  );
  const said = useSyncExternalStore(store.subscribe, () => {
    if (store.phase === "signedOut") {
      return null;
    }
    return store.loaded ? appLanguage(store.settings.raw.language) : undefined;
  });

  useEffect(() => {
    if (theme !== null) {
      Links.setAppearance(lookOf(theme, Links.black));
    }
  }, [theme]);

  useLayoutEffect(
    () =>
      speakAs(serverId, said, (language) => {
        L10n.setLanguage(language);
        setSpoken(language);
      }),
    [said, serverId]
  );

  // Out of this server, the phone's own language again.
  useLayoutEffect(() => () => L10n.setLanguage(null), []);

  return spoken;
};

/**
 * Light, dark, or as the phone: the person's, on every device. Black is this phone's way of dark.
 * It shows at once, and one refused leaves both as they were.
 */
export const pickLook = async (
  store: Pick<Store, "setTheme" | "theme">,
  look: Look
): Promise<void> => {
  const was = Links.black;
  if (look === "dark" || look === "oled") {
    Links.setBlack(look === "oled");
  }
  Links.setAppearance(look);
  if (!(await store.setTheme(look === "oled" ? "dark" : look))) {
    Links.setBlack(was);
  }
  Links.setAppearance(lookOf(store.theme, Links.black));
};
