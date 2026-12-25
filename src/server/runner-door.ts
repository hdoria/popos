// Where a runner's link talks to this server (src/runner/wire.ts,
// docs/agent-computers.md). No person is signed in here: the key alone says
// which runner it is, and is looked up again on every request, so one taken
// away opens nothing from then on. Nothing said here goes to a log.
import type { IncomingMessage, ServerResponse } from "node:http";

import type { RunnerLine } from "../core/runners/line.ts";
import type { Runners } from "../core/runners/runners.ts";
import { BOX_LIMITS, isRecord } from "../runner/protocol.ts";
import { boxStates, isJobProblem, isWireId, WIRE } from "../runner/wire.ts";

const PATHS = new Set(["/runner/answer", "/runner/file", "/runner/next"]);
const HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};
const BYTES = "application/octet-stream";
const BODY_MS = 60_000;
// What a link says of its boxes.
const STATE = 64_000;

export interface RunnerDoor {
  // The runner this key was made for, if it still is one.
  runnerOf: (key: string) => Promise<string | undefined>;
  runners: Runners;
}

export const isRunnerPath = (path: string): boolean => PATHS.has(path);

const end = (res: ServerResponse, status: number): void => {
  res.writeHead(status, HEADERS).end();
};

// Undefined: more than it may send, or not all of it.
async function sent(
  req: IncomingMessage,
  most: number
): Promise<Buffer | undefined> {
  const late = setTimeout(() => {
    req.destroy();
  }, BODY_MS);
  const parts: Buffer[] = [];
  let size = 0;
  try {
    for await (const part of req) {
      if (!Buffer.isBuffer(part)) {
        return undefined;
      }
      size += part.length;
      if (size > most) {
        return undefined;
      }
      parts.push(part);
    }
  } catch {
    return undefined;
  } finally {
    clearTimeout(late);
  }
  return Buffer.concat(parts);
}

async function said(req: IncomingMessage, most: number): Promise<unknown> {
  const body = await sent(req, most);
  try {
    const value: unknown =
      body === undefined ? undefined : JSON.parse(body.toString("utf-8"));
    return value;
  } catch {
    return undefined;
  }
}

async function ask(
  line: RunnerLine,
  link: string,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const boxes = boxStates(await said(req, STATE));
  if (boxes === undefined) {
    end(res, 400);
    return;
  }
  const gone = new AbortController();
  res.once("close", () => {
    gone.abort();
  });
  const found = await line.next(link, boxes, gone.signal);
  if (found === undefined) {
    // Another link has this key, or it was taken away.
    end(res, 409);
    return;
  }
  const { jobs } = found;
  if (gone.signal.aborted) {
    line.undelivered(jobs);
    return;
  }
  res.once("close", () => {
    if (!res.writableFinished) {
      line.undelivered(jobs);
    }
  });
  res.writeHead(200, { ...HEADERS, "content-type": "application/json" });
  res.end(JSON.stringify(found));
}

async function took(
  line: RunnerLine,
  link: string,
  id: string,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const job = line.job(link, id);
  if (job === undefined) {
    end(res, 404);
    return;
  }
  if (job.op === "get" && req.headers["content-type"] === BYTES) {
    const file = await sent(req, job.most);
    if (file === undefined) {
      line.failed(id, "broken");
    } else {
      line.answered(id, { file });
    }
  } else {
    const value = await said(req, BOX_LIMITS.line);
    if (isRecord(value) && value.ok === true) {
      line.answered(id, { ran: value.ran });
    } else {
      const code = isRecord(value) ? value.error : undefined;
      line.failed(id, isJobProblem(code) ? code : "broken");
    }
  }
  end(res, 204);
}

// The caller answers with 503 if the key can't be looked up.
export async function answerRunner(
  door: RunnerDoor,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
): Promise<void> {
  const key = /^Bearer (?<key>\S{20,200})$/u.exec(
    req.headers.authorization ?? ""
  )?.groups?.key;
  const runner = key === undefined ? undefined : await door.runnerOf(key);
  if (runner === undefined) {
    end(res, 401);
    return;
  }
  const link = req.headers[WIRE.who];
  if (req.method !== "POST" || !isWireId(link)) {
    end(res, 400);
    return;
  }
  const line = door.runners.line(runner);
  if (url.pathname === "/runner/next") {
    await ask(line, link, req, res);
    return;
  }
  const id = url.searchParams.get("job") ?? "";
  if (url.pathname === "/runner/answer") {
    await took(line, link, id, req, res);
    return;
  }
  const data = line.data(link, id);
  if (data === undefined) {
    end(res, 404);
    return;
  }
  res.writeHead(200, { ...HEADERS, "content-type": BYTES }).end(data);
}
