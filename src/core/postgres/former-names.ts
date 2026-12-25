// The names of people who no longer have access, for what they wrote before
// (docs/postgres-suspension.md). Each reader gets only those who appear in
// something they can read, removed and suspended alike, so nobody learns from
// it that an account is suspended. Whoever manages people reads that in People
// and roles.
import type { Pool, PoolClient } from "pg";
import { visibleFolderIds } from "../../shared/doc-access";
import { teamBoardRight } from "../../shared/team-board";
import type { Person } from "../../shared/types";
import { isAdmin, loadWorld } from "./document-access";
import {
  type ConversationRow,
  historyLimit,
  sees,
  toConversation,
} from "./opening";

export type FormerName = Pick<Person, "id" | "name">;

interface Written {
  person_id: string;
  conversation_id: string;
  last_at: string;
}

interface Filed {
  person_id: string;
  folder_id: string;
  owner: string | null;
  private_to: string | null;
}

// In each conversation, when each of them last wrote as a person, and the
// newest message with a reaction of theirs.
const WRITTEN = `
  SELECT author_id AS person_id, conversation_id, max(at) AS last_at
    FROM messages WHERE author_kind = 'person' AND author_id = ANY($1)
   GROUP BY author_id, conversation_id
  UNION ALL SELECT r.person_id, m.conversation_id, max(m.at)
    FROM message_reactions r JOIN messages m ON m.id = r.message_id
   WHERE r.person_id = ANY($1) GROUP BY r.person_id, m.conversation_id`;

// Those conversations, and the ones between one of them and someone else.
const CONVERSATIONS = `
  SELECT c.*, coalesce(json_agg(json_build_object('id', cp.person_id, 'since', cp.joined_at)
           ORDER BY cp.joined_at, cp.person_id) FILTER (WHERE cp.person_id IS NOT NULL), '[]') AS people
    FROM conversations c LEFT JOIN conversation_people cp ON cp.conversation_id = c.id
   WHERE c.id = ANY($1) OR (c.pair AND EXISTS (
           SELECT 1 FROM conversation_people p WHERE p.conversation_id = c.id AND p.person_id = ANY($2)))
   GROUP BY c.id`;

// Everyone reads the wiki's pages, their history and its sources; only the
// owner and admins read what was proposed and the versions of a skill.
const WIKI = `
  SELECT created_by AS id, false AS admins FROM wiki_pages WHERE created_by = ANY($1)
  UNION SELECT updated_by, false FROM wiki_pages WHERE updated_by = ANY($1)
  UNION SELECT person_id, false FROM wiki_versions WHERE person_id = ANY($1)
  UNION SELECT added_by, false FROM wiki_sources WHERE added_by = ANY($1)
  UNION SELECT proposed_by, true FROM wiki_changes WHERE proposed_by = ANY($1)
  UNION SELECT decided_by, true FROM wiki_changes WHERE decided_by = ANY($1)
  UNION SELECT person_id, true FROM skill_versions WHERE person_id = ANY($1)`;

const FILED = `
  SELECT x.person_id, x.folder_id, f.owner, x.private_to FROM (
    SELECT created_by AS person_id, id AS folder_id, NULL AS private_to
      FROM document_folders WHERE created_by = ANY($1)
    UNION SELECT created_by, folder_id, NULL FROM documents WHERE created_by = ANY($1)
    UNION SELECT updated_by, folder_id, NULL FROM documents WHERE updated_by = ANY($1)
    UNION SELECT status_by, folder_id, NULL FROM documents WHERE status_by = ANY($1)
    UNION SELECT e.by_person, d.folder_id, e.private_to
      FROM document_events e JOIN documents d ON d.id = e.document_id
     WHERE e.by_person = ANY($1)
  ) x JOIN document_folders f ON f.id = x.folder_id`;

interface OnBoard {
  person_id: string;
  team_id: string;
}

// On the boards of teams: what they said on a card, and the cards they added.
const ON_BOARDS = `
  SELECT m.person_id, t.team_id FROM team_card_comments m JOIN team_cards t ON t.id = m.card_id
   WHERE m.person_id = ANY($1)
  UNION SELECT created_by, team_id FROM team_cards WHERE created_by = ANY($1)`;

