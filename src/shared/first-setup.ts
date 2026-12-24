// What a new installation still lacks before its owner gets a first answer: an
// agent, and an AI for it (docs/first-setup.md). The server reads the facts and
// decides here; a page only shows what this says.

// What the owner's preferences keep of it. Unset: they never began.
export const FIRST_SETUP_MARKS = ["started", "later"] as const;
export type FirstSetupMark = (typeof FIRST_SETUP_MARKS)[number];

export interface FirstSetup {
  // The agent it goes on with. Unset: none was made here yet.
  agentId?: string;
  // Put off: the app opens, and says what is missing.
  later: boolean;
}

export interface FirstSetupFacts {
  // The oldest agent not set aside.
  agentId?: string | undefined;
  // Agents and AI there are or ever were. What an owner took away later is
  // their choice, not a new installation.
  hadAgent: boolean;
  hadAi: boolean;
  mark: unknown;
  owner: boolean;
}

// Null: nothing is missing, or it isn't this person's to do.
export const firstSetupOf = ({
  agentId,
  hadAgent,
  hadAi,
  mark,
  owner,
}: FirstSetupFacts): FirstSetup | null => {
  const began = FIRST_SETUP_MARKS.some((m) => m === mark);
  if (!owner || (hadAgent && hadAi) || (!began && (hadAgent || hadAi))) {
    return null;
  }
  const later = mark === "later";
  if (!hadAgent) {
    return { later };
  }
  return agentId === undefined ? null : { agentId, later };
};
