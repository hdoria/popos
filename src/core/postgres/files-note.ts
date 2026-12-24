// What an agent is told of the files it doesn't get (docs/postgres-agents.md): how many of each kind came with a
// message, never their names nor what is in them. Without it, "read this and tell me" comes with nothing to read.
import type { AttachmentKind } from "./attachments";

const WORDS: Record<AttachmentKind, readonly [one: string, many: string]> = {
  csv: ["CSV file", "CSV files"],
  file: ["file", "files"],
  image: ["picture", "pictures"],
  pdf: ["PDF", "PDFs"],
  text: ["text file", "text files"],
};

// The line that goes under the message's own words. None for a message without any.
export function filesNote(kinds: readonly AttachmentKind[]): string {
  const said = [...new Set(kinds)].map((kind) => {
    const count = kinds.filter((other) => other === kind).length;
    const [one, many] = WORDS[kind];
    return `${count} ${count === 1 ? one : many}`;
  });
  return said.length > 0
    ? `[Came with this message, and you can't open: ${said.join(", ")}]`
    : "";
}

// What goes with the instructions when a message in the conversation has that line.
export const FILES_RULE =
  "You can't open the files listed in brackets under a message. If the answer depends on one, say so and ask for what it says, and never guess it.";