async function inConversations(
  c: Pool | PoolClient,
  former: string[],
  ownerId: string
): Promise<(viewer: Person) => string[]> {
  const written = (await c.query<Written>(WRITTEN, [former])).rows;
  const ids = [...new Set(written.map((w) => w.conversation_id))];
  const { rows } = await c.query<ConversationRow>(CONVERSATIONS, [ids, former]);
  const conversations = rows.map(toConversation);
  const limit = await historyLimit(c);
  const isFormer = new Set(former);
  return (viewer) => {
    const readable = new Map(
      conversations
        .filter((conv) => sees(viewer, conv, ownerId))
        .map((conv) => [conv.id, conv])
    );
    const wrote = written.filter((w) => {
      const conv = readable.get(w.conversation_id);
      if (conv === undefined) {
        return false;
      }
      // A channel's messages from before the limit are the owner's alone.
      return (
        conv.kind === "dm" ||
        viewer.role === "owner" ||
        Number(w.last_at) >= limit
      );
    });
    const pairs = [...readable.values()].filter((conv) => conv.pair === true);
    return [
      ...wrote.map((w) => w.person_id),
      ...pairs
        .flatMap((conv) => conv.people ?? [])
        .map((p) => p.id)
        .filter((id) => isFormer.has(id)),
    ];
  };
}

async function inDocuments(
  c: PoolClient,
  former: string[],
  anyone: Person | undefined
): Promise<(viewer: Person) => string[]> {
  const filed = (await c.query<Filed>(FILED, [former])).rows;
  if (anyone === undefined || filed.length === 0) {
    return () => [];
  }
  // The team's folders are the same for every reader; a personal one is told by
  // its owner.
  const { folders } = await loadWorld(c, anyone);
  return (viewer) => {
    const visible = visibleFolderIds(viewer, folders);
    return filed
      .filter((f) => f.private_to === null || f.private_to === viewer.id)
      .filter((f) =>
        f.owner === null ? visible.has(f.folder_id) : f.owner === viewer.id
      )
      .map((f) => f.person_id);
  };
}

async function onBoards(
  c: PoolClient,
  former: string[],
  viewers: Person[]
): Promise<(viewer: Person) => string[]> {
  const { rows } = await c.query<OnBoard>(ON_BOARDS, [former]);
  if (rows.length === 0) {
    return () => [];
  }
  const { rows: places } = await c.query<OnBoard & { manager: boolean }>(
    "SELECT person_id, team_id, manager FROM team_people WHERE team_id = ANY($1) AND person_id = ANY($2)",
    [rows.map((r) => r.team_id), viewers.map((p) => p.id)]
  );
  return (viewer) => {
    const mine = new Map(
      places
        .filter((p) => p.person_id === viewer.id)
        .map((p) => [p.team_id, p.manager])
    );
    return rows
      .filter(
        (r) =>
          teamBoardRight(viewer.role, mine.get(r.team_id) ?? null) !== undefined
      )
      .map((r) => r.person_id);
  };
}

// Reads once, in the caller's transaction, and answers for each of `viewers`.
export async function formerNames(
  c: PoolClient,
  viewers: Person[],
  ownerId: string
): Promise<(viewer: Person) => FormerName[]> {
  const { rows: former } = await c.query<FormerName>(
    "SELECT id, name FROM people WHERE NOT active ORDER BY created_at, name"
  );
  if (former.length === 0 || viewers.length === 0) {
    return () => [];
  }
  const ids = former.map((p) => p.id);
  const said = await inConversations(c, ids, ownerId);
  const wiki = (await c.query<{ id: string; admins: boolean }>(WIKI, [ids]))
    .rows;
  const filed = await inDocuments(c, ids, viewers[0]);
  const boards = await onBoards(c, ids, viewers);
  return (viewer) => {
    const shown = new Set([
      ...said(viewer),
      ...wiki.filter((w) => !w.admins || isAdmin(viewer)).map((w) => w.id),
      ...filed(viewer),
      ...boards(viewer),
    ]);
    return former.filter((p) => shown.has(p.id));
  };
}
