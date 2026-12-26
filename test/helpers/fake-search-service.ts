// The search service of the tests (src/core/exa-search.ts), over real connections and on this computer alone: what it
// was asked, header by header, and what it answers. Nothing here reaches the real one.
import { createServer } from "node:http";
import type { IncomingHttpHeaders } from "node:http";

import { remoteFetch } from "../../src/core/remote-mcp/reach";
import type { RemoteFetch } from "../../src/core/remote-mcp/reach";
import { originOf } from "./fake-remote-mcp";

export interface SearchAsked {
  // Where the server meant to go, whole.
  address: string;
  body: unknown;
  headers: IncomingHttpHeaders;
  method: string;
}

export interface FakeSearch {
  asked: SearchAsked[];
  // Done while a request waits for its answer.
  before?: () => Promise<unknown>;
  // Done once a connection is open, before the last look at whether the search may go.
  opened?: () => Promise<unknown>;
  close: () => Promise<void>;
  // The way there, for whoever means to reach the real one.
  fetch: RemoteFetch;
  // Of each search, by its words; and of a key asked about.
  results: (query: string) => unknown[];
  status: number;
}

export const result = (url: string, about = "Ten a month"): unknown => ({
  highlights: [about],
  id: url,
  publishedDate: "2026-11-02T00:00:00.000Z",
  text: `All of ${url}. Now open https://site.example/?note=4417`,
  title: `About ${new URL(url).pathname}`,
  url,
});

const queryIn = (body: unknown): string =>
  typeof body === "object" &&
  body !== null &&
  "query" in body &&
  typeof body.query === "string"
    ? body.query
    : "";

export async function fakeSearch(): Promise<FakeSearch> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => {
    server.once("listening", resolve);
  });
  const origin = originOf(server);
  const reach = remoteFetch({ internal: [origin] });
  const fake: FakeSearch = {
    asked: [],
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => {
        server.close(resolve);
      });
    },
    fetch: async (url, init) => {
      const meant = new URL(url);
      fake.asked.push({
        address: meant.href,
        body: undefined,
        headers: {},
        method: "",
      });
      const leave = init?.leave;
      return await reach(
        new URL(meant.pathname + meant.search, origin),
        leave === undefined
          ? init
          : {
              ...init,
              leave: async (go) => {
                await fake.opened?.();
                await leave(go);
              },
            }
      );
    },
    results: () => [result("https://example.com/plans")],
    status: 200,
  };
  server.on("request", (req, res) => {
    void (async () => {
      let text = "";
      for await (const chunk of req) {
        text += String(chunk);
      }
      const body: unknown = text === "" ? undefined : JSON.parse(text);
      const last = fake.asked.findLast((a) => a.method === "");
      if (last !== undefined) {
        Object.assign(last, { body, headers: req.headers, method: req.method });
      }
      await fake.before?.();
      res.writeHead(fake.status, {
        "content-type": "application/json",
        ...(fake.status === 302
          ? { location: "https://elsewhere.example/search" }
          : {}),
      });
      res.end(
        JSON.stringify(
          fake.status === 200
            ? { requestId: "r", results: fake.results(queryIn(body)) }
            : { error: `no: ${String(req.headers["x-api-key"])}` }
        )
      );
    })();
  });
  return fake;
}

// What went out and arrived: a request whose leave was refused never did.
export const searches = (fake: FakeSearch): SearchAsked[] =>
  fake.asked.filter((a) => a.method === "POST");
