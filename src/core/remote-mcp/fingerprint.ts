// A tool as its service described it, as one short word: the same as long as
// its name, its description, its arguments and whether it only reads are.
import { createHash } from "node:crypto";

import type { RemoteTool } from "./session";

// The database gives a schema back with its keys in an order of its own.
const ordered = (v: unknown): unknown => {
  if (Array.isArray(v)) {
    return v.map(ordered);
  }
  return typeof v === "object" && v !== null
    ? Object.entries(v)
        .toSorted(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, held]) => [key, ordered(held)])
    : v;
};

export const fingerprintOf = ({
  description,
  inputSchema,
  name,
  reads,
}: RemoteTool): string =>
  createHash("sha256")
    .update(JSON.stringify([name, reads, description, ordered(inputSchema)]))
    .digest("base64url");
