# Thread summaries on PostgreSQL

Open a thread to read its summary. Editing or clearing it works without an AI service. Generating one sends text to the [configured service](postgres-agents.md#what-leaves-the-server) only when requested. A thread summary stays on the first message, separate from the [summary of an entire agent DM](postgres-private-context.md).

## Access

In an agent DM, only the person who owns the DM can read or change the summary. In an open channel, the channel keeper and administrators who can see the channel can change it. In a closed channel, only the current keeper can change it. The server refuses changes in archived channels and conversations between two people.

The channel's first message for this thread must be at or after the installation's first invitation, even for the owner. In a closed channel, the reader must have joined before the first message. When both events share a millisecond, the stored message sequence decides which came first. Older memberships without that sequence exclude ties.

## Generation

The caller needs permission to invoke agents in this conversation. A DM also requires its agent to be active. The service receives the first message and the most recent replies that fit, in order. It receives only text written by people and agents in this thread. The server omits empty turns, system messages, saved summaries, personal notes and attachments. It offers no tools. The limits are 12 messages, 4,000 characters per message and 12,000 characters in total. A long thread can have a gap between its first message and the selected replies.

One request per thread can run at a time on the server. The server starts the call while it holds the chat locks and releases the database connection before waiting for the answer. Before saving, it checks access, readers, the first message, the selected text and the saved version again. A change to those inputs can invalidate a pending result. Revoking access cannot recall text already sent to the service.

## Saving and checking

Migration `0035_thread_summaries.sql` adds the summary text, version and coverage time to the first message. A summary can hold up to 20,000 characters. A manual edit preserves the coverage time of the last generated summary, or zero before the first generation. Clearing the text advances the version too. An edit with `expectedAt` must match the stored version, using zero for a first edit. A late response cannot overwrite a newer edit. The server notifies readers after commit.

Run the following with Docker on disposable installations. The tests use fictitious messages and a simulated AI service.

```sh
POSTGRES_PROOF=1 npx --no-install vitest run test/postgres-thread-summaries.test.ts test/postgres-thread-delivery.test.ts test/postgres-drizzle-schema.test.ts --maxWorkers=1
```
