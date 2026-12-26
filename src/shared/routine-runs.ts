import type { BoardReplyProgress } from "./agents";
import type { Message } from "./types";

// Older runs of routines, in the conversations a person reads
// (src/core/postgres/routine-history.ts): each request with its whole thread,
// how those that ran for them went, and from when every run is here.
export interface RoutineRuns {
  messages: Message[];
  replies: BoardReplyProgress[];
  since: number;
}
