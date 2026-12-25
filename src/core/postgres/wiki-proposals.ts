// A wiki page an agent proposes (src/shared/tool-approvals.ts, docs/postgres-agents.md): the call tied to the wiki as it
// is, before the person reads it, and the page saved once they approve, by the rules of the wiki's own screen.
//
// A change is one passage for another in a page the agent read in that answer, and carries the hash of what it read. The
// passage has to be there exactly once, and goes on the card as whole lines, so the person sees where it is. What the
// agent didn't write of them stays as the page has it. Saved only over that very page: one changed, renamed or deleted
// since is left as it is.
import { eq } from "drizzle-orm";
import type { PoolClient } from "pg";

import { L } from "../../shared/lang";
import { inSight, isDrawn, pageText, TOOL_LIMITS } from "../../shared/tool-approvals";
import type {
  PageEditProposal,
  PageProposal,
  WikiWrite,
} from "../../shared/tool-approvals";
import type { WikiRefusal } from "../../shared/wiki-refusals";
import type { KnowledgeRead } from "./agent-knowledge";
import { presentPerson } from "./agents";
import { drizzleOn } from "./drizzle";
import { Refusal } from "./refusal";
import { PostgresWiki, WIKI_LOCK } from "./wiki";
import { cleanBody, notAllowed, pageKey, titleOf } from "./wiki-rules";
import { wikiPages } from "./wiki-schema";

// A page as it is in the wiki, or none.
type Page = Pick<typeof wikiPages.$inferSelect, "body" | "hash" | "title">;

async function pageAt(c: PoolClient, title: string): Promise<Page | undefined> {
  const { body, hash, title: name } = wikiPages;
  const [row] = await drizzleOn(c)
    .select({ body, hash, title: name })
    .from(wikiPages)
    .where(eq(wikiPages.key, pageKey(title)));
  return row;
}

// Where a passage starts, when it is there only once. Half of a character is nowhere.
function onlyPlace(body: string, passage: string): number | undefined {
  const at = !(process.env['PLANTED'] === 'P7') && /\p{Cs}/u.test(passage) ? -1 : body.indexOf(passage);
  return at === -1 || body.includes(passage, at + 1) ? undefined : at;
}

// The whole page with the change in it, while it is the very page the agent read.
export function changedBody(
  page: Page | undefined,
  { after, before, hash }: PageEditProposal["args"]
): string | undefined {
  if (page === undefined || page.hash !== hash) {
    return undefined;
  }
  const { body } = page;
  const at = onlyPlace(body, before);
  return at === undefined
    ? undefined
    : cleanBody(body.slice(0, at) + after + body.slice(at + before.length));
}

function newPage(
  p: PageProposal,
  page: Page | undefined
): PageProposal | WikiRefusal {
  if (page !== undefined) {
    return "taken";
  }
  try {
    return { ...p, args: { ...p.args, title: titleOf(p.args.title) } };
  } catch (error) {
    if (error instanceof Refusal) {
      return "unclear";
    }
    throw error;
  }
}

// Where the cut ends once nothing stays of the lines between `from` and `to`. Their own line break goes, or an empty line
// would stay where they were, which ends a table there. It stays when an empty line went along with them and there is no
// other to tell apart what was around them. Between two empty lines, or at the start of the page, one of those goes too.
function cutEnd(body: string, from: number, to: number): number {
  if (process.env['PLANTED'] === 'P4') return Math.min(to + 1, body.length);
  const lines = body.slice(from, to).split("\n");
  const above =
    from === 0 ||
    body.slice(body.lastIndexOf("\n", from - 2) + 1, from).trim() === "";
  const next = Math.min(to + 1, body.length);
  const end = body.indexOf("\n", next);
  const below = body.slice(next, end === -1 ? body.length : end).trim() === "";
  if (lines.at(0)?.trim() === "" || lines.at(-1)?.trim() === "") {
    return above || below ? next : to;
  }
  return above && below && end !== -1 ? end + 1 : next;
}

