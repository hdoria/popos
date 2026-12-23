// One conversation with a connector over MCP's streamable HTTP (docs/adr/0011):
// open it, list its tools, call one, close it. Nothing stays open between
// uses, and no request is sent twice: a call whose answer was lost may have
// happened.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  CallToolResultSchema,
  ResultSchema,
  ToolSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { cleaner } from "./clean";
import { RemoteError, remoteProblem } from "./problem";
import type { RemoteProblem } from "./problem";
import type { Leave, RemoteFetch } from "./reach";
import { readsOnly } from "./reads";

export interface RemoteTarget {
  url: string;
  // A bearer token; it goes to this address's origin and no other.
  token?: string;
  // Tools the catalog knows only read, whatever they say of themselves.
  readTools?: readonly string[];
}

export interface RemoteTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  reads: boolean;
}
export interface RemoteTools {
  tools: RemoteTool[];
  // How many it offers that could not be kept: past a limit or malformed. At
  // least this many: what is past the last page read counts as one.
  leftOut: number;
}

export interface RemoteSession {
  tools: () => Promise<RemoteTools>;
  // leave: the last say before the call goes (reach.ts).
  call: (
    name: string,
    args: Record<string, unknown>,
    leave?: Leave
  ) => Promise<CallToolResult>;
}

export interface SessionOptions {
  fetch: RemoteFetch;
  // What this server calls itself to the service.
  name: string;
  signal: AbortSignal;
}

export const TOOL_LIMITS = {
  description: 1000,
  name: 128,
  pages: 50,
  schemaBytes: 16_000,
  tools: 500,
} as const;
const TOOL_NAME = /^[A-Za-z0-9_.:/-]{1,128}$/u;
// PostgreSQL's jsonb takes no NUL and no half of a surrogate pair, which is
// all that JSON.stringify writes this way. A backslash of the text's own comes
// doubled.
const NOT_JSONB = /(?<!\\)(?:\\\\)*\\u(?:0000|d[89a-f][\da-f]{2})/u;
// What one conversation may make this server send. A service can ask for
// answers of its own (a ping), each a request on a new connection.
export const SENT_LIMITS = { atOnce: 8, inAll: 100 } as const;
const GOODBYE_MS = 1000;
// How long after a stream ends its last answer may take to be read.
const LAST_WORD_MS = 100;

const cleanIn = (v: unknown, clean: (text: string) => string): unknown => {
  if (typeof v === "string") {
    return clean(v);
  }
  if (Array.isArray(v)) {
    return v.map((held) => cleanIn(held, clean));
  }
  return typeof v === "object" && v !== null
    ? Object.fromEntries(
        Object.entries(v).map(([key, held]) => [
          clean(key),
          cleanIn(held, clean),
        ])
      )
    : v;
};

const isCall = (body: unknown): boolean => {
  const said: unknown = typeof body === "string" ? JSON.parse(body) : undefined;
  return (
    typeof said === "object" &&
    said !== null &&
    "method" in said &&
    said.method === "tools/call"
  );
};

// One tool as offered, or nothing when it is malformed: one bad entry costs
// itself, not the service. What signs in to the service is taken out of its
// words before they are kept or cut.
function kept(
  offered: unknown,
  clean: (text: string) => string,
  known?: readonly string[]
): RemoteTool | undefined {
  const { data: tool } = ToolSchema.safeParse(offered);
  if (tool === undefined) {
    return undefined;
  }
  const { name } = tool;
  const inputSchema = Object.fromEntries(
    Object.entries(tool.inputSchema).map(([key, v]) => [
      clean(key),
      cleanIn(v, clean),
    ])
  );
  const schema = JSON.stringify(inputSchema);
  if (
    !TOOL_NAME.test(name) ||
    clean(name) !== name ||
    Buffer.byteLength(schema) > TOOL_LIMITS.schemaBytes ||
    NOT_JSONB.test(schema)
  ) {
    return undefined;
  }
  return {
    description: clean(tool.description ?? tool.title ?? "")
      .replaceAll("\0", "")
      .trim()
      .slice(0, TOOL_LIMITS.description)
      .replaceAll(/\p{Surrogate}/gu, ""),
    inputSchema,
    name,
    reads: readsOnly(tool, known),
  };
}

// The body as it arrives, telling when it ended or failed.
function watched(
  body: ReadableStream<Uint8Array>,
  tell: { ended: () => void; failed: (reason: unknown) => void }
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async cancel(reason) {
      await reader.cancel(reason);
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          tell.ended();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        tell.failed(error);
        controller.error(error);
      }
    },
  });
}

// The request being answered: aborted once its answer can no longer come.
interface Waiting {
  lost: AbortController;
  settled: boolean;
}

class Session implements RemoteSession {
  private readonly client: Client;
  private readonly transport: StreamableHTTPClientTransport;
  private readonly target: RemoteTarget;
  private readonly o: SessionOptions;
  private waiting: Waiting = { lost: new AbortController(), settled: true };
  // Aborted once the service made this server send too much.
  private readonly over = new AbortController();
  private sent = 0;
  private sending = 0;
  private leave: Leave | undefined;
  private readonly clean: (text: string) => string;

