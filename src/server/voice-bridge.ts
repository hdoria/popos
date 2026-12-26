// Where the voice service asks this server for what an agent needs in a call
// (docs/adr/0019-voz-dos-agentes.md). No person is signed in here: its token
// says only that it is that service, and what it may have is decided for each
// request by the call it names (src/core/postgres/agent-voice.ts). Nothing said
// here goes to a log.
import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { ReplyOutcome, ReplyTurn } from "../core/ai/service";
import type { AgentVoice, SpokenLine } from "../core/postgres/agent-voice";
import { VoiceRefusalError } from "../core/postgres/voice-refusal";
import type { VoiceRefusalCode } from "../core/postgres/voice-refusal";

const ROOT = "/voice-bridge";
const CONTEXT = /^\/voice-bridge\/calls\/(?<callId>[\w-]{1,64})\/context$/u;
const HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};
const BODY_MS = 10_000;
const BODY_BYTES = 1_000_000;
// Of one request, whatever its events: each is written while nobody may change
// who may do what here.
const LINES = 200;

const STATUS: Record<VoiceRefusalCode, number> = {
  "call.agent_not_in": 403,
  "call.ended": 409,
  "call.no_model": 409,
  "call.not_started": 409,
  "call.speaker": 403,
};

export interface VoiceBridge {
  token: string;
  voice: Pick<AgentVoice, "ask" | "context" | "reply" | "said">;
  // How long a body may take. Less, for a test.
  bodyMs?: number;
}

type Fields = Record<string, unknown>;

const isRecord = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isBridgePath = (path: string): boolean =>
  path.startsWith(`${ROOT}/`);

// Not in this shape: nothing of it is used.
class ShapeError extends Error {
  override name = "ShapeError";
}

function text(from: Fields, field: string, most: number, least = 1): string {
  const value = from[field];
  if (
    typeof value !== "string" ||
    value.length > most ||
    value.length < least ||
    // PostgreSQL stores none, and one would lose everything sent with it.
    value.includes("\0")
  ) {
    throw new ShapeError(field);
  }
  return value;
}

function whole(from: Fields, field: string, least: number, most: number) {
  const value = from[field];
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < least ||
    value > most
  ) {
    throw new ShapeError(field);
  }
  return value;
}

function list(from: Fields, field: string, most: number, least = 0): Fields[] {
  const value = from[field];
  if (!Array.isArray(value) || value.length > most || value.length < least) {
    throw new ShapeError(field);
  }
  return value.map((item: unknown) => {
    if (!isRecord(item)) {
      throw new ShapeError(field);
    }
    return item;
  });
}

const id = (from: Fields, field: string): string => text(from, field, 64);

function turnOf(message: Fields): ReplyTurn {
  const { role } = message;
  if (role !== "assistant" && role !== "user") {
    throw new ShapeError("role");
  }
  return { role, text: text(message, "content", 8000) };
}

// The words in these events, by call. The service tells of more than this server
// has a use for: whoever is in a call is known here from its own door.
function linesOf(body: Fields): Map<string, SpokenLine[]> {
  const said = new Map<string, SpokenLine[]>();
  let count = 0;
  for (const event of list(body, "events", 200)) {
    if (event.type === "utterances") {
      const callId = id(event, "callId");
      const lines = list(event, "items", LINES).map((item) => ({
        speaker: text(item, "speaker", 80),
        startMs: whole(item, "startMs", 0, 2 ** 31 - 1),
        text: text(item, "text", 4000, 0),
      }));
      count += lines.length;
      if (count > LINES) {
        throw new ShapeError("items");
      }
      said.set(callId, [...(said.get(callId) ?? []), ...lines]);
    }
  }
  return said;
}

// Undefined: not all of it came, or it is more than it may send.
async function sent(req: IncomingMessage, ms: number): Promise<unknown> {
  const late = setTimeout(() => {
    req.destroy();
  }, ms);
  const parts: Buffer[] = [];
  let size = 0;
  try {
    for await (const part of req) {
      if (!Buffer.isBuffer(part)) {
        return undefined;
      }
      size += part.length;
      if (size > BODY_BYTES) {
        return undefined;
      }
      parts.push(part);
    }
    const value: unknown = JSON.parse(Buffer.concat(parts).toString("utf-8"));
    return value;
  } catch {
    return undefined;
  } finally {
    clearTimeout(late);
  }
}

