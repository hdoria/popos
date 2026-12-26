// The text of an agents file, written and read without a database
// (docs/agent-transfer.md). Writing names each field that goes, so a column added
// to an agent or a skill later stays home until someone adds it here. Reading
// takes the file for what it is, text from anywhere: each value passes the rules
// an agent made here does, and nothing in it is a path, an id or an address.
import { AGENT_FILE } from "../../shared/agent-transfer";
import type { AgentFileLeft } from "../../shared/agent-transfer";
import {
  AGENT_LIMITS,
  AgentRefusal,
  colorOf,
  HANDLE,
  handleFrom,
} from "../../shared/agents";
import type { AgentLook, AgentRecord } from "../../shared/agents";
import { L } from "../../shared/lang";
import { cleanName } from "../../shared/names";
import type { Skill } from "../../shared/types";
import { isRecord } from "../ai/service";
import { identityOf } from "./agent-identity";
import type { Identity } from "./agent-identity";
import { Refusal } from "./refusal";
import { skillName, skillRecipe } from "./skills";

const FORMAT = "popos-agents";
const VERSION = 1;
const FILE_FIELDS = ["agents", "format", "skills", "version"];
const AGENT_FIELDS = [
  "effort",
  "handle",
  "instructions",
  "look",
  "name",
  "role",
];
const SKILL_FIELDS = ["agents", "body", "description", "name"];
const IDENTITY = ["effort", "instructions", "look", "role"] as const;
const FALLBACK_HANDLE = "agent";

// `key`: what the file's skills call it by. `look`: a color at least, so that a
// preview shows the one it will have.
export interface FileAgent extends Identity {
  handle: string;
  key: string;
  look: AgentLook;
  name: string;
}

// `agents`: keys, one at least.
export type FileSkill = Pick<Skill, "agents" | "body" | "description" | "name">;

export interface AgentsRead {
  agents: FileAgent[];
  left: AgentFileLeft[];
  skills: FileSkill[];
}

const refuse = (
  key: string,
  values?: Record<string, number | string>
): never => {
  throw new Refusal(L(key, { ...values }));
};
const cut = (text: string, most: number): string =>
  text
    .slice(0, most)
    .replace(/\p{Cs}$/u, "")
    .trim();
// What the file calls something, inside a sentence of the app.
const quoted = (text: string): string => cut(cleanName(text), 40);
const broken = (): never => refuse("core.agentTransfer.broken");
const badAgent = (n: number, part: string): never =>
  refuse("core.agentTransfer.badAgent", { n, part });
const badSkill = (n: number, part: string): never =>
  refuse("core.agentTransfer.badSkill", { n, part });

export const tooMany = (): never =>
  refuse("core.agentTransfer.tooMany", {
    agents: AGENT_FILE.agents,
    skills: AGENT_FILE.skills,
  });
export const tooLong = (): never => refuse("shared.agentTransfer.tooLong");

// ---------- Writing ----------

const lookToFile = ({
  avatar,
  avatarFinish,
  color,
  customColor,
}: AgentLook): AgentLook => ({
  ...(avatar === undefined ? {} : { avatar }),
  ...(avatarFinish === undefined ? {} : { avatarFinish }),
  color,
  ...(customColor === undefined ? {} : { customColor }),
});

// `skills`: with the ids of their agents, or none when every agent has them. The
// file says which of its own agents use each, and nothing of the others.
export function writeAgentFile(
  agents: readonly AgentRecord[],
  skills: readonly FileSkill[]
): string {
  const text = JSON.stringify(
    {
      agents: agents.map((a) => ({
        effort: a.effort ?? "low",
        handle: a.handle,
        instructions: a.instructions,
        look: lookToFile({ color: colorOf(a.id), ...a.look }),
        name: a.name,
        role: a.role ?? "",
      })),
      format: FORMAT,
      skills: skills.map((k) => ({
        agents: agents
          .filter((a) => k.agents.length === 0 || k.agents.includes(a.id))
          .map((a) => a.handle),
        body: k.body,
        description: k.description,
        name: k.name,
      })),
      version: VERSION,
    },
    null,
    2
  );
  return text.length > AGENT_FILE.text ? tooLong() : text;
}

// ---------- Reading ----------

// Whoever imports reads the text before it comes in, so it may hold nothing they
// can't see: controls, direction marks, blanks of no width, tags, the place of an
// object that isn't there. The joiners and the selectors that emoji and scripts
// need stay, but not enough of them together to spell a message.
const UNSEEN =
  /(?!\t|\n|\u200C|\u200D|\uFE0E|\uFE0F)[\p{Cc}\p{Default_Ignorable_Code_Point}\uFFF9-\uFFFC]/gu;
