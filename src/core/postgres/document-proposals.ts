// A document an agent proposes (src/shared/tool-approvals.ts, docs/postgres-agents.md): the folder it named found among
// those it may use there, before the person reads it, and the file saved once they approve, as if they had uploaded it.
//
// A folder is open to a proposal when the agent reads it in that conversation (agent-knowledge-access.ts) and whoever
// asked may change it. An agent has no more than reading here (document-access.ts): it is the person who puts the file
// there. Their personal folder is one only in their DM, and only for a request that shares their personal documents.
//
// The proposal keeps the folder's id and a digest of where the folder was, who saw it and which agents read it. Any of
// that different at the approval and nothing is saved: they allowed the file there, for those readers. Its path is read
// anew for each card, and only while the person sees the folder.
import type { PoolClient } from "pg";

import { effectiveAccess } from "../../shared/doc-access";
import {
  displayKey,
  docKind,
  folderDisplayPath,
  folderPathWithin,
  resolveDocFolder,
  shownName,
} from "../../shared/docs";
import type { DocumentRefusal } from "../../shared/document-refusals";
import { L } from "../../shared/lang";
import type { DocumentProposal } from "../../shared/tool-approvals";
import type { Asked } from "./agent-access";
import { readableFolders } from "./agent-knowledge";
import { presentPerson } from "./agents";
import { loadWorld, may, seen, viewersOf } from "./document-access";
import type { World } from "./document-access";
import { keepPersonalRoot, lockDocs, PostgresDocuments } from "./documents";
import { cleanFileName, sha256 } from "./documents-rules";
import { drizzleOn } from "./drizzle";
import { NAME_LOCK } from "./person-names";
import { Refusal } from "./refusal";

interface Open {
  // Of the folders the agent reads there, the ones whoever asked may change.
  ids: Set<string>;
  readable: Set<string>;
  world: World;
}

async function openTo(
  c: PoolClient,
  a: Asked,
  personal: boolean
): Promise<Open | undefined> {
  const read = await readableFolders(c, a, personal);
  if (read === undefined) {
    return undefined;
  }
  const { folders, world } = read;
  const readable = new Set(folders.map(({ id }) => id));
  const ids = new Set([...readable].filter((id) => may(world, id, "edit")));
  return ids.size > 0 ? { ids, readable, world } : undefined;
}

// The paths the agent is told, as docs_list would show them. Two folders it reads by the same path are left out, since
// that path names neither. Somebody who never opened Documentos has their personal folder made here, as the screen would.
export async function placesFor(
  c: PoolClient,
  a: Asked,
  personal: boolean
): Promise<string[]> {
  if (personal && a.conversation.kind === "dm") {
    await keepPersonalRoot(drizzleOn(c), a.person.id, Date.now());
  }
  const open = await openTo(c, a, personal);
  if (open === undefined) {
    return [];
  }
  const { ids, readable, world } = open;
  const named = new Map<string, { id: string; path: string }[]>();
  for (const id of readable) {
    const path = folderDisplayPath(world.folders, id, readable);
    const key = displayKey(path);
    named.set(key, [...(named.get(key) ?? []), { id, path }]);
  }
  return [...named.values()]
    .flatMap((same) => (same.length === 1 ? same : []))
    .flatMap(({ id, path }) => (ids.has(id) ? path : []))
    .toSorted((x, y) => x.localeCompare(y));
}

const namesIn = (paths: Iterable<string>): string[] =>
  [...paths].flatMap((one) => one.split("/"));
const spoken = (words: string): string => displayKey(words).toLowerCase();

// Whether these words have the name of a folder the agent was told of and that it would no longer be told of there:
// somebody who came in, or whoever asked, may not see it now.
export async function namesLost(
  c: PoolClient,
  a: Asked,
  personal: boolean,
  told: Iterable<string>,
  words: string
): Promise<boolean> {
  const all = spoken(words);
  const named = namesIn(told).filter((name) => all.includes(spoken(name)));
  if (named.length === 0) {
    return false;
  }
  const now = new Set(namesIn(await placesFor(c, a, personal)));
  return named.some((name) => !now.has(name));
}

