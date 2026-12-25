// Where agents run code (docs/agent-computers.md), as the owner and
// administrators see it: the runners connected to this server and the agents
// that may use one.
export const COMPUTER_LIMITS = { name: 40, runners: 5 } as const;

export interface RunnerView {
  connected: boolean;
  id: string;
  name: string;
  // Its environments, by how the last check went: isolated, reaching something
  // they shouldn't, and without an answer. Only the first are used. None while
  // it is not connected.
  ready: number;
  refused: number;
  silent: number;
}

export interface ComputersView {
  // The ids of the agents that may use a computer.
  agents: string[];
  // Whether a runner in a container could use that address.
  reaches: boolean;
  runners: RunnerView[];
  // Where a runner finds this server.
  server: string;
}
