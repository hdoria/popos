// PostgreSQL: a message of mine, changed after it was sent. What changed comes back as an event (`message_changed`), to
// this page as to every other. Each answers whether the server made the change; when it didn't, a toast says why.
import { L } from "../../shared/lang";
import { call } from "./rpc";
import { getState, toast } from "./store";

const change = async (
  failed: string,
  made: Promise<void>
): Promise<boolean> => {
  try {
    await made;
    return true;
  } catch (error) {
    if (!getState().coreDown) {
      const why =
        error instanceof Error && error.message !== ""
          ? error.message
          : L("ui.store.tryAgain");
      toast(`${failed} ${why}`);
    }
    return false;
  }
};

export const editMessage = async (
  messageId: string,
  text: string
): Promise<boolean> =>
  await change(
    L("ui.store.iCouldntEditTheMessage"),
    call("editMessage", { messageId, text })
  );

export const deleteMessage = async (messageId: string): Promise<boolean> =>
  await change(
    L("ui.store.iCouldntDeleteTheMessage"),
    call("deleteMessage", { messageId })
  );
