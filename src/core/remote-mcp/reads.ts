// Whether a tool only reads (docs/adr/0011). What a service declares is taken
// when nothing says otherwise, and its own name is the first thing that can:
// "delete_issue" declared as reading is a mistake or a lie, and "run_sql" does
// whatever it is handed.
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

import {
  CHANGE_WORDS,
  classify,
  floorOf,
  READ_WORDS,
  RUNS_CODE,
  SENSITIVE_WORDS,
  words,
} from "../../shared/classify";

const RUNS = new Set([...RUNS_CODE, "call", "evaluate", "invoke"]);
// What such a tool is handed says what it does, wherever the word is.
const HANDED = new Set(["bash", "graphql", "http", "shell", "sql"]);
// "query" and "api_request" say as little; "search_query" is a search.
const ANYTHING = new Set(["query", "request"]);

const isRead = (w: string): boolean => READ_WORDS.has(w);
const acts = (w: string): boolean =>
  SENSITIVE_WORDS.has(w) || CHANGE_WORDS.has(w) || RUNS.has(w);

// "get_merge_request" reads a merge; "merge_request" and "get_and_delete" do
// not.
function nameAgrees(name: string): boolean {
  const said = words(name);
  if (said.some((w) => HANDED.has(w))) {
    return false;
  }
  const last = said.at(-1);
  if (
    last !== undefined &&
    ANYTHING.has(last) &&
    !said.slice(0, -1).some(isRead)
  ) {
    return false;
  }
  if (said.includes("and") && said.some(acts)) {
    return false;
  }
  const verb = said.find((w) => isRead(w) || acts(w));
  return verb === undefined ? classify({ name }) !== "sensitive" : isRead(verb);
}

// A name alone never decides that a tool reads: it only takes that back.
// `known`: tools the catalog knows only read, though their names or the
// service say less of them.
export function readsOnly(tool: Tool, known: readonly string[] = []): boolean {
  const { annotations, name } = tool;
  const floor = floorOf({ _meta: tool._meta, name });
  if (
    (floor !== undefined && floor !== "read") ||
    annotations?.destructiveHint === true
  ) {
    return false;
  }
  return (
    known.includes(name) ||
    (annotations?.readOnlyHint === true &&
      // The runners every app's actions go through, by their own names.
      classify({ annotations: { readOnlyHint: true }, name }) === "read" &&
      nameAgrees(name))
  );
}
