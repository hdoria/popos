// The page is starting over and the server doesn't answer yet: nothing new
// arrives until then, on whichever screen the person is.
import { useEffect, useState } from "react";
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";

// A server that answers right away reloads the page before this shows.
const QUIET_MS = 1000;

export const WaitingForServer = (): ReactNode => {
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    let timer: number | undefined;
    const wait = (): void => {
      timer = window.setTimeout(setWaiting, QUIET_MS, true);
    };
    window.addEventListener("tucano:reloading", wait);
    return () => {
      window.removeEventListener("tucano:reloading", wait);
      window.clearTimeout(timer);
    };
  }, []);
  return waiting ? (
    <div className="core-down core-down--waiting" role="status">
      {L("ui.screenGuard.waiting")}
    </div>
  ) : null;
};
