// What an agent wrote for a file, as the attachment its answer goes out with (docs/postgres-agents.md, "Files the
// agent makes"). The answer writes it with its message, in one transaction (chat.ts), so whoever reads the message
// opens the file and nobody else does, and an answer that never goes out leaves nothing behind.
//
// The name and the text are the model's, and may repeat anything it read: they become a name with no path and no
// other extension, and a file with nothing in it to run, fetch or follow (made-files/). When one can't be made,
// what was written for it goes out in the answer instead.
import { randomUUID } from "node:crypto";

import { MADE_FILES } from "../../shared/agent-made-files";
import type { AskedFile, FileFormat } from "../../shared/agent-made-files";
import { L, locale } from "../../shared/lang";
import { MESSAGE_ATTACHMENTS } from "../../shared/message-attachments";
import {
  blocksOf,
  cleanText,
  lettersOf,
  unfenced,
  wellFormed,
} from "../made-files/blocks";
import { docxOf } from "../made-files/docx";
import { pdfOf } from "../made-files/pdf";
import { xlsxOf } from "../made-files/xlsx";
import type { NewAttachment } from "./attachments";

const EXTENSION = /\.(?:docx?|pdf|xlsx?|csv|txt|md|html?)$/iu;

// The name without what isn't part of one: a path, an extension of its own, or letters nobody sees.
export function titleOf(name: string): string {
  let title = wellFormed(name.slice(0, 1000))
    .normalize("NFC")
    .replaceAll(/[/\\:]/gu, "-")
    // Some letters are never seen either, as the Hangul filler.
    .replaceAll(
      /(?:[^\p{L}\p{M}\p{N}._ ()-]|\p{Default_Ignorable_Code_Point})+/gu,
      " "
    )
    .trim();
  while (EXTENSION.test(title)) {
    title = title.replace(EXTENSION, "").trim();
  }
  // A dot stays only inside a number: "invoice.exe" is no name for a document.
  title = title
    .replaceAll(/(?<!\d)\.|\.(?!\d)/gu, " ")
    .replaceAll(/\s+/gu, " ")
    .replace(/^[\s_-]+/u, "");
  return (
    lettersOf(title).slice(0, MADE_FILES.name).join("").trim() ||
    L("core.runs.file")
  );
}

interface Made {
  cut: boolean;
  data: Buffer;
  format: FileFormat;
}

async function made(
  format: FileFormat,
  text: string,
  title: string
): Promise<Made | undefined> {
  if (format === "xlsx") {
    const sheet = L("core.postgresMadeFiles.sheet");
    const table = await xlsxOf(text, { sheet, title });
    return table && { ...table, format };
  }
  const { blocks, cut } = blocksOf(text);
  if (blocks.length === 0) {
    return undefined;
  }
  const about = { lang: locale(), title };
  const pdf = format === "pdf" ? pdfOf(blocks, about) : undefined;
  return pdf === undefined
    ? { cut, data: await docxOf(blocks, about), format: "docx" }
    : { cut, data: pdf, format };
}

const shortened = (text: string, limit: number): string =>
  text.length > limit
    ? `${wellFormed(text.slice(0, limit - 1)).trimEnd()}…`
    : text;

export interface MadeFile {
  // Why there is no file.
  error?: unknown;
  file?: NewAttachment;
  // What the agent's message says.
  text: string;
}

// `cut`: the model stopped at its limit. `limit`: characters of a message.
export async function madeFile(
  asked: AskedFile,
  written: string,
  { cut, limit }: { cut: boolean; limit: number }
): Promise<MadeFile> {
  const whole = unfenced(cleanText(written)).trim();
  const text = wellFormed(whole.slice(0, MADE_FILES.text));
  const title = titleOf(asked.name);
  try {
    const out = await made(asked.format, text, title);
    if (out === undefined || out.data.length > MESSAGE_ATTACHMENTS.bytes) {
      throw new Error(`no ${asked.format} of ${out?.data.length ?? 0} bytes`);
    }
    const pdf = out.format === "pdf";
    const said = cleanText(asked.message).trim().slice(0, MADE_FILES.message);
    const short = cut || out.cut || whole.length > MADE_FILES.text;
    const notes = [
      said === "" ? L("core.postgresMadeFiles.ready") : wellFormed(said),
      out.format === asked.format ? "" : L("core.postgresMadeFiles.asWord"),
      short ? L("core.postgresMadeFiles.cut") : "",
    ];
    return {
      file: {
        data: out.data,
        id: randomUUID(),
        kind: pdf ? "pdf" : "file",
        mime: pdf ? "application/pdf" : "application/octet-stream",
        name: `${title}.${out.format}`,
      },
      text: shortened(notes.filter((note) => note !== "").join("\n\n"), limit),
    };
  } catch (error) {
    const head = `${L("core.postgresMadeFiles.failed")}\n\n`;
    // A table's lines would run together as a paragraph.
    const table = asked.format === "xlsx" && !text.includes("```");
    const room = limit - head.length - (table ? 8 : 0);
    const body = shortened(text, room);
    return {
      error,
      text: head + (table ? `\`\`\`\n${body}\n\`\`\`` : body),
    };
  }
}
