// How much an agent's model thinks before it answers. Whoever manages agents
// picks it, and it counts only where the model in use takes it.
export const AGENT_EFFORTS = ["low", "medium", "high"] as const;
export type AgentEffort = (typeof AGENT_EFFORTS)[number];

// What more thinking takes: tokens above the answer's own limit, since
// thinking counts toward it, and how many times longer an answer may take.
export const EFFORT_NEEDS: Record<
  AgentEffort,
  { room: number; times: number }
> = {
  high: { room: 24_576, times: 4 },
  low: { room: 4096, times: 1 },
  medium: { room: 10_240, times: 2 },
};

// The most the model takes, up to what was asked: an agent keeps its choice
// when its model, or the installation's default, changes.
export function effortWith(
  takes: readonly AgentEffort[] | undefined,
  asked: AgentEffort | undefined
): AgentEffort {
  const most = AGENT_EFFORTS.indexOf(asked ?? "low");
  return (
    AGENT_EFFORTS.slice(0, most + 1).findLast(
      (e) => takes?.includes(e) === true
    ) ?? "low"
  );
}
