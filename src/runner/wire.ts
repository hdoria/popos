// What the runner's link and a PopOS server say to each other
// (docs/adr/0016). The link always asks, over HTTPS, and holds each question
// open until there is something to do, so nothing has to reach the machine it
// runs on. The server uses this file too, and checks what a link says as it
// would anyone's.
//   POST /runner/next           what it has; answered with what to do
//   POST /runner/file?job=…     the bytes to put in a box
//   POST /runner/answer?job=…   how a job went: JSON, or a file's bytes
//   POST /runner/reach?env=…    where a box's code wants to go; whether it may
import type { BoxProblem } from "./box-error.ts";
import { boxRequest, isBoxKind, isBoxRefusal, isRecord } from "./protocol.ts";
import type { BoxKind, BoxRequest } from "./protocol.ts";

export const WIRE = {
  boxes: 64,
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

export type JobRequest = Exclude<BoxRequest, { op: "close" | "out" }>;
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
  hold: string[];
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

const envOf = (v: unknown): string | undefined => (isWireId(v) ? v : undefined);

// Undefined: not a question of a link.
export function questionOf(v: unknown): Question | undefined {
  const boxes = isRecord(v) ? listOf(v.boxes, stateOf) : undefined;
  const hold = isRecord(v) ? listOf(v.hold, envOf) : undefined;
  return boxes !== undefined && hold !== undefined && boxes.length <= WIRE.boxes
    ? { boxes, hold }
    : undefined;
}

const jobOf = (v: unknown): Job | undefined => {
  const request = boxRequest(v);
  return isRecord(v) &&
    isWireId(v.id) &&
    isBoxKind(v.kind) &&
    request !== undefined &&
    request.op !== "close" &&
    request.op !== "out"
    ? { ...request, id: v.id, kind: v.kind }
    : undefined;
};

// Undefined: not an answer of a server this link knows how to talk to. A job it
// doesn't know is left out, and the server gives up on that one alone.
export function nextOf(v: unknown): Next | undefined {
  if (!isRecord(v)) {
    return undefined;
  }
  const hold = listOf(v.hold, envOf);
  return hold !== undefined && Array.isArray(v.jobs)
    ? { hold, jobs: v.jobs.flatMap((job) => jobOf(job) ?? []) }
    : undefined;
}

// Why a box's code was not let out to a place. inside: it is of the runner's
// own network, or the server itself. list: not among the installation's allowed
// destinations. much: the environment has sent and received all it may. port:
// not a web address's, and no list names it.
export const REFUSED_FOR = ["inside", "list", "much", "port"] as const;
export type RefusedFor = (typeof REFUSED_FOR)[number];

export interface Refused {
  place: string;
  why: RefusedFor;
}

// Of the ones a script was refused, the most that are told.
export const REFUSED_TOLD = 10;
const PLACE = /^[\w.:[\]-]{1,262}$/u;

const refusedOne = (v: unknown): Refused | undefined => {
  const why = isRecord(v) && REFUSED_FOR.find((r) => r === v.why);
  return isRecord(v) &&
    typeof v.place === "string" &&
    PLACE.test(v.place) &&
    typeof why === "string"
    ? { place: v.place, why }
    : undefined;
};

// What a link says was refused while a script ran. A place is a name the code
// chose, so only what a name may have is taken.
export const refusedOf = (v: unknown): Refused[] =>
  Array.isArray(v)
    ? v.slice(0, REFUSED_TOLD).flatMap((one) => refusedOne(one) ?? [])
    : [];

// The name in an address, an IPv6 one without its brackets.
export const bareName = (url: URL | string): string =>
  new URL(url).hostname.replaceAll(/^\[|\]$/gu, "");

// The address of a place, as both sides write it: https, but for port 80.
// Undefined: not one.
export function placeUrl(host: string, port: number): URL | undefined {
  const text = `${port === 80 ? "http" : "https"}://${host}:${port}/`;
  const url = URL.canParse(text) ? new URL(text) : undefined;
  return url?.href === `${url?.origin}/` ? url : undefined;
}

// What a server says of a place. server: what people call it, whose address the
// code is kept from too.
export interface Verdict {
  may: RefusedFor | "yes";
  server?: string;
}

// Undefined: not an answer.
export function verdictOf(v: unknown): Verdict | undefined {
  const may =
    isRecord(v) &&
    (["yes", ...REFUSED_FOR] as const).find((said) => said === v.may);
  if (!isRecord(v) || typeof may !== "string") {
    return undefined;
  }
  const { server } = v;
  if (server === undefined) {
    return { may };
  }
  // Not a no: a server that names itself badly would leave a hole.
  return typeof server === "string" && PLACE.test(server)
    ? { may, server }
    : undefined;
}
