// Which people a message calls with @name. No database behind it: the
// reference core and the PostgreSQL server share it.
import { MENTION } from "../shared/mention-text";
import type { Agent, Person } from "../shared/types";
import { CODE_SPANS } from "../shared/types";
import { personHandles } from "./people-rules";

// How much of what follows an @ is read for a whole name.
const NAME_ROOM = 200;

interface Call {
  // What follows the @, as names are compared.
  after: string;
  handle: string;
}

interface Named<P> {
  first: string;
  full: string;
  person: P;
  // The whole name, when it has more than one word.
  spelled: string;
}

const fold = (s: string): string =>
  s
    .normalize("NFD")
    .replaceAll(/[\u0300-\u036F]/gu, "")
    .toLowerCase();

// Each @ outside code (CODE_SPANS): what is quoted calls no one. A long message
// may have hundreds of thousands of them, so its text is folded once, and not
// again for each. Folding neither adds nor takes an @: the nth of one text is the
// nth of the other.
function callsIn(text: string): Call[] {
  const plain = text.replaceAll(CODE_SPANS, " ");
  const folded = fold(plain).replaceAll(/[ \t]+/gu, " ");
  // Just past the same @ in each text.
  let here = 0;
  let there = 0;
  return Array.from(plain.matchAll(MENTION), (m) => {
    const [, before = "", handle = ""] = m;
    const start = m.index + before.length + 1;
    while (here < start) {
      here = plain.indexOf("@", here) + 1;
      there = folded.indexOf("@", there) + 1;
    }
    return {
      after: folded.slice(there, there + NAME_ROOM),
      handle: handle.toLowerCase(),
    };
  });
}

const named = <P extends Pick<Person, "name">>(person: P): Named<P> => {
  const words = fold(person.name).split(/\s+/u).filter(Boolean);
  return {
    ...personHandles(person),
    person,
    spelled: words.length > 1 ? words.join(" ") : "",
  };
};

const firstWord = (s: string): string => s.split(" ", 1)[0] ?? "";

function by<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const found = new Map<string, T[]>();
  for (const item of items) {
    const same = found.get(key(item));
    if (same === undefined) {
      found.set(key(item), [item]);
    } else {
      same.push(item);
    }
  }
  return found;
}

const handlesOf = (agents: Pick<Agent, "handle">[]): Set<string> =>
  new Set(agents.map((a) => a.handle.toLowerCase()));

// The people a message calls with @name. An agent's handle is never a person:
// an agent named like someone keeps the @ (people are told apart by their full
// name then).
// A whole name typed out after the @ ("@Ana Teste") is that person, the longest
// name that fits winning: with "Ana" and "Ana Teste" both here, "@Ana Teste" is
// Ana Teste and "@Ana" is Ana.
export function mentionedPeople(
  text: string,
  people: Person[],
  agents: Pick<Agent, "handle">[]
): Person[] {
  const taken = handlesOf(agents);
  const all = people.map(named);
  // A message may have hundreds of thousands of @: each looks its people up.
  const firsts = by(all, (x) => x.first);
  const fulls = by(all, (x) => x.full);
  const names = by(
    all
      .filter((x) => x.spelled !== "")
      .toSorted(
        (a, b) => b.spelled.split(" ").length - a.spelled.split(" ").length
      ),
    (x) => firstWord(x.spelled)
  );
  const found = new Set<Person>();
  for (const { after, handle } of callsIn(text)) {
    if (taken.has(handle)) {
      continue;
    }
    const spelled = names
      .get(firstWord(after))
      ?.find(
        (x) =>
          after.startsWith(x.spelled) &&
          !/[a-z0-9_-]/u.test(after.charAt(x.spelled.length))
      );
    // A handle two people share (names from before they had to differ) calls
    // neither: no guessing.
    const shared = fulls.get(handle) ?? firsts.get(handle) ?? [];
    const hit = spelled ?? (shared.length === 1 ? shared[0] : undefined);
    if (hit) {
      found.add(hit.person);
    }
  }
  return [...found];
}

// Whether the message's @mentions name a person (anyone, even one who left, or
// a first name two people share) and no agent: it's written to people, whoever
// ends up told.
export function toPeopleOnly(
  text: string,
  everyone: Pick<Person, "name">[],
  agents: Pick<Agent, "handle">[]
): boolean {
  const taken = handlesOf(agents);
  const calls = callsIn(text);
  if (calls.some(({ handle }) => taken.has(handle))) {
    return false;
  }
  const all = everyone.map(named);
  return calls.some(({ after, handle }) =>
    all.some(
      (x) =>
        x.first === handle ||
        x.full === handle ||
        (x.spelled !== "" && after.startsWith(x.spelled))
    )
  );
}
