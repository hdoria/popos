// The search service agents use (docs/adr/0018-paginas-da-web.md): what one request to it carries and what its answer is
// read as. No database here, and nothing decides whether a search may go (postgres/web-search.ts).
//
// A request carries the words of the search and how many results, and nothing of the person, the agent or the
// conversation. The key goes in a header, never in the address, which logs keep. `lite` answers from the service's own
// index and visits no page then, so no site hears that somebody searched for it. The text of each page comes with it:
// reading a result afterwards asks nobody anything, not even the service.
import { seenIn } from "../shared/agent-web-tools";
import type { Leave, RemoteFetch } from "./remote-mcp/reach";

const ORIGIN = "https://api.exa.ai";
export const SEARCH_AT = new URL("/search", ORIGIN);
// Whose key it is: it searches for nothing and costs nothing.
const TEAM_AT = new URL("/websets/v0/teams/me", ORIGIN);
const CALL_MS = 20_000;

export interface Hit {
  address: string;
  // The page goes on past what came of it.
  cut?: true;
  excerpt: string;
  published?: string;
  // What the service kept of the page.
  text: string;
  title: string;
}

// credit: the account at the service has none left. limit: too many searches for now. refused: it does not take the key.
// unavailable: anything else, whatever it says.
export type SearchProblem = "credit" | "limit" | "refused" | "unavailable";
export type Found = { hits: Hit[] } | { problem: SearchProblem };
export type KeyCheck = "ok" | SearchProblem;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const textOf = (v: unknown): string => (typeof v === "string" ? v : "");

const PROBLEMS: Record<number, SearchProblem> = {
  401: "refused",
  402: "credit",
  403: "refused",
  429: "limit",
};

// What it says of each page goes without what can't be seen, and the page itself line by line. None of it is checked
// further here.
const LINE_END = /\r\n?|[\n\u0085\u2028\u2029]/u;
// A page has these inside its words, where a space would break them: the hyphen that may show, and joiners.
const IN_WORDS = /\u00AD|[\u200B-\u200D]|\u2060|\uFEFF/gu;
const linesOf = (text: string): string =>
  text.replaceAll(IN_WORDS, "").split(LINE_END).map(seenIn).join("\n").trim();

// `most`: the characters of the page that were asked for. As many came, and it may have more.
function hitOf(v: unknown, most: number): Hit | undefined {
  if (!isRecord(v)) {
    return undefined;
  }
  const parts = Array.isArray(v.highlights) ? (v.highlights as unknown[]) : [];
  const published = /^\d{4}-\d{2}-\d{2}/u.exec(textOf(v.publishedDate))?.[0];
  const address = textOf(v.url);
  const text = textOf(v.text);
  return address === ""
    ? undefined
    : {
        address,
        ...(text.length >= most ? { cut: true } : {}),
        excerpt: seenIn(parts.map(textOf).join(" … ")),
        ...(published === undefined ? {} : { published }),
        text: linesOf(text),
        title: seenIn(textOf(v.title)),
      };
}

// Nothing: it is not an answer to a search.
export function hitsIn(body: unknown, most = Infinity): Hit[] | undefined {
  return isRecord(body) && Array.isArray(body.results)
    ? (body.results as unknown[]).flatMap((r) => hitOf(r, most) ?? [])
    : undefined;
}

const within = (signal?: AbortSignal): AbortSignal =>
  AbortSignal.any([AbortSignal.timeout(CALL_MS), ...(signal ? [signal] : [])]);

const drop = async (res: Response): Promise<void> => {
  try {
    await res.body?.cancel();
  } catch {
    // It ended first.
  }
};

export async function searchExa(
  fetch: RemoteFetch,
  o: {
    // Characters of each page that come with it.
    characters: number;
    key: string;
    // The last say before it goes, and what hands it over.
    leave: Leave;
    query: string;
    results: number;
    signal: AbortSignal;
  }
): Promise<Found> {
  // What went wrong here, before anything was asked of the service: it would pass for the service's.
  const failed: unknown[] = [];
  const leave: Leave = async (go) => {
    let lost = false;
    try {
      await o.leave(() => {
        try {
          go();
        } catch (error) {
          lost = true;
          throw error;
        }
      });
    } catch (error) {
      if (!lost) {
        failed.push(error);
      }
      throw error;
    }
  };
  try {
    const res = await fetch(SEARCH_AT, {
      body: JSON.stringify({
        contents: { highlights: true, text: { maxCharacters: o.characters } },
        numResults: o.results,
        query: o.query,
        type: "lite",
      }),
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "x-api-key": o.key,
      },
      leave,
      method: "POST",
      signal: within(o.signal),
    });
    // A redirect is not an answer, and nothing follows it: the key would go along.
    if (res.status !== 200) {
      await drop(res);
      return { problem: PROBLEMS[res.status] ?? "unavailable" };
    }
    const hits = hitsIn((await res.json()) as unknown, o.characters);
    return hits === undefined
      ? { problem: "unavailable" }
      : { hits: hits.slice(0, o.results) };
  } catch {
    if (failed.length > 0) {
      throw failed[0];
    }
    // What went wrong may repeat what was sent, so it stays here.
    return { problem: "unavailable" };
  }
}

// Whether the service takes a key. Only its own word that it doesn't is a refusal: a key that may not ask this one thing
// may still search, and the first search tells.
export async function checkExa(
  fetch: RemoteFetch,
  key: string
): Promise<KeyCheck> {
  try {
    const res = await fetch(TEAM_AT, {
      headers: { accept: "application/json", "x-api-key": key },
      signal: within(),
    });
    await drop(res);
    if (res.status >= 500) {
      return "unavailable";
    }
    return res.status === 403 ? "ok" : (PROBLEMS[res.status] ?? "ok");
  } catch {
    return "unavailable";
  }
}