function answer(res: ServerResponse, status: number, body?: object): void {
  res.writeHead(status, { ...HEADERS, "content-type": "application/json" });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

const refuse = (res: ServerResponse, status: number, code: string): void => {
  answer(res, status, { error: { code } });
};

const digest = (value: string): Buffer =>
  createHash("sha256").update(value).digest();

// An agent's spoken answer, a line for each piece as it is written. Hanging up
// ends the call to the model.
async function speak(
  { voice }: VoiceBridge,
  body: Fields,
  res: ServerResponse
): Promise<void> {
  const notes =
    body.notes === undefined || body.notes === null
      ? ""
      : text(body, "notes", 8000, 0);
  const system = text(body, "system", 40_000);
  const asked = {
    agentId: id(body, "agentId"),
    callId: id(body, "callId"),
    input: list(body, "messages", 40, 1).map(turnOf),
    instructions: notes === "" ? system : `${system}\n\n${notes}`,
    maxOutputTokens: whole(body, "maxTokens", 1, 300),
  };
  const gone = new AbortController();
  res.once("close", () => {
    gone.abort();
  });
  let told = "";
  const line = (value: object): void => {
    if (!res.headersSent) {
      res.writeHead(200, {
        ...HEADERS,
        "content-type": "application/x-ndjson",
      });
    }
    res.write(`${JSON.stringify(value)}\n`);
  };
  // What was heard can't be taken back: an answer that starts over says no more.
  let astray = false;
  const wrote = (so: string): void => {
    astray ||= !so.startsWith(told);
    if (!astray && so !== told && !res.destroyed) {
      line({ delta: so.slice(told.length) });
      told = so;
    }
  };
  const outcome: ReplyOutcome = await voice.reply(asked, gone.signal, wrote);
  if (outcome.ok) {
    wrote(outcome.text);
  }
  if (res.destroyed) {
    return;
  }
  if (!outcome.ok && told === "") {
    refuse(res, 503, "provider_error");
    return;
  }
  line(outcome.ok && !astray ? { done: true } : { error: "reply_failed" });
  res.end();
}

async function route(
  bridge: VoiceBridge,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
): Promise<void> {
  const callId = CONTEXT.exec(url.pathname)?.groups?.callId;
  if (callId !== undefined && req.method === "GET") {
    const agentId = url.searchParams.get("agentId") ?? "";
    answer(res, 200, await bridge.voice.context(callId, agentId));
    return;
  }
  const what = url.pathname.slice(ROOT.length + 1);
  if (
    req.method !== "POST" ||
    (what !== "events" && what !== "handoff" && what !== "reply")
  ) {
    refuse(res, 404, "not_found");
    return;
  }
  const body = await sent(req, bridge.bodyMs ?? BODY_MS);
  if (!isRecord(body)) {
    throw new ShapeError("body");
  }
  if (what === "reply") {
    await speak(bridge, body, res);
  } else if (what === "handoff") {
    const messageId = await bridge.voice.ask({
      agentId: id(body, "agentId"),
      callId: id(body, "callId"),
      speaker: text(body, "speaker", 80),
      text: text(body, "text", 4000),
    });
    answer(res, 200, { messageId });
  } else {
    for (const [call, lines] of linesOf(body)) {
      // oxlint-disable-next-line no-await-in-loop -- in the order they were told
      await bridge.voice.said(call, lines);
    }
    answer(res, 200, { ok: true });
  }
}

// The caller answers with 503 to what fails for any other reason.
export async function answerVoice(
  bridge: VoiceBridge,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
): Promise<void> {
  const offered = req.headers.authorization?.replace(/^Bearer /u, "") ?? "";
  if (!timingSafeEqual(digest(offered), digest(bridge.token))) {
    refuse(res, 401, "unauthorized");
    return;
  }
  try {
    await route(bridge, req, res, url);
  } catch (error) {
    if (res.headersSent || res.destroyed) {
      res.destroy();
    } else if (error instanceof ShapeError) {
      refuse(res, 400, "invalid_request");
    } else if (error instanceof VoiceRefusalError) {
      refuse(res, STATUS[error.code], error.code);
    } else {
      throw error;
    }
  }
}
