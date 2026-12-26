// The calls under way in the conversations this person reads
// (docs/postgres-calls.md): what the opening brought, then each one as the
// server tells it is now. Being in one is call-room.ts.
import type { Call } from "../../shared/calls";
import type { Conversation } from "../../shared/types";
import { agentsSpeak, onPostgres, serves } from "./served";
import { watched } from "./watched";

const underWay = watched<readonly Call[]>([]);

export const useCalls = underWay.use;

export const callIn = (conversationId: string): Call | undefined =>
  underWay.get().find((call) => call.conversationId === conversationId);

export const useCallIn = (conversationId: string): Call | undefined =>
  useCalls().find((call) => call.conversationId === conversationId);

export const openedWithCalls = (calls: readonly Call[]): void => {
  underWay.set(calls);
};

// There is one at most in each conversation.
export const noCallIn = (conversationId: string): void => {
  underWay.set(
    underWay.get().filter((call) => call.conversationId !== conversationId)
  );
};

export const callNow = (call: Call): void => {
  noCallIn(call.conversationId);
  underWay.set([...underWay.get(), call]);
};

export const isIn = (call: Call, personId: string): boolean =>
  call.people.some((p) => p.id === personId && "joinedAt" in p);

// Being called, and hasn't answered.
export const isRung = (call: Call, personId: string): boolean =>
  call.people.some((p) => p.id === personId && "ringsUntil" in p);

// Only a server with somewhere for the media to go answers these.
export const offersCalls = (conversation: Conversation): boolean =>
  onPostgres() &&
  serves("startCall", "joinCall", "leaveCall", "declineCall") &&
  (conversation.kind === "channel" || agentsSpeak()) &&
  conversation.archived !== true;
