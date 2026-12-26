// What each option of a choice had, for the way back to it. In a form the arrows pick every option they go by
// (radio-keys.ts), and picking one puts other fields under it: whoever goes on and comes back finds what was there.
import { useRef } from "react";

// Called as the person goes from an option to another, with what the first one has. Gives what the other had, if they
// were there before.
export const useWayBack = <T>(): ((
  from: string,
  had: T,
  to: string
) => T | undefined) => {
  const kept = useRef(new Map<string, T>());
  return (from, had, to) => {
    kept.current.set(from, had);
    return kept.current.get(to);
  };
};