// Where a folder is, who sees it and which agents read it.
function placeOf(w: World, id: string): string {
  const path: string[][] = [];
  for (let f = w.rows.get(id); f; f = w.rows.get(f.parentId ?? "")) {
    path.push([f.id, f.name]);
  }
  const { access } = effectiveAccess(w.folders, id);
  const people = [...viewersOf(w, [id])].filter((one) => w.active.has(one));
  const agents = [access.allAgents ?? "", ...Object.keys(access.agents)];
  const place = [path, people.toSorted(), agents.toSorted()];
  return sha256(Buffer.from(JSON.stringify(place)));
}

// The name Documentos would keep: Markdown when it has no ending of a file, and nothing when it has one of another kind.
function fileName(name: string): string | undefined {
  const kind = docKind(name);
  if (kind !== null && kind !== "markdown" && kind !== "text") {
    return undefined;
  }
  const kept = cleanFileName(kind === null ? `${name}.md` : name);
  return kept === "" ? undefined : shownName(kept);
}

// The paths of these folders, by id, as this person reads them now. One they don't see, or that is gone, has none.
export async function foldersShown(
  c: PoolClient,
  personId: string,
  ids: readonly string[]
): Promise<ReadonlyMap<string, string>> {
  const person = ids.length > 0 ? await presentPerson(c, personId) : undefined;
  if (person === undefined) {
    return new Map();
  }
  const w = await loadWorld(c, person);
  const sees = seen(w);
  return new Map(
    [...new Set(ids)]
      .filter((id) => sees.has(id))
      .map((id) => [
        id,
        folderPathWithin(w.folders, id, sees).map(shownName).join(" › "),
      ])
  );
}

// The folder of a proposal is no longer the one its card showed: which of the refusals it is.
export const PLACE_CHANGED = "place-changed";

export class DocumentProposals extends PostgresDocuments {
  // The call tied to the folder it names, as that folder is, under the name the file would have there. The path is the one
  // the agent reads or, where it was told none, the one the person sees, which begins at folders the agent may not read.
  // One that names none it may use reads the same whether or not there is one.
  async placed(
    c: PoolClient,
    a: Asked,
    personal: boolean,
    p: DocumentProposal
  ): Promise<DocumentProposal | DocumentRefusal> {
    const open = await openTo(c, a, personal);
    if (open === undefined) {
      return "folder";
    }
    const { ids, readable, world } = open;
    const by = (paths: Set<string>) =>
      resolveDocFolder(p.args.folder, ids, world.folders, paths);
    const found = by(readable) ?? by(seen(world));
    if (found === undefined || found === "ambiguous") {
      return "folder";
    }
    const wanted = fileName(p.args.name);
    if (wanted === undefined) {
      return "unclear";
    }
    const { id: folder } = found;
    const place = placeOf(world, folder);
    try {
      const name = await this.freeName(drizzleOn(c), folder, wanted);
      return { ...p, args: { content: p.args.content, folder, name, place } };
    } catch (error) {
      // Every name it could take next is taken as well.
      if (error instanceof Refusal) {
        return "unclear";
      }
      throw error;
    }
  }

  // In the decision's transaction, which holds the shared administration lock, as the person who approves. The name it
  // was saved under, and who sees that folder: they are told once it commits.
  async keep(
    c: PoolClient,
    a: Asked,
    personal: boolean,
    { content, folder, name, place }: DocumentProposal["args"],
    now: number
  ): Promise<{ name: string; tell: string[] }> {
    // Joining an open channel changes who reads it. In the order of every reading of folders for an agent.
    if (a.conversation.kind === "channel" && !a.conversation.people) {
      await c.query("SELECT pg_advisory_xact_lock_shared($1)", [NAME_LOCK]);
    }
    await lockDocs(c);
    const open = await openTo(c, a, personal);
    if (
      open?.ids.has(folder) !== true ||
      placeOf(open.world, folder) !== place
    ) {
      throw new Refusal(
        L("core.postgresDocuments.audienceChanged"),
        PLACE_CHANGED
      );
    }
    const upload = { data: Buffer.from(content), name };
    const { value } = await this.keepFile(
      { c, db: drizzleOn(c), me: a.person.id, w: open.world },
      folder,
      upload,
      await this.readUpload(upload),
      now
    );
    return { name: value.name, tell: [...viewersOf(open.world, [folder])] };
  }
}
