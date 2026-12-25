// How big a call may be (/rpc, src/server/postgres-chat.ts), decided while it arrives: what goes past this isn't kept,
// so a call that carries no file doesn't hold the memory that one with files does.
import {
  base64Length,
  MESSAGE_ATTACHMENTS,
} from "../shared/message-attachments";
import { LIMITS } from "../shared/rpc-shapes";

// A text is at most 1 MB of characters (src/shared/rpc-shapes.ts), up to 8 MB as JSON.
export const RPC_TEXT_BODY = 8 * 1024 * 1024 + 64 * 1024;
// And the files of one message at most MESSAGE_ATTACHMENTS.total, as base64. A document's upload fits it too.
export const RPC_MAX_BODY =
  RPC_TEXT_BODY + base64Length(MESSAGE_ATTACHMENTS.total);

// The calls that carry a file's bytes: a message, and whichever has a field that takes more than a text does.
const WITH_FILES = new Set([
  "sendMessage",
  ...Object.entries(LIMITS)
    .filter(([, fields]) =>
      Object.values(fields).some((most) => most > RPC_TEXT_BODY)
    )
    .map(([method]) => method),
]);

// The page and the Android app write `{"id":7,"method":"sendMessage","params":…}` (src/renderer/src/rpc.ts), so the
// method is known long before the files. Whoever writes it in another order, as the iOS app may, has the room of a call
// with files: no more than sendMessage would give them.
const METHOD = /^\{"id":\d{1,16},"method":"(?<method>\w{1,60})"/u;

export function rpcBodyLimit(start: string): number {
  const method = METHOD.exec(start)?.groups?.method;
  return method === undefined || WITH_FILES.has(method)
    ? RPC_MAX_BODY
    : RPC_TEXT_BODY;
}
