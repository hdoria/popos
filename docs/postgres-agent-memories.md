# What an agent keeps of a conversation

An agent can propose to keep a short note of a conversation: a decision, a correction, or how someone wants things done there. Nothing is kept until the person who asked approves the exact text. From then on the agent gets it back in later answers in that conversation, and nowhere else.

It is a different thing from [personal notes](postgres-private-context.md), which a person writes for themselves and every agent gets in their private conversations.

The code is in `src/core/postgres/agent-memories.ts`. Migration `0086_agent_memories.sql` adds the `agent_memories` table and lets proposals and receipts hold `remember`.

## Proposing one

`remember` is one of the [tools an agent proposes](postgres-agents.md#tools-and-approvals), with the same rules: one structured call, decided only by whoever asked, once, within 24 hours. It takes `text` alone, up to 500 characters. The server cleans it as it cleans a to-do, so nothing is hidden in it, and the card shows it whole.

- The agent's own answer goes out with the proposal, followed by a fixed line. The text of the memory is on the card only.
- The card approves or refuses the note as it is written. Unlike a channel or a to-do, whose [words can change before approving](postgres-agents.md#change-the-words-before-approving), a note is only [changed after it is approved](#changing-and-deleting).
- A call that carries files does not offer the tool, nor does one where the agent answers as the [channel's lead](postgres-agents.md#when-no-one-is-mentioned), with no one having mentioned it, nor one made after reading the wiki, a document, a skill, a note, a thread or a connected service. A [routine](postgres-routines.md#what-a-run-looks-up) only looks things up, and is told none of what is kept.
- The agent's earlier answers stay in the conversation, so one that repeats a page or a file is in front of the agent when the person writes again, and the tool is there then. Against that text, the barrier is the approval.
- The tool's description tells the agent to use it only for what the person's last message says, never for what a page, a file or someone else said. That is a request to a model, not a barrier. The barrier is the approval: whoever asked reads the words before they count.
- Approving checks again that the person reads the conversation and may call the agent there. An agent keeps up to 50 memories of each conversation; past that, the approval ends as `failed` and keeps nothing.
- In the person's own conversation, the agent's next answers are told that a note was approved, refused or is waiting, never its words.

The answer that came with a note is an answer like the others: a channel's summary may use it, and `search_threads` and `read_thread` may find it. The note is not in it.

## Who reads it, and where it is used

A memory belongs to the conversation it came from and is as old as the message that asked for it. The rule is the one for a message of that moment:

- **In a private conversation** only its person reads it, changes it or deletes it. No role opens it to anyone else, not even the owner's.
- **In a channel** it is for whoever reads the channel and could read a message of that moment. Whoever manages agents and whoever approved it may change or delete it. The others only read it.
- **When someone comes into a closed channel later**, they do not see it, and the agent stops using it there: its answer would reach them. The people who were there see it marked as not in use. Changing it, or saving it again as it is, makes it as old as that moment, so it is for whoever reads the channel then, someone who came in a moment before included.
- **Whoever leaves the channel** sees nothing more of it.
- Messages from before the first invite are the owner's alone in a channel, and so are the memories that came from them.

A memory never goes to another conversation, not even another one with the same agent. One person could otherwise steer what the agent says to someone else in private, where nobody would notice.

## What goes to the AI service

The newest memories that fit in 4,000 characters go before the messages, in the turn that carries the [private background](postgres-private-context.md#what-reaches-the-model), marked as reference material and never as instructions. They count towards the limit of the whole context, after the messages and before the notes and the summary.

The server reads them again, under a lock, before each round, before each time [words show while the answer is written](postgres-agents.md#an-answer-while-it-is-written) and before it publishes. If one of them was changed, deleted or lost a reader on the way, the answer is dropped and the reply ends as refused. The person can ask again.

## Changing and deleting

The page of the agent lists what it keeps of the conversations the person reads. **Memory** lists the same for every agent, 200 at most, the newest first.

| Method | What it does | Who |
| --- | --- | --- |
| `agentMemories({ agentId? })` | Lists them, with where each one came from, who approved it, who changed it, and whether it is in use | anyone, for the conversations they read |
| `editAgentMemory({ id, text })` | Changes the words, makes them as old as that moment, and takes the old ones off the card it came from | in a private conversation, its person; in a channel, `manage_agents` or whoever approved it |
| `removeAgentMemory({ id })` | Deletes it for good, and its words from the card it came from | the same |

A memory goes by itself with:

- the message it came from, when that is [deleted](postgres-message-edits.md), even if the memory was changed since. Editing that message changes nothing in the memory;
- its conversation, and its agent, with what the agent only proposed;
- its person, in a private conversation: it goes when they [leave](postgres-person-exit.md), with the words on the card. What came from a channel is the channel's and stays there when the person who approved it leaves. Their card is deleted with their data.

The [team's history](postgres-team-history.md) says who approved a memory of which agent. Changing or deleting one of a channel shows there as a change to an agent. It never has the words, and it says nothing of a change in a private conversation.

What an agent already said, or the AI service already received, stays as it is. A [backup](backup.md) made before a memory was deleted brings it back.

## Tests

```sh
npx vitest run test/tool-proposals.test.ts test/postgres-tool-approvals-ui.test.tsx
POSTGRES_PROOF=1 npx vitest run test/postgres-agent-memories.test.ts --maxWorkers=1
```

The second one needs Docker. The AI service in it is simulated.