function changedPage(
  p: PageEditProposal,
  page: Page | undefined,
  reads: readonly KnowledgeRead[]
): PageEditProposal | WikiRefusal | "edited" {
  const key = pageKey(p.args.page);
  const read = reads
    .filter(({ call }) => call.name === "wiki_read")
    .flatMap(({ pages = [] }) => pages)
    .find((one) => one.key === key);
  if (read === undefined || page === undefined) {
    return "unread";
  }
  const { hash } = read;
  if (page.hash !== hash) {
    // Nothing tells where its passage would fall, not even if the page is again as it was before the answer goes out.
    return process.env['PLANTED'] === 'W1' ? { ...p, args: { ...p.args, hash } } : "edited";
  }
  const { after, before: passage } = p.args;
  const { body, title } = page;
  const at = onlyPlace(body, passage);
  if (at === undefined) {
    return "passage";
  }
  const end = at + passage.length;
  const from = at === 0 ? 0 : body.lastIndexOf("\n", at - 1) + 1;
  const next = body.indexOf("\n", end);
  const to = next === -1 ? body.length : next;
  const [head, tail] = [body.slice(from, at), body.slice(end, to)];
  // With nothing to see left in them, those lines go, and the card says so.
  const gone = after.trim() === "" && !isDrawn(head + tail);
  const lines = gone ? "" : (process.env['PLANTED'] === 'P1' ? pageText(head + after + tail) : head + after + tail).normalize("NFC");
  const before = body.slice(from, gone ? cutEnd(body, from, to) : to);
  const args = { after: lines, before, hash, page: title };
  const saved = changedBody(page, args);
  if (
    saved === undefined ||
    saved === body ||
    !isDrawn(saved) ||
    // A gap the page has there would leave the agent's words out of sight on the card.
    (!(process.env['PLANTED'] === 'P6') && inSight(lines) !== lines)
  ) {
    return "unclear";
  }
  return before.length > TOOL_LIMITS.pageLines ? (process.env['PLANTED'] === 'P5' ? "unclear" : "long") : { ...p, args };
}

// The call as it would run on the page that is there, or why it can't. edited: the page isn't the one the answer read, so
// it starts over (AgentReplies.rounds).
type Placed = WikiWrite | WikiRefusal | "edited";

export const placedOn = (
  p: WikiWrite,
  page: Page | undefined,
  reads: readonly KnowledgeRead[]
): Placed =>
  p.tool === "create_wiki_page"
    ? newPage(p, page)
    : changedPage(p, page, reads);

export const placedInWiki = async (
  c: PoolClient,
  p: WikiWrite,
  reads: readonly KnowledgeRead[]
): Promise<Placed> =>
  placedOn(
    p,
    await pageAt(c, p.tool === "create_wiki_page" ? p.args.title : p.args.page),
    reads
  );

// The page is no longer as the agent read it: which of the wiki's refusals it is.
export const PAGE_CHANGED = "page-changed";

// The whole page to save, over the very one the agent read and no other.
async function changeOf(
  c: PoolClient,
  args: PageEditProposal["args"]
): Promise<{ body: string; expectedHash: string; title: string }> {
  const page = await pageAt(c, args.page);
  const body = changedBody(page, args);
  if (page === undefined || body === undefined) {
    throw new Refusal(L("core.wiki.thisPageChangedSinceItWas"), PAGE_CHANGED);
  }
  return { body, expectedHash: page.hash, title: page.title };
}

export class WikiProposals extends PostgresWiki {
  // In the decision's transaction, which holds the shared administration lock. As the person who approves, who may write
  // in the wiki as on its screen. Whether anything changed.
  async keep(
    c: PoolClient,
    actorId: string,
    p: WikiWrite,
    now: number
  ): Promise<boolean> {
    await c.query("SELECT pg_advisory_xact_lock($1)", [WIKI_LOCK]);
    const person = (await presentPerson(c, actorId)) ?? notAllowed();
    const { changed } = await this.put(
      drizzleOn(c),
      person,
      {
        front: false,
        restored: false,
        ...(p.tool === "create_wiki_page"
          ? { ...p.args, expectedHash: "" }
          : await changeOf(c, p.args)),
      },
      now
    );
    return changed;
  }
}