const JOINED = /(?:\u200C|\u200D|\uFE0E|\uFE0F){3,}/gu;
// What leaves a place empty: every space, the two signs drawn as nothing, what
// Unicode gives to no character, and what stays of the above. Many together, in
// a line or as lines of their own, would leave what comes after them out of
// sight.
const EMPTY = String.raw`(?:[\t\p{Zs}\p{Cn}\u2800\u{1D159}]|\u200C|\u200D|\uFE0E|\uFE0F)`;
const EMPTY_LINE = new RegExp(`^${EMPTY}+$`, "gmu");
const LONG_GAP = new RegExp(`${EMPTY}{80,}`, "gu");
export const seenText = (text: string): string =>
  text
    .replaceAll(/\r\n?|\u2028|\u2029/gu, "\n")
    .replaceAll(UNSEEN, "")
    .replaceAll(JOINED, "")
    .replaceAll(LONG_GAP, " ")
    .replaceAll(EMPTY_LINE, "")
    .replaceAll(/\n{4,}/gu, "\n\n\n");

const parsed = (text: string): Record<string, unknown> => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return broken();
  }
  return isRecord(value) ? value : broken();
};

const checkVersion = (version: unknown): void => {
  if (version === VERSION) {
    return;
  }
  if (typeof version === "number" && version > VERSION) {
    refuse("core.agentTransfer.newer");
  }
  broken();
};

const onlyFields = (
  value: unknown,
  fields: readonly string[]
): Record<string, unknown> => {
  const record = isRecord(value) ? value : broken();
  const extra = Object.keys(record).find((key) => !fields.includes(key));
  return extra === undefined
    ? record
    : refuse("core.agentTransfer.unknownPart", {
        part: quoted(extra),
      });
};

const listOf = (value: unknown, most: number): unknown[] => {
  const list = Array.isArray(value) ? value : broken();
  return list.length > most ? tooMany() : list;
};

const oneName = (value: unknown): string =>
  typeof value === "string" ? cleanName(value) : "";

// `undefined` for what an agent here could not have.
const identityPart = (
  part: keyof Identity,
  value: unknown
): Partial<Identity> | undefined => {
  try {
    return { [part]: identityOf({ [part]: value })[part] };
  } catch (error) {
    if (error instanceof AgentRefusal) {
      return undefined;
    }
    throw error;
  }
};

function agentFrom(value: unknown, n: number): FileAgent {
  const a = onlyFields(value, AGENT_FIELDS);
  const name = oneName(a.name);
  if (name === "" || name.length > AGENT_LIMITS.name) {
    badAgent(n, "name");
  }
  const handle =
    typeof a.handle === "string" && HANDLE.test(a.handle)
      ? a.handle
      : badAgent(n, "handle");
  const instructions =
    typeof a.instructions === "string"
      ? seenText(a.instructions)
      : badAgent(n, "instructions");
  const identity = identityOf({});
  for (const part of IDENTITY) {
    Object.assign(
      identity,
      identityPart(part, part === "instructions" ? instructions : a[part]) ??
        badAgent(n, part)
    );
  }
  const look = identity.look ?? { color: colorOf(handle) };
  return { ...identity, handle, key: handle, look, name };
}

const skillFrom = (
  value: Record<string, unknown>,
  n: number,
  agents: string[]
): FileSkill => {
  const textOf = (part: "body" | "description" | "name"): string => {
    const written = value[part];
    const text = typeof written === "string" ? seenText(written).trim() : "";
    return text === "" ? badSkill(n, part) : text;
  };
  return skillRecipe({
    agents,
    body: textOf("body"),
    description: textOf("description"),
    name: skillName(textOf("name")) || badSkill(n, "name"),
  });
};

const checkOnce = (names: string[], key: string): void => {
  const twice = names.find((name, i) => names.indexOf(name) !== i);
  if (twice !== undefined) {
    refuse(key, { name: quoted(twice) });
  }
};

function readOwn(text: string): AgentsRead {
  const raw = parsed(text);
  if (raw.format !== FORMAT) {
    refuse("core.agentTransfer.notOne");
  }
  checkVersion(raw.version);
  const file = onlyFields(raw, FILE_FIELDS);
  const agents = listOf(file.agents, AGENT_FILE.agents).map((a, i) =>
    agentFrom(a, i + 1)
  );
  const keys = new Set(agents.map((a) => a.key));
  const skills = listOf(file.skills, AGENT_FILE.skills).map((value, i) => {
    const k = onlyFields(value, SKILL_FIELDS);
    const of = listOf(k.agents, AGENT_FILE.agents).filter(
      (key): key is string => typeof key === "string" && keys.has(key)
    );
    // A skill of none would be a skill of everyone's (skills.ts).
    return of.length === 0 ||
      !Array.isArray(k.agents) ||
      of.length !== k.agents.length
      ? badSkill(i + 1, "agents")
      : skillFrom(k, i + 1, of);
  });
  return { agents, left: [], skills };
}

