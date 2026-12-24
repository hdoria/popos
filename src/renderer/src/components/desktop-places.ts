// A server's page in the desktop app: where the app can take the person from
// here (src/main/index.ts), told again whenever it changes.
import { useEffect, useState } from "react";

import type { DesktopPlaces } from "../../../shared/servers";

// Elsewhere (the app's own page, a browser) none: null.
export const useDesktopPlaces = (): DesktopPlaces | null => {
  const api = window.tucano?.places;
  const [places, setPlaces] = useState<DesktopPlaces | null>(null);
  useEffect(() => {
    let alive = true;
    const load = async (): Promise<void> => {
      try {
        const next = (await api?.list()) ?? null;
        if (alive) {
          setPlaces(next);
        }
      } catch {
        // The app is closing: what is here stays.
      }
    };
    void load();
    const off = api?.onChanged(() => {
      void load();
    });
    return () => {
      alive = false;
      off?.();
    };
  }, [api]);
  return places;
};

// The servers, once there is more than one, are in the rail (RailServers.tsx),
// and out of the workspace menu. An older app doesn't say how each one shows,
// so there they stay in the menu.
export const railServers = (
  places: DesktopPlaces | null
): DesktopPlaces["servers"] =>
  places && places.servers.length > 1 && window.tucano?.places?.face
    ? places.servers
    : [];
