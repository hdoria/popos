// What a reply still being written is doing, as whoever asked sees it (docs/postgres-agents.md): the kind of thing it
// went to read, the web or the connected service it is using, or that it runs code. Never what it looked for, found or
// ran.
import { isDeepStrictEqual } from "node:util";

import type { ReadTool } from "../../shared/agent-knowledge-tools";
import { SEARCH_TOOL } from "../../shared/agent-web-tools";
import type { ReplyStep } from "../../shared/agents";
import { asksRun, asksService, asksWeb } from "./reply-lookups";
import type { Ask } from "./reply-lookups";

const WIKI = { kind: "wiki" } as const;
const DOCUMENTS = { kind: "documents" } as const;
const SKILLS = { kind: "skills" } as const;
const THREADS = { kind: "threads" } as const;

const STEPS: Record<ReadTool, ReplyStep> = {
  docs_list: DOCUMENTS,
  docs_read: DOCUMENTS,
  docs_search: DOCUMENTS,
  list_skills: SKILLS,
  read_skill: SKILLS,
  read_thread: THREADS,
  search_memories: { kind: "memories" },
  search_threads: THREADS,
  wiki_index: WIKI,
  wiki_read: WIKI,
  wiki_search: WIKI,
};

// The name comes from the services the round could use: the agent writes the other, and it may be anything. Asking to
// change something reads nothing.
export function stepOf(
  asked: Ask,
  names: readonly string[]
): ReplyStep | undefined {
  if (asksRun(asked)) {
    return { kind: "computer" };
  }
  if (asksWeb(asked)) {
    return { kind: asked.name === SEARCH_TOOL ? "search" : "web" };
  }
  if (!asksService(asked)) {
    return STEPS[asked.name];
  }
  if (asked.name === "service_propose") {
    return undefined;
  }
  const wanted = asked.service.toLowerCase();
  const name = names.find((n) => n.toLowerCase() === wanted);
  return name === undefined ? undefined : { kind: "service", name };
}

// The last step of each reply in progress. Never in the database: a reply still running ends with its server.
export class ReplySteps {
  private readonly last = new Map<string, ReplyStep>();

  get(replyId: string): ReplyStep | undefined {
    return this.last.get(replyId);
  }

  // Whether there is something new to tell whoever asked.
  went(replyId: string, step: ReplyStep | undefined): boolean {
    if (step === undefined || isDeepStrictEqual(this.last.get(replyId), step)) {
      return false;
    }
    this.last.set(replyId, step);
    return true;
  }

  // Whether there was one to take back.
  delete(replyId: string): boolean {
    return this.last.delete(replyId);
  }
}
