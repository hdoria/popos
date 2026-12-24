// PostgreSQL: the messages edited or deleted since the page opened, each as it was left. A page of the history read
// before the change still brings the words it had, and nothing would put it right later.
import type { Message } from "../../shared/types";

const changed = new Map<string, { at: number; message: Message }>();

// `at`: the store's own clock, which also dates each read of the history.
export const noteChanged = (message: Message, at: number): void => {
  changed.set(message.id, { at, message });
};

// A page of the history whose read started at `read`, with the messages that changed while it was on its way.
export const asChanged = (page: Message[], read: number): Message[] =>
  page.map((message) => {
    const later = changed.get(message.id);
    return later && later.at > read ? later.message : message;
  });

// The page opened again: what the server sends now is already as it is.
export const forgetChanged = (): void => {
  changed.clear();
};
