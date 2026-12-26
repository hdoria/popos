// What the runner's link and a PopOS server say to each other
// (docs/adr/0016). The link always asks, over HTTPS, and holds each question
// open until there is something to do, so nothing has to reach the machine it
// runs on. The server uses this file too, and checks what a link says as it
// would anyone's.
//   POST /runner/next           what it has; answered with what to do
//   POST /runner/file?job=…     the bytes to put in a box
//   POST /runner/answer?job=…   how a job went: JSON, or a file's bytes
import type { BoxProblem } from "./box-error.ts";
import { boxRequest, isBoxKind, isBoxRefusal, isRecord } from "./protocol.ts";
import type { BoxKind, BoxRequest } from "./protocol.ts";

export const WIRE = {
  boxes: 64,
  // In one answer. The rest wait for the next one.
  jobs: 200,
  // Without a word for this long, each side takes the other for gone, and
  // every environment between them ends.
  lostMs: 60_000,
  name: 64,
  // As many as a link with every box busy has under way, and room to spare.
  requests: 200,
  // Which link is asking. A key opens one at a time.
  who: "x-popos-link",
  // How long the server holds a question with nothing to answer.
  waitMs: 25_000,
} as const;

// What a server gives a runner, once. Nothing else is even looked up.
export const RUNNER_KEY = /^popos-runner-[\w-]{43}$/u;

// Undefined: not an address a key may be sent to. Without https anyone on the
// way could read it, so only this machine and names that never leave a private
// network go without.
export function serverUrl(text: string): URL | undefined {
  if (!URL.canParse(text)) {
    return undefined;
  }
  const url = new URL(text);
  const near = /^(?:[^.:[\]]+|.+\.internal|127\.[\d.]+|\[::1\])$/u;
  const plain = url.protocol === "http:" && near.test(url.hostname);
  if (url.username !== "" || (url.protocol !== "https:" && !plain)) {
    return undefined;
  }
  // It may be in a folder of an address.
  return new URL(`${url.origin}${url.pathname.replace(/\/*$/u, "/")}`);
}

// How a box did in its last check. closed: it may be used. open: it reaches
// something it shouldn't. silent: it didn't answer, or not in time.
export const BOX_STANDINGS = ["closed", "open", "silent"] as const;
export type BoxStanding = (typeof BOX_STANDINGS)[number];

export interface BoxState {
  kind: BoxKind;
  name: string;
  standing: BoxStanding;
}

export type JobRequest = Exclude<BoxRequest, { op: "close" }>;
export type Job = JobRequest & { id: string; kind: BoxKind };

// hold: every environment that should still be open. The link ends any other,
// so an order that got lost is made good by the next one.
export interface Next {
  hold: string[];
  jobs: Job[];
}

// What a link says each time it asks. hold: as it last heard it. An answer lost
// on its way leaves it with an old one, and nobody else can tell.
export interface Question {
  boxes: BoxState[];
  // Undefined: a link from before it said so.
  got?: Got | undefined;
  hold: string[];
}

// jobs: the ids of those in the last answer it heard, so what else was sent is
// lost. nth: which of its questions this is, from 1, since one that took long on
// its way can be read after another it asked later.
export interface Got {
  jobs: string[];
  nth: number;
}

// unsafe: every box it could use reaches something it shouldn't.
export type JobProblem = BoxProblem | "unsafe";

export class JobError extends Error {
  override name = "JobError";
  readonly code: JobProblem;

  constructor(code: JobProblem) {
    super(`The computer answered: ${code}`);
    this.code = code;
  }
}

export const isJobProblem = (v: unknown): v is JobProblem =>
  isBoxRefusal(v) || v === "away" || v === "broken" || v === "unsafe";

const ID = /^[\w-]{1,64}$/u;

export const isWireId = (v: unknown): v is string =>
  typeof v === "string" && ID.test(v);

const listOf = <T>(
  v: unknown,
  one: (item: unknown) => T | undefined
): T[] | undefined => {
  if (!Array.isArray(v)) {
    return undefined;
  }
  const found = v.map(one);
  return found.every((item) => item !== undefined) ? found : undefined;
};

const stateOf = (v: unknown): BoxState | undefined => {
  if (!isRecord(v) || typeof v.name !== "string") {
    return undefined;
  }
  const { kind, name } = v;
  const standing = BOX_STANDINGS.find((s) => s === v.standing);
  return isBoxKind(kind) && name.length <= WIRE.name && standing !== undefined
    ? { kind, name, standing }
    : undefined;
};

const wireId = (v: unknown): string | undefined =>
  isWireId(v) ? v : undefined;

const gotOf = (v: unknown): Got | undefined => {
  if (!isRecord(v)) {
    return undefined;
  }
  const jobs = listOf(v.jobs, wireId);
  const nth = Number.isSafeInteger(v.nth) ? Number(v.nth) : 0;
  return jobs !== undefined && jobs.length <= WIRE.jobs && nth > 0
    ? { jobs, nth }
    : undefined;
};

// Undefined: not a question of a link.
export function questionOf(v: unknown): Question | undefined {
  if (!isRecord(v)) {
    return undefined;
  }
  const boxes = listOf(v.boxes, stateOf);
  const hold = listOf(v.hold, wireId);
  const got = gotOf(v.got);
  return boxes !== undefined &&
    hold !== undefined &&
    boxes.length <= WIRE.boxes &&
    (got !== undefined || v.got === undefined)
    ? { boxes, got, hold }
    : undefined;
}

const jobOf = (v: unknown): Job | undefined => {
  const request = boxRequest(v);
  return isRecord(v) &&
    isWireId(v.id) &&
    isBoxKind(v.kind) &&
    request !== undefined &&
    request.op !== "close"
    ? { ...request, id: v.id, kind: v.kind }
    : undefined;
};

// Undefined: not an answer of a server this link knows how to talk to. A job it
// doesn't know is left out: it says so with its next question, and the server
// gives up on that one alone.
export function nextOf(v: unknown): Next | undefined {
  if (!isRecord(v)) {
    return undefined;
  }
  const hold = listOf(v.hold, wireId);
  return hold !== undefined && Array.isArray(v.jobs)
    ? { hold, jobs: v.jobs.flatMap((job) => jobOf(job) ?? []) }
    : undefined;
}
