// What an agent keeps of a conversation, as a page reads it
// (src/core/postgres/agent-memories.ts).
export const AGENT_MEMORY_LIMITS = {
  // Characters of all those that go with one request to the AI service.
  context: 4000,
  // Kept by one agent of one conversation.
  each: 50,
  // Read by a page at once, the newest.
  shown: 200,
  // Characters of one.
  text: 500,
} as const;

export interface AgentMemoryView {
  id: string;
  agentId: string;
  // Where it was said, and the only place where it is used.
  conversationId: string;
  text: string;
  keptBy: string;
  keptAt: number;
  editedBy?: string;
  editedAt?: number;
  // The agent uses it: everyone who reads the conversation now could read it.
  used: boolean;
  // This person may change it or delete it.
  canEdit: boolean;
}

export interface AgentMemoryList {
  memories: AgentMemoryView[];
  // There are older ones than these.
  more: boolean;
}
