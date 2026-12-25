// Where agents run code (docs/agent-computers.md), as the owner and
// administrators see it: the runners connected to this server and the agents
// that may use one.
export const COMPUTER_LIMITS = { name: 40, runners: 5 } as const;

export interface RunnerView {
  connected: boolean;
  createdAt: number;
  id: string;
  name: string;
  // Its isolated environments that passed their last check, and the ones that
  // didn't, which nothing uses. None while it is not connected.
  ready: number;
  refused: number;
}

export interface ComputersView {
  // The ids of the agents that may use a computer.
  agents: string[];
  runners: RunnerView[];
  // Where a runner finds this server.
  server: string;
}
