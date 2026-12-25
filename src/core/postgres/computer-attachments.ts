// The files an agent takes from its computer to go out with its answer
// (docs/agent-computers.md). They wait here, in memory, and are written with the
// message, so an answer that never goes out leaves none behind.
//
// A script may have been shaped by whatever a file said, so only what a page
// shows or an office program opens is taken: never a program, a page of HTML or
// an archive.
import path from "node:path";

import { MESSAGE_ATTACHMENTS } from "../../shared/message-attachments";
import { kept } from "./attachments";
import type { NewAttachment } from "./attachments";

const OFFICE = /\.(?:docx|pptx|xlsx)$/iu;
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

// What a file is comes from its bytes, and its name has to say the same.
export function attachable(
  name: string,
  data: Buffer
): NewAttachment | undefined {
  const file = kept(name, data);
  if (file.kind === "file") {
    const office = OFFICE.test(file.name) && data.subarray(0, 4).equals(ZIP);
    return office ? file : undefined;
  }
  return file.kind === "pdf" && !/\.pdf$/iu.test(file.name) ? undefined : file;
}

const mb = (bytes: number): string => `${bytes / 1024 / 1024} MB`;
const { bytes: EACH, count: COUNT, total: TOTAL } = MESSAGE_ATTACHMENTS;
export const TOO_BIG = `Too big: a file may have ${mb(EACH)}, and all of an answer's ${mb(TOTAL)}.`;

export class ComputerAttachments {
  // By where each was on the computer: taken again from there, it is replaced.
  private readonly taken = new Map<string, NewAttachment>();

  get files(): NewAttachment[] {
    return [...this.taken.values()];
  }

  // The most a file from there may have, or why none is taken.
  room(from: string): number | string {
    const others = this.others(from);
    if (others.length >= COUNT) {
      return `An answer carries at most ${COUNT} files.`;
    }
    const used = others.reduce((sum, { data }) => sum + data.length, 0);
    return used >= TOTAL ? TOO_BIG : Math.min(EACH, TOTAL - used);
  }

  // Why it isn't taken, or the name it goes out with.
  add(from: string, data: Buffer): { name: string } | string {
    if (data.length === 0) {
      return "It is empty.";
    }
    const file = attachable(path.posix.basename(from), data);
    if (file === undefined) {
      return "Only a picture (png, jpg, gif, webp), a PDF, a text (txt, md, csv, tsv, json, yaml, log) or an office file (docx, xlsx, pptx) can be attached, with the extension of what it is.";
    }
    if (this.others(from).some(({ name }) => name === file.name)) {
      return "Another file of this answer has this name.";
    }
    this.taken.set(from, file);
    return { name: file.name };
  }

  clear(): void {
    this.taken.clear();
  }

  private others(from: string): NewAttachment[] {
    return [...this.taken]
      .filter(([where]) => where !== from)
      .map(([, file]) => file);
  }
}
