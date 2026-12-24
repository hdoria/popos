// Someone who came in with an invite, until they write something or close the
// card that receives them (docs/first-setup.md). The server decides it from
// what it kept when they joined; a page only shows what this says.
export interface Arrival {
  // The agents that answer this person now, the oldest first.
  agentIds: string[];
  // Who invited them, while that person is still here.
  byId?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

// What joining left in someone's preferences (PostgresPeople.accept). Null: no
// invite brought them, or they closed the card.
export const guestOf = (
  prefs: unknown
): { byId: string | undefined } | null => {
  const onboarding = isRecord(prefs) ? prefs.onboarding : undefined;
  const guest = isRecord(onboarding) ? onboarding.guest : undefined;
  if (!isRecord(guest) || guest.landed === true) {
    return null;
  }
  return { byId: typeof guest.byId === "string" ? guest.byId : undefined };
};
