// The browsers agents use, as an administrator sets them up and whoever may
// use one sees them (docs/postgres-browser.md, docs/adr/0017).
export const BROWSER_LIMITS = {
  name: 60,
  // People and teams, each.
  people: 500,
  // Of one agent.
  sessions: 10,
  sites: 20,
} as const;

// Whoever has the browser: the agent, working for one person, or that person.
export const BROWSER_HANDS = ["agent", "person"] as const;
export type BrowserHands = (typeof BROWSER_HANDS)[number];

// What an administrator sets.
export interface BrowserSetup {
  agentId: string;
  id: string;
  name: string;
  people: string[];
  // As siteOf writes them.
  sites: string[];
  teams: string[];
}

// What whoever may use it sees. busy: someone else's now, and not said whose.
export interface BrowserView {
  hands: BrowserHands | "busy" | "free";
  id: string;
  name: string;
  sites: string[];
}

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
// Its last part isn't a number, so an address such as 10.0.0.1 is none.
const HOST = new RegExp(`^(?:${LABEL}\\.)+(?!\\d+$)${LABEL}$`, "u");
const MOST_HOST = 253;
// Under which others register theirs: com.br and co.uk are half of a country.
// There are many more: this stops the slip, not whoever means it.
const OF_MANY = /^(?:ac|co|com|edu|net|org)\.[a-z]{2}$/u;

// A site as typed, or as pasted from the browser's bar, written the one way it
// is kept: its name, which counts for what is below it too. Undefined: it isn't
// one, or it is an IP address or a name with no dot, which only the inside
// network has. Where a name leads is for the network's own check.
export function siteOf(typed: string): string | undefined {
  const place = typed.trim().replace(/^https?:\/\//iu, "");
  const [host = ""] = place.split(/[#/?]/u);
  // Each is read in more than one way.
  if (/[%:@\\\s]/u.test(host) || !URL.canParse(`https://${host}/`)) {
    return undefined;
  }
  const name = new URL(`https://${host}/`).hostname.replace(/\.$/u, "");
  return name.length <= MOST_HOST && HOST.test(name) && !OF_MANY.test(name)
    ? name
    : undefined;
}
