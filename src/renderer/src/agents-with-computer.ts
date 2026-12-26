// The agents that can run code for this person now (docs/agent-computers.md),
// asked only while something is attached: what may go to them depends on it. An
// unknown answer counts as none, and the server decides anyway.
import { useEffect, useRef, useState } from "react";

import { readAgain } from "./read-again";
import { call } from "./rpc";
import { serves } from "./served";
import { useStore } from "./store";

const NONE: readonly string[] = [];

// The list as it is on the screen, and what gives the last one the server said:
// a message can leave before the screen shows it.
export function useAgentsWithComputer(
  attached: boolean
): [shown: readonly string[], heard: () => readonly string[]] {
  const rev = useStore((s) => s.computersRev);
  const [ids, setIds] = useState(NONE);
  const last = useRef(NONE);
  useEffect(() => {
    const hears = (found: readonly string[]): void => {
      last.current = found;
      setIds(found);
    };
    const asks = attached && serves("agentsWithComputer");
    return asks
      ? readAgain(
          async () => await call("agentsWithComputer"),
          hears,
          () => {
            hears(NONE);
          }
        )
      : undefined;
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- rev says the list is old
  }, [attached, rev]);
  return [attached ? ids : NONE, () => last.current];
}
