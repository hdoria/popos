// The agents that can run code for this person now (docs/agent-computers.md),
// asked only while something is attached: what may go to them depends on it. An
// unknown answer counts as none, and the server decides anyway.
import { useEffect, useState } from "react";

import { readAgain } from "./read-again";
import { call } from "./rpc";
import { serves } from "./served";
import { useStore } from "./store";

const NONE: readonly string[] = [];

export function useAgentsWithComputer(attached: boolean): readonly string[] {
  const rev = useStore((s) => s.computersRev);
  const [ids, setIds] = useState(NONE);
  useEffect(() => {
    const asks = attached && serves("agentsWithComputer");
    return asks
      ? readAgain(
          async () => await call("agentsWithComputer"),
          setIds,
          () => {
            setIds(NONE);
          }
        )
      : undefined;
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- rev says the list is old
  }, [attached, rev]);
  return attached ? ids : NONE;
}
