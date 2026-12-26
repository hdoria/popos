// What the voice service asks of this server while an agent is in a call
// (docs/adr/0019-voz-dos-agentes.md): who the agent is, what it answers, what
// was said, and the work asked of it there. The service hears and speaks. Here
// is decided, for each request and from the database, whether the call is open,
// whether its person is still in it and still may talk to that agent.
//
// A spoken answer is short and does nothing: the agent's model and instructions,
// and the words of this conversation, with no tool and nothing the agent knows
// in private. What takes work is an ordinary message of the person, answered by
// agent-replies.ts with its limits and approvals, and the agent says in the call
// how it ended.
import { randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";

import { failureNote } from "../../shared/agents";
import type { AgentRecord } from "../../shared/agents";
import { L } from "../../shared/lang";
import type { Conversation, Message, Person } from "../../shared/types";
import { askAloud } from "../ai/call-time";
import type { Listening } from "../ai/call-time";
import type { AgentService, ReplyOutcome, ReplyTurn } from "../ai/service";
import { withoutGoal } from "../job-goal";
import { replyThread } from "../message-routing";
import type { NewMessage } from "../message-routing";
import { aloud, firstSentences, unlabeled } from "../spoken";
import { shareAdministration } from "./administration";
import type { AgentReplies } from "./agent-replies";
import { measuredService } from "./ai-services";
import type { AiServices } from "./ai-services";
import { agentOnCall, mayStay } from "./call-access";
import { seatsIn } from "./call-store";
import { place, readers } from "./chat";
import type { ChatDelivery, PostgresChat } from "./chat";
import { drizzleOn } from "./drizzle";
import { insertMessage } from "./message-store";
import { still, transaction } from "./transaction";
import { VoiceRefusalError } from "./voice-refusal";

const RECENT = 20;
// Of what the agent says of a piece of work: the rest is in the conversation.
const SAID = 600;
const LONGEST = 4000;
// How long after a call its last words may still come, however long its room
// takes to close.
const LAST_WORDS_MS = 60_000;
// The voice service gives up on an answer that is silent for 30 seconds.
const LISTENING: Listening = { firstWordMs: 8000, silenceMs: 25_000 };
// Work is asked for with the words just said: the same ones said long before
// were another request, or none.
const JUST_SAID_MS = 60_000;
// How many of the last calls to end are known to have ended.
const ENDED_KEPT = 1000;
// An announcement that the person cut short is known by its first words. With
// fewer, it may as well be something else the agent said.
const KNOWN_BY = 3;

export interface SpokenLine {
  // `u:` a person, `a:` an agent.
  speaker: string;
  startMs: number;
  text: string;
}

export interface VoiceContext {
  agent: { computer: false; name: string; persona: string; role: string };
  call: {
    channelId: string;
    kind: "dm";
    orgId: string;
    recording: false;
    title: string;
  };
  cameraRooms: [];
  names: string[];
  org: { context: ""; name: string };
  recentChat: { at: string; identity: string; text: string }[];
  roster: { identity: string; kind: "agent" | "person"; name: string }[];
}

interface Options {
  // The name of the installation and its id.
  installation: { id: string; name: string };
  // How long someone waits for the agent to speak. Unset: LISTENING.
  listening?: Listening;
  // What the voice service could not be told.
  failed?: (error: unknown) => void;
  // Has the agent say this in the call. Without words, it only stops looking
  // busy.
  say: (callId: string, agentId: string, text: string) => Promise<void>;
  services: AiServices;
}

// Someone in a call with an agent, as the database says it is now.
interface OnCall {
  agent: AgentRecord;
  at: Awaited<ReturnType<typeof place>>;
  callId: string;
  conversation: Conversation;
  person: Person;
}

interface AskRow {
  agent_id: string;
  approval: boolean;
  call_id: string;
  question: boolean;
  status: "cancelled" | "done" | "failed" | "refused";
  text: string | null;
}

// The voice service doesn't know of the cards: without this the agent takes a
// spoken yes for a new request.
const CARD_WAITS =
  "Something you asked to do waits for this person's decision, on a card in the conversation. Only the buttons on that card decide it, never what is said here. If they say yes or no to it out loud, tell them to use the card, and hand nothing off for it.";

const PERSON = "u:";
const AGENT = "a:";

// What the agent says in the call of the work it was asked for.
function outcomeAloud(row: AskRow): string {
  if (row.status === "failed" || row.status === "refused") {
    return L("core.calls.askFailed");
  }
  if (row.approval) {
    return L("core.calls.askWaits");
  }
  if (row.status === "cancelled" || row.text === null) {
    return "";
  }
  const { cut, text } = firstSentences(aloud(row.text), SAID);
  if (row.question) {
    return `${text} ${L("core.calls.answerThere")}`;
  }
  return cut || text === ""
    ? `${text} ${L("core.calls.restThere")}`.trim()
    : text;
}

const sameWords = (text: string): string =>
  text
    .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .toLowerCase();

// The service puts the speaker's name before each line, as in a call of many.
// With one person there, the agent only copies it, and says it out loud.
const unnamed = (turn: ReplyTurn, name: string): ReplyTurn =>
  turn.role === "user"
    ? {
        ...turn,
        text: turn.text
          .split("\n")
          .map((line) =>
            line.startsWith(`${name}: `) ? line.slice(name.length + 2) : line
          )
          .join("\n"),
      }
    : turn;

// Told by the voice service that each line begins with who said it, a model was
// seen to begin with the person nine times in ten. Told otherwise, it answered in
// a word. What is held back here is no word yet for whoever counts the silence.
const nameless = (service: AgentService, name: string): AgentService => ({
  ...service,
  reply: async (request, signal) => {
    const outcome = await service.reply(
      {
        ...request,
        wrote: (text) => {
          const words = unlabeled(text, name);
          if (words !== undefined && words !== "") {
            request.wrote?.(words);
          }
        },
      },
      signal
    );
    return outcome.ok
      ? { ...outcome, text: unlabeled(outcome.text, name) ?? outcome.text }
      : outcome;
  },
});

// Nobody is left in silence: what kept an answer from starting is said in its
// place.
const inPlace = (
  ...why: Parameters<typeof failureNote>
): ReplyOutcome & { ok: true } => ({
  cut: false,
  ok: true,
  text: failureNote(...why),
});

async function answerAloud(
  service: AgentService,
  request: Parameters<typeof askAloud>[1],
  listening: Listening,
  signal: AbortSignal
): Promise<ReplyOutcome> {
  const { outcome, said } = await askAloud(service, request, listening, signal);
  if (
    outcome.ok ||
    said ||
    signal.aborted ||
    (await request.still?.()) !== true
  ) {
    return outcome;
  }
  return inPlace(outcome.reason, outcome.until);
}

// Who is in this call with whom, while both may be. `closing`: also in the
// moment after it ended, for the last words said in it.
async function onLine(
  c: PoolClient,
  callId: string,
  when: "closing" | "open"
): Promise<OnCall | undefined> {
  await shareAdministration(c);
  const { rows } = await c.query<{ conversation_id: string; owner: string }>(
    `SELECT k.conversation_id, v.owner FROM calls k JOIN conversations v ON v.id = k.conversation_id
      WHERE k.id = $1 AND v.kind = 'dm' AND v.owner IS NOT NULL AND k.state = ANY($2)`,
    [callId, when === "open" ? ["open"] : ["open", "ending"]]
  );
  const [call] = rows;
  if (call === undefined) {
    return undefined;
  }
  const at = await place(
    c,
    call.owner,
    call.conversation_id,
    when === "open" ? "FOR SHARE" : "FOR NO KEY UPDATE"
  );
  const { conversation, person } = at;
  if (conversation === undefined || person === undefined) {
    return undefined;
  }
  if (when === "open") {
    const seats = await seatsIn(c, callId);
    const may = await mayStay(c, at, conversation, seats, true);
    if (!seats.has(person.id) || !may.has(person.id)) {
      return undefined;
    }
  }
  const agent = await agentOnCall(c, person, conversation);
  return agent && { agent, at, callId, conversation, person };
}

async function onCall(
  c: PoolClient,
  callId: string,
  agentId: string
): Promise<OnCall> {
  const on = await onLine(c, callId, "open");
  if (on === undefined) {
    throw new VoiceRefusalError("call.ended");
  }
  if (on.agent.id !== agentId) {
    throw new VoiceRefusalError("call.agent_not_in");
  }
  return on;
}

export class AgentVoice {
  private readonly pool: Pool;
  private readonly chat: PostgresChat;
  private readonly replies: AgentReplies;
  private readonly o: Options;
  // The answer each call waits for: one at a time, the last one asked for.
  private readonly answering = new Map<string, AbortController>();
  // When each call was over, as far as this server saw.
  private readonly endedAt = new Map<string, number>();
  // What this server had an agent say in each call. It is in the conversation
  // already, so hearing it said writes nothing: once, at the time it was heard.
  private readonly told = new Map<
    string,
    { heardAt?: number; words: string }[]
  >();

  constructor(
    pool: Pool,
    chat: PostgresChat,
    replies: AgentReplies,
    o: Options
  ) {
    this.pool = pool;
    this.chat = chat;
    this.replies = replies;
    this.o = o;
  }

  async context(callId: string, agentId: string): Promise<VoiceContext> {
    return await transaction(this.pool, async (c) => {
      const { agent, conversation, person } = await onCall(c, callId, agentId);
      // What was said in this call the service has by heart.
      const { rows } = await c.query<{
        at: string;
        author_id: string;
        author_kind: string;
        text: string;
      }>(
        `SELECT m.author_kind, m.author_id, m.text, m.at FROM messages m
          WHERE m.conversation_id = $1 AND m.author_kind IN ('person', 'agent') AND m.thread_id IS NULL
            AND m.deleted_at IS NULL AND m.text <> ''
            AND NOT EXISTS (SELECT 1 FROM spoken_lines s WHERE s.message_id = m.id AND s.call_id = $2)
          ORDER BY m.seq DESC LIMIT $3`,
        [conversation.id, callId, RECENT]
      );
      return {
        agent: {
          computer: false,
          name: agent.name,
          persona: agent.instructions,
          role: agent.role ?? "",
        },
        call: {
          channelId: conversation.id,
          kind: "dm",
          orgId: this.o.installation.id,
          recording: false,
          title: agent.name,
        },
        cameraRooms: [],
        // What the transcription leans toward: only the two of them, since these
        // names go to an outside service.
        names: [agent.name, person.name],
        org: { context: "", name: this.o.installation.name },
        recentChat: rows.toReversed().map((m) => ({
          at: new Date(Number(m.at)).toISOString(),
          identity: `${m.author_kind === "agent" ? AGENT : PERSON}${m.author_id}`,
          text: m.text.slice(0, LONGEST),
        })),
        roster: [
          {
            identity: PERSON + person.id,
            kind: "person",
            name: person.name,
          },
          { identity: AGENT + agent.id, kind: "agent", name: agent.name },
        ],
      };
    });
  }

  // The agent's answer, told to `wrote` as it is written, always whole so far.
  async reply(
    p: {
      agentId: string;
      callId: string;
      input: ReplyTurn[];
      instructions: string;
      maxOutputTokens: number;
    },
    signal: AbortSignal,
    wrote: (text: string) => void
  ): Promise<ReplyOutcome> {
    const { agentId, callId, input, instructions, maxOutputTokens } = p;
    const { card, person, service } = await transaction(
      this.pool,
      async (c) => {
        const on = await onCall(c, callId, agentId);
        const { rowCount } = await c.query(
          `SELECT 1 FROM tool_approvals
          WHERE conversation_id = $1 AND agent_id = $2 AND requested_by = $3 AND status = 'pending' AND expires_at > $4
          LIMIT 1`,
          [on.conversation.id, agentId, on.person.id, Date.now()]
        );
        return {
          card: rowCount !== 0,
          person: on.person,
          service: await measuredService(
            this.o.services,
            drizzleOn(c),
            { personId: on.person.id, purpose: "call-reply" },
            on.agent.ai ?? null
          ),
        };
      }
    );
    if (typeof service === "string") {
      return inPlace(service);
    }
    const mine = new AbortController();
    this.answering.get(callId)?.abort();
    this.answering.set(callId, mine);
    try {
      return await answerAloud(
        nameless(service, person.name),
        {
          asker: person.name,
          input: input.map((turn) => unnamed(turn, person.name)),
          instructions: card
            ? `${instructions}\n\n${CARD_WAITS}`
            : instructions,
          maxOutputTokens,
          still: still(this.pool, async (c) => {
            await onCall(c, callId, agentId);
            return true;
          }),
          wrote,
        },
        this.o.listening ?? LISTENING,
        AbortSignal.any([signal, mine.signal])
      );
    } finally {
      if (this.answering.get(callId) === mine) {
        this.answering.delete(callId);
      }
    }
  }

  // Lines that were said, each a message of the conversation from now on. One
  // told before, of someone not in the call or of a call that isn't there writes
  // nothing.
  async said(callId: string, lines: SpokenLine[]): Promise<void> {
    const over = this.endedAt.get(callId);
    if (over !== undefined && Date.now() - over > LAST_WORDS_MS) {
      return;
    }
    const conversationId = await this.conversationOf(callId);
    if (conversationId === undefined) {
      return;
    }
    await this.chat.changeChannel(conversationId, async (c) => {
      const on = await onLine(c, callId, "closing");
      const events: ChatDelivery[] = [];
      if (on === undefined) {
        return events;
      }
      for (const line of lines) {
        // oxlint-disable-next-line no-await-in-loop -- in the order they were said, on one connection
        const written = await this.write(c, on, line);
        events.push(...(written?.events ?? []));
      }
      return events;
    });
  }

  // Work the person asked for: what they said, as a message of theirs that calls
  // the agent. Asked twice while it is being done, it is the same one. Returns
  // the message.
  async ask(p: {
    agentId: string;
    callId: string;
    speaker: string;
    text: string;
  }): Promise<string> {
    const { agentId, callId } = p;
    const conversationId = await this.conversationOf(callId);
    if (conversationId === undefined) {
      throw new VoiceRefusalError("call.ended");
    }
    let asked: Message | undefined;
    try {
      await this.chat.changeChannel(conversationId, async (c) => {
        const on = await onCall(c, callId, agentId);
        if (p.speaker !== PERSON + on.person.id) {
          throw new VoiceRefusalError("call.speaker");
        }
        const { events, message } = await this.lineFor(c, on, p.text);
        await this.queue(c, on, message);
        asked = message;
        return events;
      });
    } catch (error) {
      if (
        !(error instanceof VoiceRefusalError) ||
        error.code === "call.not_started"
      ) {
        // The agent has just said it is on it.
        void this.tell(callId, agentId, L("core.calls.askRefused"));
      }
      throw error instanceof VoiceRefusalError
        ? error
        : new VoiceRefusalError("call.not_started");
    }
    if (asked === undefined) {
      throw new VoiceRefusalError("call.not_started");
    }
    this.replies.committed(asked);
    return asked.id;
  }

  // Replies there changed: what was asked for in a call and has ended is said in
  // it, once.
  async changed(conversationId: string): Promise<void> {
    try {
      const { rows } = await this.pool.query<AskRow>(
        `WITH over AS (
           DELETE FROM call_asks a USING calls k, agent_replies r
            WHERE k.id = a.call_id AND r.id = a.reply_id AND k.conversation_id = $1
              AND r.status IN ('done', 'failed', 'refused', 'cancelled')
            RETURNING a.call_id, r.id, r.agent_id, r.status, r.answer_id
         )
         SELECT o.call_id, o.agent_id, o.status, m.text,
                EXISTS (SELECT 1 FROM tool_approvals t WHERE t.reply_id = o.id AND t.status = 'pending') AS approval,
                EXISTS (SELECT 1 FROM agent_questions q WHERE q.reply_id = o.id AND q.status = 'open') AS question
           FROM over o LEFT JOIN messages m ON m.id = o.answer_id`,
        [conversationId]
      );
      await Promise.all(
        rows.map(async (row) => {
          await this.tell(row.call_id, row.agent_id, outcomeAloud(row));
        })
      );
    } catch (error) {
      this.o.failed?.(error);
    }
  }

  // The call is over: nobody waits for its answer. Told again each time its room
  // is tried, it ended the first time.
  ended(callId: string): void {
    this.answering.get(callId)?.abort();
    const first = this.endedAt.get(callId);
    // One whose room is still being closed goes back to the end, where it is
    // kept, and the oldest are forgotten.
    this.endedAt.delete(callId);
    this.endedAt.set(callId, first ?? Date.now());
    if (this.endedAt.size > ENDED_KEPT) {
      const [oldest] = this.endedAt.keys();
      this.endedAt.delete(oldest ?? "");
    }
    if (first !== undefined) {
      return;
    }
    setTimeout(() => {
      this.told.delete(callId);
    }, LAST_WORDS_MS).unref();
  }

  // Once more if it fails: until it hears back, the agent looks busy.
  private async tell(
    callId: string,
    agentId: string,
    text: string
  ): Promise<void> {
    if (text !== "") {
      this.told.set(callId, [
        ...(this.told.get(callId) ?? []),
        { words: sameWords(text) },
      ]);
    }
    try {
      await this.o.say(callId, agentId, text);
    } catch {
      try {
        await this.o.say(callId, agentId, text);
      } catch (error) {
        this.o.failed?.(error);
      }
    }
  }

  private async conversationOf(callId: string): Promise<string | undefined> {
    const { rows } = await this.pool.query<{ conversation_id: string }>(
      "SELECT conversation_id FROM calls WHERE id = $1 AND state <> 'opening' AND conversation_id IS NOT NULL",
      [callId]
    );
    return rows[0]?.conversation_id;
  }

  private async write(
    c: PoolClient,
    on: OnCall,
    line: Omit<SpokenLine, "startMs"> & { startMs: number | null }
  ): Promise<{ events: ChatDelivery[]; message: Message } | undefined> {
    const { agent, at, callId, conversation, person } = on;
    const byAgent = line.speaker === AGENT + agent.id;
    const text = withoutGoal(line.text.trim()).slice(0, LONGEST);
    if (text === "" || (!byAgent && line.speaker !== PERSON + person.id)) {
      return undefined;
    }
    if (byAgent && this.toldBefore(callId, text, line.startMs)) {
      return undefined;
    }
    // Its conversation's row is held: nobody writes the same one meanwhile.
    const { rowCount } = await c.query(
      "SELECT 1 FROM spoken_lines WHERE call_id = $1 AND by_agent = $2 AND start_ms = $3",
      [callId, byAgent, line.startMs]
    );
    if (rowCount !== 0) {
      return undefined;
    }
    if (!byAgent && line.startMs !== null) {
      // The line that lineFor wrote first, told of only now.
      const { rowCount: known } = await c.query(
        `UPDATE spoken_lines SET start_ms = $2 WHERE message_id = (
           SELECT m.id FROM spoken_lines s JOIN messages m ON m.id = s.message_id
            WHERE s.call_id = $1 AND NOT s.by_agent AND s.start_ms IS NULL AND m.text = $3
            ORDER BY m.seq LIMIT 1)`,
        [callId, line.startMs, text]
      );
      if (known !== 0) {
        return undefined;
      }
    }
    const message: NewMessage = {
      at: Date.now(),
      author: byAgent
        ? { id: agent.id, kind: "agent" }
        : { id: person.id, kind: "person" },
      conversationId: conversation.id,
      id: randomUUID(),
      spoken: true,
      text,
    };
    // Nobody's news: whoever it is for was there when it was said.
    await insertMessage(c, message, []);
    await c.query(
      "INSERT INTO spoken_lines (message_id, call_id, by_agent, start_ms) VALUES ($1, $2, $3, $4)",
      [message.id, callId, byAgent, line.startMs]
    );
    return {
      events: readers(at, conversation).map(({ id }) => ({
        event: { message, type: "message" },
        to: id,
      })),
      message,
    };
  }

  // Said whole, or cut short by the person speaking.
  private toldBefore(
    callId: string,
    text: string,
    startMs: number | null
  ): boolean {
    if (startMs === null) {
      return false;
    }
    const told = this.told.get(callId) ?? [];
    const words = sameWords(text);
    const known = words.split(" ").length >= KNOWN_BY;
    const unheard = told.filter((one) => one.heardAt === undefined);
    const said =
      told.find((one) => one.heardAt === startMs) ??
      unheard.find((one) => one.words === words) ??
      unheard.find((one) => known && one.words.startsWith(words));
    if (said === undefined) {
      return false;
    }
    said.heardAt = startMs;
    return true;
  }

  // The message with these words, just said, which the service tells of first.
  // Written now if that never came, or if the work it asked for is over: they
  // ask again.
  private async lineFor(
    c: PoolClient,
    on: OnCall,
    text: string
  ): Promise<{ events: ChatDelivery[]; message: Message }> {
    const words = withoutGoal(text.trim()).slice(0, LONGEST);
    const { rows } = await c.query<{ at: string; id: string }>(
      `WITH last AS (
         SELECT m.id, m.at FROM spoken_lines s JOIN messages m ON m.id = s.message_id
          WHERE s.call_id = $1 AND NOT s.by_agent AND m.text = $2 AND m.deleted_at IS NULL
          ORDER BY m.seq DESC LIMIT 1
       )
       SELECT id, at FROM last
        WHERE CASE WHEN EXISTS (SELECT 1 FROM agent_replies r WHERE r.request_id = last.id)
                THEN NOT EXISTS (SELECT 1 FROM agent_replies r WHERE r.request_id = last.id AND r.status NOT IN ('pending', 'running'))
                ELSE last.at > $3 END`,
      [on.callId, words, Date.now() - JUST_SAID_MS]
    );
    const [found] = rows;
    if (found) {
      return {
        events: [],
        message: {
          at: Number(found.at),
          author: { id: on.person.id, kind: "person" },
          conversationId: on.conversation.id,
          id: found.id,
          spoken: true,
          text: words,
        },
      };
    }
    const written = await this.write(c, on, {
      speaker: PERSON + on.person.id,
      startMs: null,
      text,
    });
    if (written === undefined) {
      throw new VoiceRefusalError("call.not_started");
    }
    return written;
  }

  private async queue(
    c: PoolClient,
    { at, callId, conversation, person }: OnCall,
    message: Message
  ): Promise<void> {
    const waiting = async (): Promise<string | undefined> => {
      const { rows } = await c.query<{ id: string }>(
        "SELECT id FROM agent_replies WHERE request_id = $1 AND parent_reply_id IS NULL",
        [message.id]
      );
      return rows[0]?.id;
    };
    if ((await waiting()) !== undefined) {
      return;
    }
    const team = at.everyone.length > 1;
    await this.replies.sent(
      c,
      {
        conversation,
        message,
        ownerId: at.ownerId,
        person,
        replyThreadId: replyThread(conversation, message, team),
        team,
      },
      Date.now()
    );
    const replyId = await waiting();
    if (replyId === undefined) {
      throw new VoiceRefusalError("call.not_started");
    }
    await c.query("INSERT INTO call_asks (reply_id, call_id) VALUES ($1, $2)", [
      replyId,
      callId,
    ]);
  }
}
