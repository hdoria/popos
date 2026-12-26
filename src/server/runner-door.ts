// Where a runner's link talks to this server (src/runner/wire.ts,
// docs/agent-computers.md). No person is signed in here: the key alone says
// which runner it is, and is looked up again on every request, so one taken
// away opens nothing from then on. Nothing said here goes to a log.
import type { IncomingMessage, ServerResponse } from "node:http";

import type { RunnerLine } from "../core/runners/line.ts";
import type { Runners } from "../core/runners/runners.ts";
import { BOX_LIMITS, isRecord } from "../runner/protocol.ts";
import {
  isJobProblem,
  bareName,
  isWireId,
  placeUrl,
  questionOf,
  RUNNER_KEY,
  WIRE,
} from "../runner/wire.ts";

const PATHS = new Set([
  "/runner/answer",
  "/runner/file",
  "/runner/next",
  "/runner/reach",
]);
const HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};
const BYTES = "application/octet-stream";
const BODY_MS = 60_000;
// What a link says when it asks.
const STATE = 64_000;
const PLACE = 2000;

export interface RunnerDoor {
  // The runner this key was made for, if it still is one.
  runnerOf: (key: string) => Promise<string | undefined>;
  runners: Runners;
  // How long a body may take, either way. Less, for a test.
  bodyMs?: number;
  // The address people open the server at.
  server?: string;
}

export const isRunnerPath = (path: string): boolean => PATHS.has(path);

const end = (res: ServerResponse, status: number): void => {
  res.writeHead(status, HEADERS).end();
};

// cut: not all of it came, or not in time. long: more than it may send.
async function sent(
  req: IncomingMessage,
  most: number,
  ms: number
): Promise<Buffer | "cut" | "long"> {
  const late = setTimeout(() => {
    req.destroy();
  }, ms);
  const parts: Buffer[] = [];
  let size = 0;
  try {
    for await (const part of req) {
      if (!Buffer.isBuffer(part)) {
        return "cut";
      }
      size += part.length;
      if (size > most) {
        return "long";
      }
      parts.push(part);
    }
  } catch {
    return "cut";
  } finally {
    clearTimeout(late);
  }
  return Buffer.concat(parts);
}

const read = (body: Buffer): unknown => {
  try {
    const value: unknown = JSON.parse(body.toString("utf-8"));
    return value;
  } catch {
    return undefined;
  }
};

// A request of a link whose key was found.
interface Asking {
  line: RunnerLine;
  link: string;
  // How long a body may take.
  ms: number;
  req: IncomingMessage;
  res: ServerResponse;
}

async function ask({ line, link, ms, req, res }: Asking): Promise<void> {
  // From before it is read: it can hang up right after its last byte.
  const gone = new AbortController();
  res.once("close", () => {
    gone.abort();
  });
  const body = await sent(req, STATE, ms);
  const question =
    typeof body === "string" ? undefined : questionOf(read(body));
  if (question === undefined) {
    end(res, 400);
    return;
  }
  const found = await line.next(link, question, gone.signal);
  if (found === undefined) {
    // Another link has this key.
    end(res, 409);
    return;
  }
  const { jobs } = found;
  if (gone.signal.aborted) {
    line.undelivered(jobs);
    return;
  }
  // Before Node 24.20 and 26.7 an answer cut off midway counts as written too:
  // only the connection knows that it broke, and the answer has let go of it.
  const { socket } = req;
  res.once("close", () => {
    if (!res.writableFinished || socket.errored !== null) {
      line.undelivered(jobs);
    }
  });
  res.writeHead(200, { ...HEADERS, "content-type": "application/json" });
  res.end(JSON.stringify(found));
}

async function took(
  { line, link, ms, req, res }: Asking,
  id: string
): Promise<void> {
  const job = line.answering(link, id);
  if (job === undefined || job === "busy") {
    end(res, job === "busy" ? 409 : 404);
    return;
  }
  const file = job.op === "get" && req.headers["content-type"] === BYTES;
  const body = await sent(req, file ? job.most : BOX_LIMITS.line, ms);
  if (body === "cut") {
    line.cutShort(id);
    res.destroy();
    return;
  }
  if (body === "long") {
    line.failed(id, "broken");
  } else if (file) {
    line.answered(id, { file: body });
  } else {
    const value = read(body);
    if (isRecord(value) && value.ok === true) {
      line.answered(id, { ran: value.ran, refused: value.refused });
    } else {
      const code = isRecord(value) ? value.error : undefined;
      line.failed(id, isJobProblem(code) ? code : "broken");
    }
  }
  end(res, 204);
}

// Whether the code of an environment may go to a place. An environment with no
// network, or that isn't this link's, has nowhere to go.
async function reach(
  { line, link, ms, req, res }: Asking,
  env: string,
  server: string | undefined
): Promise<void> {
  const may = line.reachOf(link, env);
  if (may === undefined) {
    end(res, 404);
    return;
  }
  const body = await sent(req, PLACE, ms);
  const said = typeof body === "string" ? undefined : read(body);
  const place = isRecord(said) ? said : {};
  const url =
    typeof place.host === "string" && Number.isSafeInteger(place.port)
      ? placeUrl(place.host, Number(place.port))
      : undefined;
  if (url === undefined) {
    end(res, 400);
    return;
  }
  const verdict = await may(url);
  res.writeHead(200, { ...HEADERS, "content-type": "application/json" });
  const own = server === undefined ? {} : { server: bareName(server) };
  res.end(JSON.stringify({ may: verdict, ...own }));
}

// The caller answers with 503 if the key can't be looked up.
export async function answerRunner(
  door: RunnerDoor,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
): Promise<void> {
  const key = req.headers.authorization?.replace(/^Bearer /u, "") ?? "";
  const runner = RUNNER_KEY.test(key) ? await door.runnerOf(key) : undefined;
  if (runner === undefined) {
    end(res, 401);
    return;
  }
  // It hung up meanwhile, and nothing would say so again.
  if (res.destroyed) {
    return;
  }
  // A link asks again on the line it has as soon as it is answered. Held, or the
  // line left open, the server could not finish closing.
  if (door.runners.stopped) {
    res.writeHead(503, { ...HEADERS, connection: "close" }).end();
    return;
  }
  // Removed while its key was looked up.
  if (door.runners.dropped(runner)) {
    end(res, 401);
    return;
  }
  const link = req.headers[WIRE.who];
  if (req.method !== "POST" || !isWireId(link)) {
    end(res, 400);
    return;
  }
  const line = door.runners.line(runner);
  if (line.requests >= WIRE.requests) {
    end(res, 429);
    return;
  }
  line.requests += 1;
  res.once("close", () => {
    line.requests -= 1;
  });
  const ms = door.bodyMs ?? BODY_MS;
  const asking: Asking = { line, link, ms, req, res };
  if (url.pathname === "/runner/next") {
    await ask(asking);
    return;
  }
  if (url.pathname === "/runner/reach") {
    await reach(asking, url.searchParams.get("env") ?? "", door.server);
    return;
  }
  const id = url.searchParams.get("job") ?? "";
  if (url.pathname === "/runner/answer") {
    await took(asking, id);
    return;
  }
  const data = line.data(link, id);
  if (data === undefined) {
    end(res, 404);
    return;
  }
  // Whoever stops reading lets go of the file too.
  const late = setTimeout(() => {
    res.destroy();
  }, ms);
  res.once("close", () => {
    clearTimeout(late);
  });
  res.writeHead(200, { ...HEADERS, "content-type": BYTES }).end(data);
}
