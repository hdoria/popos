// The tools of one call, as an MCP server on this machine's own address, since
// that is how a subscription's program takes them. It only says what they are.
// Asked to run one it never answers: the call to the program is over by then
// (claude-round.ts), and the server runs the tool itself, or refuses it.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";

import { isRecord } from "../ai/service";
import type { PlanTool } from "./plan-round";

const MAX_BODY = 256 * 1024;
const NO_METHOD = -32_601;

async function bodyOf(req: IncomingMessage): Promise<unknown> {
  const pieces: Buffer[] = [];
  let size = 0;
  for await (const piece of req as AsyncIterable<Buffer>) {
    size += piece.length;
    if (size > MAX_BODY) {
      throw new Error("the request is too long");
    }
    pieces.push(piece);
  }
  return JSON.parse(Buffer.concat(pieces).toString("utf-8")) as unknown;
}

function resultOf(
  method: unknown,
  params: unknown,
  tools: readonly PlanTool[]
): unknown {
  if (method === "initialize") {
    return {
      capabilities: { tools: {} },
      protocolVersion: isRecord(params) ? params.protocolVersion : undefined,
      serverInfo: { name: "popos", version: "1" },
    };
  }
  if (method === "tools/list") {
    return {
      tools: tools.map((t) => ({
        description: t.description,
        inputSchema: t.parameters,
        name: t.name,
      })),
    };
  }
  return method === "ping" ? {} : undefined;
}

export class ToolLists {
  private readonly lists = new Map<string, readonly PlanTool[]>();
  private listening: Promise<Server> | undefined;

  // Where this call's program reads its tools. The address is the only key to
  // them, new for each call and gone with it.
  async open(
    tools: readonly PlanTool[]
  ): Promise<{ url: string; close: () => void }> {
    this.listening ??= this.listen();
    const server = await this.listening;
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("the tools have no address");
    }
    const key = randomBytes(24).toString("hex");
    this.lists.set(key, tools);
    return {
      close: () => {
        this.lists.delete(key);
      },
      url: `http://127.0.0.1:${address.port}/${key}`,
    };
  }

  async close(): Promise<void> {
    const server = await this.listening;
    server?.close();
    server?.closeAllConnections();
  }

  private async listen(): Promise<Server> {
    const server = createServer((req, res) => {
      const answer = async (): Promise<void> => {
        try {
          await this.answer(req, res);
        } catch {
          res.writeHead(400).end();
        }
      };
      void answer();
    });
    // oxlint-disable-next-line promise/avoid-new -- it says it listens with an event
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    server.unref();
    return server;
  }

  private async answer(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    const tools = this.lists.get(req.url?.slice(1) ?? "");
    if (tools === undefined || req.method !== "POST") {
      res.writeHead(tools === undefined ? 404 : 405).end();
      return;
    }
    const asked = await bodyOf(req);
    if (!isRecord(asked) || asked.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    if (asked.method === "tools/call") {
      return;
    }
    const result = resultOf(asked.method, asked.params, tools);
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        id: asked.id,
        jsonrpc: "2.0",
        ...(result === undefined
          ? { error: { code: NO_METHOD, message: "Method not found" } }
          : { result }),
      })
    );
  }
}
