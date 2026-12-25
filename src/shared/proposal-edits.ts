// The words of a proposal, changed by whoever asked before they approve it
// (docs/postgres-agents.md, "Change the words before approving"), with no
// database and no page: both use these rules.
//
// Only words change. The tool, the service and its account, the day, who does
// it and every value that isn't text stay as the agent proposed them: a text
// is named by its place in the proposal, and a place it lacks changes nothing.
// What the person writes goes through the same tidying and limits as what an
// agent sends, on the card first. They approve the words as they read there,
// and the server takes those words exactly or refuses them.
import {
  argumentsOf,
  SERVICE_LIMITS,
  shownArguments,
  shownText,
} from "./agent-service-tools";
import type { ServiceAction, ServiceArguments } from "./agent-service-tools";
import {
  hasWords,
  proposalOf,
  TOOL_LIMITS,
  withoutHidden,
} from "./tool-approvals";
import type {
  ChannelProposal,
  Proposal,
  TaskProposal,
  ToolProposalView,
} from "./tool-approvals";
import { MAX_TASK_NOTES, MAX_TASK_TITLE } from "./types";

// Of a service's call. One with more is approved or refused as it is.
export const EDITABLE_TEXTS = 30;

// What a page needs to change a proposal's words. Of a service's call, only
// its arguments.
export type EditableProposal =
  | ChannelProposal
  | TaskProposal
  | { tool: "service_propose"; args: Pick<ServiceAction, "arguments"> };

// Words by their place in the proposal.
export type ProposalTexts = Record<string, string>;

