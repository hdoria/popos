// PostgreSQL: reactions to a message. What changes comes back as an event (`message_reactions`), to this page as to every
// other, and the page changes only then.
import { L } from "../../shared/lang";
import { call } from "./rpc";
import { getState, toast } from "./store";

export const react = async (
  messageId: string,
  emoji: string,
  on: boolean
): Promise<void> => {
  try {
    await call("react", { emoji, messageId, on });
  } catch (error) {
    if (!getState().coreDown) {
      const why =
        error instanceof Error && error.message !== ""
          ? error.message
          : L("ui.store.tryAgain");
      toast(`${L("ui.store.iCouldntSaveTheReaction")} ${why}`);
    }
  }
};
