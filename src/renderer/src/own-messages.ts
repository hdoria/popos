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

// What was typed in place of a message, by its id, until it is saved or left: its row goes from the page with the scroll,
// or with another conversation, and comes back.
const edits = new Map<string, string>();

export const editOf = (messageId: string): string | undefined =>
  edits.get(messageId);

export const keepEdit = (messageId: string, text: string): void => {
  edits.set(messageId, text);
};

export const forgetEdit = (messageId: string): void => {
  edits.delete(messageId);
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