  constructor(target: RemoteTarget, o: SessionOptions) {
    this.target = target;
    this.o = o;
    this.clean = cleaner(target);
    this.client = new Client({ name: o.name, version: "1.0.0" });
    this.transport = new StreamableHTTPClientTransport(new URL(target.url), {
      fetch: async (url, init) => await this.send(url, init),
      reconnectionOptions: {
        initialReconnectionDelay: 1000,
        maxReconnectionDelay: 1000,
        maxRetries: 0,
        reconnectionDelayGrowFactor: 1,
      },
    });
  }

  private async send(url: string | URL, init?: RequestInit): Promise<Response> {
    // The stream a server may speak first on: nothing here listens to it.
    if (init?.method === "GET") {
      return new Response(null, { status: 405 });
    }
    this.sent += 1;
    if (this.sent > SENT_LIMITS.inAll || this.sending >= SENT_LIMITS.atOnce) {
      this.over.abort(new RemoteError("protocol"));
    }
    this.over.signal.throwIfAborted();
    const { waiting } = this;
    const headers = new Headers(init?.headers);
    headers.set(
      "user-agent",
      this.o.name.replaceAll(/[^\w .-]/gu, "") || "mcp"
    );
    if (
      this.target.token !== undefined &&
      new URL(url).origin === new URL(this.target.url).origin
    ) {
      headers.set("authorization", `Bearer ${this.target.token}`);
    }
    const stops = [
      this.o.signal,
      this.over.signal,
      ...(init?.signal ? [init.signal] : []),
    ];
    if (init?.method === "DELETE") {
      stops.push(AbortSignal.timeout(GOODBYE_MS));
    }
    this.sending += 1;
    let answer: Response;
    try {
      answer = await this.o.fetch(url, {
        ...init,
        headers,
        signal: AbortSignal.any(stops),
        ...(this.leave !== undefined && isCall(init?.body)
          ? { leave: this.leave }
          : {}),
      });
    } finally {
      this.sending -= 1;
    }
    if (
      answer.body === null ||
      !(answer.headers.get("content-type") ?? "").includes("event-stream")
    ) {
      return answer;
    }
    const lose = (problem: RemoteProblem): void => {
      if (!waiting.settled) {
        waiting.lost.abort(new RemoteError(problem));
      }
    };
    const body = watched(answer.body, {
      ended: () => {
        setTimeout(lose, LAST_WORD_MS, "unreachable").unref();
      },
      failed: (reason) => {
        lose(remoteProblem(reason));
      },
    });
    return new Response(body, {
      headers: answer.headers,
      status: answer.status,
    });
  }

  // One request, with every way it can end told by kind.
  private async ask<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const lost = new AbortController();
    const waiting: Waiting = { lost, settled: false };
    this.waiting = waiting;
    try {
      return await work(
        AbortSignal.any([this.o.signal, this.over.signal, lost.signal])
      );
    } catch (error) {
      if (this.o.signal.aborted) {
        throw new RemoteError("timeout");
      }
      if (this.over.signal.aborted) {
        throw new RemoteError("protocol");
      }
      throw new RemoteError(
        remoteProblem(lost.signal.aborted ? lost.signal.reason : error)
      );
    } finally {
      waiting.settled = true;
    }
  }

  async open(): Promise<void> {
    await this.ask(async (signal) => {
      await this.client.connect(this.transport, { signal });
    });
  }

  async close(): Promise<void> {
    try {
      await this.transport.terminateSession();
    } catch {
      // The service forgets a session on its own.
    }
    await this.client.close();
  }

  async tools(): Promise<RemoteTools> {
    const found = new Map<string, RemoteTool>();
    let seen = 0;
    let cursor: string | undefined;
    for (let page = 0; page < TOOL_LIMITS.pages; page += 1) {
      const params = cursor === undefined ? {} : { cursor };
      // oxlint-disable-next-line eslint/no-await-in-loop -- a page's cursor comes with the one before it
      const list = await this.ask(
        async (signal) =>
          await this.client.request(
            { method: "tools/list", params },
            ResultSchema,
            { signal }
          )
      );
      if (!Array.isArray(list.tools)) {
        throw new RemoteError("protocol");
      }
      for (const tool of list.tools as unknown[]) {
        seen += 1;
        const one = kept(tool, this.clean, this.target.readTools);
        // A name given twice says nothing certain of either.
        if (one !== undefined && found.has(one.name)) {
          found.set(one.name, { ...one, reads: false });
        } else if (one !== undefined && found.size < TOOL_LIMITS.tools) {
          found.set(one.name, one);
        }
      }
      cursor =
        typeof list.nextCursor === "string" ? list.nextCursor : undefined;
      if (cursor === undefined || seen >= TOOL_LIMITS.tools) {
        break;
      }
    }
    const unread = cursor === undefined ? 0 : 1;
    return {
      leftOut: seen - found.size + unread,
      tools: [...found.values()],
    };
  }

  async call(
    name: string,
    args: Record<string, unknown>,
    leave?: Leave
  ): Promise<CallToolResult> {
    this.leave = leave;
    return await this.ask(
      async (signal) =>
        await this.client.request(
          { method: "tools/call", params: { arguments: args, name } },
          CallToolResultSchema,
          { signal }
        )
    );
  }
}

export async function withRemote<T>(
  target: RemoteTarget,
  o: SessionOptions,
  work: (session: RemoteSession) => Promise<T>
): Promise<T> {
  const session = new Session(target, o);
  try {
    await session.open();
    return await work(session);
  } finally {
    await session.close();
  }
}
