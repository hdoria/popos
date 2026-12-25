// The page's access ended: a message takes the place of the app without asking
// it (src/server/web-shim.ts). It is closed here before that, or a camera and a
// microphone would stay on with nothing on screen to turn them off.
import type { Root } from "react-dom/client";

import { SIGNED_OUT } from "../../shared/signed-out";
import { leaveCall } from "./call-room";

export const closeWithAccess = (root: Pick<Root, "unmount">): void => {
  document.addEventListener(
    SIGNED_OUT,
    () => {
      root.unmount();
      void leaveCall();
    },
    { once: true }
  );
};
