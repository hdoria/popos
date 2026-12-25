// The page is starting over and the server doesn't answer yet: nothing new
// arrives until then, on whichever screen the person is. It takes its own line,
// under the call while there is one, so it covers nothing a person may press.
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";
import { useStore } from "../store";

// Always there, empty until it has what to say: some screen readers say only
// what changes inside a region they already knew.
export const WaitingForServer = (): ReactNode => {
  const waiting = useStore((s) => s.serverWait);
  return (
    <div className="server-wait" role="status">
      {waiting && <p>{L("ui.screenGuard.waiting")}</p>}
    </div>
  );
};