export interface ProposalText {
  // Its place: a field, or the path to it in a call's arguments (RFC 6901).
  at: string;
  // The same place, to be read. Unset for a field of this app.
  label?: string;
  // Whether it may take more than one line.
  lines: boolean;
  max: number;
  // Whether it may be left empty.
  optional: boolean;
  text: string;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const step = (key: number | string): string =>
  `/${String(key).replaceAll("~", "~0").replaceAll("/", "~1")}`;

// Every text in a call's arguments, however deep, in the order they are shown.
function textsIn(
  held: unknown,
  at = "",
  named: readonly string[] = []
): ProposalText[] {
  if (typeof held === "string") {
    return [
      {
        at,
        label: shownText(named.join(" › ")),
        lines: true,
        max: SERVICE_LIMITS.proposed,
        optional: held === "",
        text: held,
      },
    ];
  }
  return typeof held === "object" && held !== null
    ? Object.entries(held).flatMap(([key, one]) =>
        textsIn(one, at + step(key), [...named, key])
      )
    : [];
}

// The same arguments, with these words in their places.
function rewritten(
  held: unknown,
  words: ReadonlyMap<string, string>,
  at = ""
): unknown {
  if (typeof held === "string") {
    return words.get(at) ?? held;
  }
  if (Array.isArray(held)) {
    return held.map((one, i) => rewritten(one, words, at + step(i)));
  }
  return isObject(held)
    ? Object.fromEntries(
        Object.entries(held).map(([key, one]) => [
          key,
          rewritten(one, words, at + step(key)),
        ])
      )
    : held;
}

const field = (
  at: string,
  text: string | undefined,
  max: number,
  how: { lines?: true; optional?: true } = {}
): ProposalText => ({
  at,
  lines: how.lines ?? false,
  max,
  optional: how.optional ?? false,
  text: text ?? "",
});

// The words a person may change in a proposal: none in one that has no place
// for them, or too many.
export function textsOf(p: EditableProposal): ProposalText[] {
  if (p.tool === "create_channel") {
    return [
      field("name", p.args.name, TOOL_LIMITS.channelName),
      field("topic", p.args.topic, TOOL_LIMITS.channelTopic, {
        optional: true,
      }),
    ];
  }
  if (p.tool === "create_task") {
    return [
      field("title", p.args.title, MAX_TASK_TITLE),
      field("notes", p.args.notes, MAX_TASK_NOTES, {
        lines: true,
        optional: true,
      }),
    ];
  }
  const found = textsIn(p.args.arguments);
  return found.length > EDITABLE_TEXTS ? [] : found;
}

// A text on its way to a service: its lines and spaces as written, without
// what nobody would see in it.
const plainText = (text: string): string =>
  withoutHidden(
    text
      .replaceAll(/\r\n?|[\u2028\u2029]/gu, "\n")
      .replaceAll(/(?![\n\t])\p{Cc}/gu, "")
  );

function reworded(
  p: EditableProposal,
  places: readonly ProposalText[],
  words: ReadonlyMap<string, string>
): EditableProposal | undefined {
  if (p.tool === "service_propose") {
    const kept = new Map([...words].map(([at, t]) => [at, plainText(t)]));
    const empty = places.some(
      ({ at, optional }) => !optional && !hasWords(kept.get(at) ?? "-")
    );
    const args = empty
      ? undefined
      : argumentsOf(rewritten(p.args.arguments, kept), SERVICE_LIMITS.proposed);
    return args && { args: { ...p.args, arguments: args }, tool: p.tool };
  }
  // As if the agent had called the tool with these words: one set of rules.
  const said = (at: string, was?: string): string | null =>
    words.get(at) ?? was ?? null;
  const args =
    p.tool === "create_channel"
      ? { name: said("name", p.args.name), topic: said("topic", p.args.topic) }
      : {
          agent_does_it: p.args.byAgent === true,
          due: p.args.due ?? null,
          notes: said("notes", p.args.notes),
          title: said("title", p.args.title),
        };
  const made = proposalOf(
    [{ arguments: JSON.stringify(args), name: p.tool }],
    [p.tool]
  );
  return made?.tool === "create_channel" || made?.tool === "create_task"
    ? made
    : undefined;
}

const wordsIn = (p: EditableProposal): Map<string, string> =>
  new Map(textsOf(p).map(({ at, text }) => [at, text]));

// Its words by their place, as an editor starts from them.
export const typedIn = (p: EditableProposal): ProposalTexts =>
  Object.fromEntries(wordsIn(p));

// Words kept from an earlier visit, back in the places this proposal has. One
// they say nothing of reads as the agent wrote it.
export const typedOver = (
  p: EditableProposal,
  kept: ProposalTexts
): ProposalTexts =>
  Object.fromEntries(
    [...wordsIn(p)].map(([at, text]) => [at, kept[at] ?? text])
  );

// A proposal as it would run with these words, and only the words that differ
// from the agent's, as they are kept. Undefined when one has no place in it,
// is empty where it can't be, or is too long.
export function withWords(
  p: EditableProposal,
  typed: ProposalTexts
): { proposal: EditableProposal; texts: ProposalTexts } | undefined {
  const places = textsOf(p);
  const was = wordsIn(p);
  const words = new Map(Object.entries(typed));
  const fits = [...words].every(
    ([at, text]) =>
      was.has(at) &&
      typeof text === "string" &&
      text.length <= (places.find((one) => one.at === at)?.max ?? 0)
  );
  const changed = new Map([...words].filter(([at, t]) => was.get(at) !== t));
  if (!fits) {
    return undefined;
  }
  if (changed.size === 0) {
    return { proposal: p, texts: {} };
  }
  const proposal = reworded(p, places, changed);
  return (
    proposal && {
      proposal,
      texts: Object.fromEntries(
        [...wordsIn(proposal)].filter(([at, text]) => was.get(at) !== text)
      ),
    }
  );
}

// What a page may change of a proposal, or nothing: a routine and a memory are
// approved or refused as they are.
export function editableOf(p: Proposal): EditableProposal | undefined {
  if (p.tool === "service_propose") {
    const { tool } = p;
    const editable = { args: { arguments: p.args.arguments }, tool } as const;
    return textsOf(editable).length > 0 ? editable : undefined;
  }
  return p.tool === "create_channel" || p.tool === "create_task"
    ? p
    : undefined;
}

// The proposal whoever asked approves with these words of theirs. The words are
// what they read on the card: ones the server would keep any other way are
// refused, never mended, so nothing runs that they did not read.
export function approvedWith(p: Proposal, sent: unknown): Proposal | undefined {
  const editable = editableOf(p);
  if (editable === undefined || !isObject(sent)) {
    return undefined;
  }
  const typed = Object.entries(sent);
  if (
    !typed.every((one): one is [string, string] => typeof one[1] === "string")
  ) {
    return undefined;
  }
  const asked = withWords(editable, Object.fromEntries(typed));
  if (asked === undefined) {
    return undefined;
  }
  const kept = wordsIn(asked.proposal);
  if (!typed.every(([at, text]) => kept.get(at) === text)) {
    return undefined;
  }
  if (Object.keys(asked.texts).length === 0) {
    return p;
  }
  const { proposal } = asked;
  if (p.tool === "service_propose") {
    const args: ServiceArguments | undefined =
      proposal.tool === p.tool ? proposal.args.arguments : undefined;
    return args && { ...p, args: { ...p.args, arguments: args, edited: true } };
  }
  if (proposal.tool === "service_propose") {
    return undefined;
  }
  return proposal.tool === "create_channel"
    ? { args: { ...proposal.args, edited: true }, tool: proposal.tool }
    : { args: { ...proposal.args, edited: true }, tool: proposal.tool };
}

// The card as it would read with these words: what the person approves.
export function previewOf(
  view: ToolProposalView,
  p: EditableProposal
): ToolProposalView {
  if (view.tool === "create_channel" && p.tool === "create_channel") {
    const { name, topic } = p.args;
    return { ...view, channelName: name, channelTopic: topic };
  }
  if (view.tool === "create_task" && p.tool === "create_task") {
    const { notes, title } = p.args;
    return { ...view, notes, title };
  }
  return view.tool === "service_propose" && p.tool === "service_propose"
    ? { ...view, arguments: shownArguments(p.args.arguments) }
    : view;
}