// ---------- Tucano's team file ----------

// Markdown for a person, and the same team as JSON in a block of its own
// (src/core/team.ts). It has no list of what changed since: a field this reader
// doesn't know stays out, and what it knows and doesn't bring is said.
const OPENING = /```json (?:tucano-team|agent-desk-team)\n/u;
const EFFORTS: Record<string, string> = { max: "high", xhigh: "high" };

const listIn = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];
const holds = (value: unknown): boolean =>
  isRecord(value) && Object.keys(value).length > 0;

// A drawing this version can't show leaves the color, and then any color.
const tucanoLook = (a: Record<string, unknown>, key: string): AgentLook => {
  const { avatar, avatarFinish, color, customColor } = a;
  const looks = [{ avatar, avatarFinish, color, customColor }, { color }];
  for (const look of looks) {
    const read = identityPart("look", look);
    if (read?.look) {
      return read.look;
    }
  }
  return { color: colorOf(key) };
};

function tucanoAgent(value: unknown, n: number): FileAgent {
  const a = isRecord(value) ? value : broken();
  const name = cut(oneName(a.name), AGENT_LIMITS.name) || badAgent(n, "name");
  const key =
    typeof a.handle === "string" && a.handle !== ""
      ? a.handle
      : badAgent(n, "handle");
  const handle = [key.toLowerCase(), handleFrom(name)].find((h) =>
    HANDLE.test(h)
  );
  const effort = typeof a.effort === "string" ? a.effort : "";
  const instructions =
    typeof a.instructions === "string" ? seenText(a.instructions) : "";
  return {
    ...identityOf({}),
    ...identityPart("effort", EFFORTS[effort] ?? effort),
    ...(identityPart("instructions", instructions) ??
      badAgent(n, "instructions")),
    handle: handle ?? FALLBACK_HANDLE,
    key,
    look: tucanoLook(a, key),
    name,
    role: cut(oneName(a.role), AGENT_LIMITS.role),
  };
}

const tucanoLeft = (
  team: Record<string, unknown>,
  agents: Record<string, unknown>[]
): AgentFileLeft[] => {
  const left: [AgentFileLeft, boolean][] = [
    [
      "access",
      agents.some(
        (a) => holds(a.grants) || a.web !== false || a.computer === true
      ),
    ],
    ["models", agents.length > 0],
    ["routines", listIn(team.routines).length > 0],
    ["channels", listIn(team.channels).length > 0],
    [
      "structure",
      agents.some((a) =>
        [a.reportsTo, a.sectorName, a.sectorDoes, a.entry].some(Boolean)
      ),
    ],
  ];
  return left.flatMap(([what, there]) => (there ? [what] : []));
};

function readTucano(json: string): AgentsRead {
  const team = parsed(json);
  checkVersion(team.version);
  const listed = listOf(team.agents, AGENT_FILE.agents);
  const agents = listed.map((a, i) => tucanoAgent(a, i + 1));
  const keys = agents.map((a) => a.key);
  const skills = listOf(team.skills ?? [], AGENT_FILE.skills).flatMap(
    (value, i) => {
      const k = isRecord(value) ? value : broken();
      const named = listIn(k.agents);
      // None is every agent there: here, every agent of the file. One whose
      // agents didn't come has no one to use it.
      const of =
        named.length === 0 ? keys : keys.filter((key) => named.includes(key));
      const described =
        typeof k.description === "string" && k.description.trim() !== "";
      return of.length === 0
        ? []
        : [skillFrom(described ? k : { ...k, description: k.name }, i + 1, of)];
    }
  );
  return { agents, left: tucanoLeft(team, listed.filter(isRecord)), skills };
}

// What a file holds, or a Refusal that says what is wrong with it.
export function readAgentFile(file: string): AgentsRead {
  if (file.length > AGENT_FILE.text) {
    tooLong();
  }
  const text = file
    .replace(/^\uFEFF/u, "")
    .replaceAll("\r\n", "\n")
    .trim();
  let read: AgentsRead;
  if (text.startsWith("{")) {
    read = readOwn(text);
  } else {
    const opening = OPENING.exec(text) ?? refuse("core.agentTransfer.notOne");
    const start = opening.index + opening[0].length;
    const end = text.indexOf("\n```", start);
    read = end === -1 ? broken() : readTucano(text.slice(start, end));
  }
  if (read.agents.length === 0) {
    refuse("core.agentTransfer.none");
  }
  checkOnce(
    read.agents.map((a) => a.key),
    "core.agentTransfer.sameHandle"
  );
  checkOnce(
    read.skills.map((k) => k.name),
    "core.agentTransfer.sameSkill"
  );
  return read;
}
