// What a page may send while the agent drives, told by the request itself: a
// page can call its button anything (docs/adr/0017).
import { list, record, text } from "./values.ts";

const READS = new Set(["GET", "HEAD", "OPTIONS"]);
// Sent with nobody waiting for the answer: nothing on the page depends on it.
const REPORTS = new Set(["CSPViolationReport", "Ping"]);

const MOST_FIELDS = 20;
// Shorter once what a person typed is hidden in it.
const MOST_NAME = 1000;
const MOST_URL = 4000;

export const isRead = (method: string): boolean => READS.has(method);

const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
};

// On one of the sites, or on a part of one: conta.example.com is on example.com.
export function onSites(url: string, sites: readonly string[]): boolean {
  const host = hostOf(url);
  return (
    host !== "" &&
    sites.some((site) => host === site || host.endsWith(`.${site}`))
  );
}

export interface Asked {
  method: string;
  // The page the agent is on, itself, rather than something inside it.
  page: boolean;
  type: string;
  // By a page the agent has acted on. What a page sends before that is what it
  // sends to anyone who opens it, such as a check that a browser is there.
  touched: boolean;
  url: string;
}

export type Verdict =
  // The page would leave the sites the agent may visit.
  "away" | "drop" | "hold" | "pass";

// While the agent drives. A person in control sends what they want.
export function verdictOn(asked: Asked, sites: readonly string[]): Verdict {
  const listed = onSites(asked.url, sites);
  if (asked.type === "Document" && asked.page && !listed) {
    return "away";
  }
  if (isRead(asked.method)) {
    return "pass";
  }
  if (!listed || REPORTS.has(asked.type)) {
    return "drop";
  }
  return asked.touched ? "hold" : "pass";
}

const namesIn = (body: string, kind: string): string[] => {
  if (kind.includes("multipart/form-data")) {
    return [...body.matchAll(/\bname="(?<name>[^"]*)"/gu)].map(
      (found) => found.groups?.name ?? ""
    );
  }
  if (kind.includes("x-www-form-urlencoded")) {
    return [...new URLSearchParams(body).keys()];
  }
  try {
    const said: unknown = JSON.parse(body);
    return Object.keys(record(said));
  } catch {
    return [];
  }
};

export interface Write {
  // The names of what goes in it, never the values.
  fields: string[];
  method: string;
  // Without what comes after the path.
  url: string;
}

// What a person is told about a request that waits for them.
export function describeWrite(request: Record<string, unknown>): Write {
  const kind =
    Object.entries(record(request.headers)).find(
      ([name]) => name.toLowerCase() === "content-type"
    )?.[1] ?? "";
  const url = new URL(text(request.url));
  const names = namesIn(text(request.postData), text(kind).toLowerCase());
  return {
    fields: [...new Set(names)]
      .filter((name) => name !== "")
      .slice(0, MOST_FIELDS)
      .map((name) => name.slice(0, MOST_NAME)),
    method: text(request.method).slice(0, MOST_NAME),
    url: `${url.origin}${url.pathname}`.slice(0, MOST_URL),
  };
}

export interface Header {
  name: string;
  value: string;
}

export const headersOf = (v: unknown): Header[] =>
  list(v).map((header) => {
    const { name, value } = record(header);
    return { name: text(name), value: text(value) };
  });

// Chrome shows no request for a WebSocket, so a page opened for the agent is
// told that it can't open one.
export const NO_SOCKETS: Header = {
  name: "content-security-policy",
  value: "connect-src http: https: data: blob:",
};

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

// Whether Chrome goes on to another address. Without one it shows the answer as
// a page, whatever the number says.
export const goesOn = (status: number, headers: readonly Header[]): boolean =>
  REDIRECTS.has(status) &&
  headers.some(
    ({ name, value }) =>
      name.toLowerCase() === "location" && value.trim() !== ""
  );

// A program a site leaves in the browser: it would answer for the pages, and be
// there after they closed.
export const isServiceWorker = (request: Record<string, unknown>): boolean =>
  Object.keys(record(request.headers)).some(
    (name) => name.toLowerCase() === "service-worker"
  );
