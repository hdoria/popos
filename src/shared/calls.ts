// Audio and video calls in a conversation (docs/postgres-calls.md), as a page
// hears of them.

export const CALLS = {
  // How long someone is called for, in a conversation between two people.
  ringMs: 45_000,
} as const;

// In the call, or still being called.
export type CallPerson =
  | { id: string; joinedAt: number }
  | { id: string; ringsUntil: number };

export interface Call {
  conversationId: string;
  id: string;
  people: CallPerson[];
  startedAt: number;
  startedBy: string;
}

// For whoever came in: their page reaches the media at /calls/<id>/<entry>, and
// leaves with that `entry`. Coming in again, from any page, makes another one.
export interface EnteredCall extends Call {
  entry: string;
}

// `missed`: nobody answered, or whoever called gave up before.
export type CallEnd = "declined" | "missed" | "over";

// Between two people it lasts while both are in it, or one is being called. In
// a channel, while anyone is in it.
export const lasts = (pair: boolean, people: CallPerson[]): boolean =>
  pair ? people.length > 1 : people.some((p) => "joinedAt" in p);
