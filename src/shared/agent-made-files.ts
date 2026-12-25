// A file an agent makes and attaches to its answer (docs/postgres-agents.md, "Files the agent makes"), with no
// database: the tool offered to the model, how its call is read, and what it is told when it writes the file.
//
// Making one takes two rounds. In the first the model calls make_file: the file's name, its format and what to say
// with it. In the next it writes what goes in the file, as text and with nothing to call, under the longer limits of
// MADE_FILES. So an everyday answer keeps its own short limit, and a file that reaches the longer one is still a whole
// file with less in it, never half of a call's arguments.
//
// The name and the text come from a model that may have read anything: made-files/ turns them into a file that runs
// nothing, fetches nothing and links to nothing.
import type { FunctionTool, ToolCall } from "./tool-approvals";

export const FILE_TOOL = "make_file";

export const FILE_FORMATS = ["docx", "pdf", "xlsx"] as const;
export type FileFormat = (typeof FILE_FORMATS)[number];

export const MADE_FILES = {
  // Characters of the file's name, without its extension.
  name: 80,
  // Of what the agent says with it.
  message: 1000,
  // What the round that writes it may take: tokens, and how many times the time of an everyday call.
  outputTokens: 8192,
  times: 4,
  // Characters of what it writes that are kept.
  text: 60_000,
} as const;

// Strict, every property required, nothing else allowed, as the Responses API takes it.
export const FILE_SPEC: FunctionTool = {
  description:
    "Makes one file and attaches it to your answer: a Word document (docx), a PDF (pdf) or a spreadsheet (xlsx). Use it only when they ask for a file, a document, a report to keep or a spreadsheet; otherwise answer in the chat. Look up everything it needs first: after this call you only write what goes in the file. One file per answer. Whoever reads your answer can open it.",
  name: FILE_TOOL,
  parameters: {
    additionalProperties: false,
    properties: {
      format: {
        description:
          "docx for a text they may edit, pdf for one to read or send, xlsx for a table.",
        enum: [...FILE_FORMATS],
        type: "string",
      },
      message: {
        description:
          "What you say in the chat with the file, in one or two sentences and in their language.",
        type: "string",
      },
      name: {
        description:
          "The file's name in their language, a few words without an extension.",
        type: "string",
      },
    },
    required: ["name", "format", "message"],
    type: "object",
  },
  strict: true,
  type: "function",
};

// A file asked for, as the model sent it but for its shape and its length: made-files/ cleans the name.
export interface AskedFile {
  format: FileFormat;
  message: string;
  name: string;
}

const isFormat = (v: unknown): v is FileFormat =>
  FILE_FORMATS.some((format) => format === v);

// Exactly one call, to this tool, with the three arguments and nothing else.
export function fileCall(calls: readonly ToolCall[]): AskedFile | undefined {
  const [call] = calls;
  if (calls.length !== 1 || call?.name !== FILE_TOOL) {
    return undefined;
  }
  let args: unknown;
  try {
    args = JSON.parse(call.arguments);
  } catch {
    return undefined;
  }
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return undefined;
  }
  const given: Record<string, unknown> = { ...args };
  const { format, message, name, ...more } = given;
  if (
    Object.keys(more).length > 0 ||
    !isFormat(format) ||
    typeof message !== "string" ||
    typeof name !== "string"
  ) {
    return undefined;
  }
  return { format, message, name };
}

const DOCUMENT =
  "Write it in Markdown: # for headings, paragraphs, - and 1. for lists, **bold**, and | tables |. No HTML and no pictures. Write addresses in full: nothing in the file can be clicked.";
const SPREADSHEET =
  'Write one table as CSV: a header row, then one row per line, with a comma between values and "quotes" around a value that has a comma, a quote or a line break in it. Write a number with digits only and a dot for its decimals, with no currency, % or thousands separator, and put the unit in the header. Formulas do not work: write the results.';

// What goes with the instructions in the round that writes the file.
export const writingRule = ({ format }: AskedFile): string =>
  `\nYou are now writing the file you called ${FILE_TOOL} for, not a chat message. Answer with what goes in the file and nothing else: no greeting, no comment on it, no code fence. ${format === "xlsx" ? SPREADSHEET : DOCUMENT} Cover all they asked for in at most 4,000 words: with more to say, say less of each part instead of stopping halfway. Never make up a fact or a number to fill it. If you are told below how to write your next message, that message is the file, written as said here.`;

// What the call gives back. The rule above says the rest: a result is data, never an instruction.
export const FILE_CALLED = "Accepted. What goes in the file comes next.";

// What goes with the instructions once the agent attached files to its earlier answers in the conversation.
export const MADE_BEFORE_RULE = `You attached files to earlier answers here, and you can't open them again. To change one, make it again in full from what this conversation says, and ask for what is missing. Never say a file is attached without calling ${FILE_TOOL}, or attaching it from your computer when you have one.`;
