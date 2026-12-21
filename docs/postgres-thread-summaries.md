# Thread summaries on PostgreSQL

Open a thread to read its summary. Editing or clearing it works without an AI service. Generating one sends text to the [configured service](postgres-agents.md#what-leaves-the-server) only when requested. A thread summary stays on the first message, separate from the [summary of an entire agent DM](postgres-private-context.md).

## Access

In an agent DM, only the person who owns the DM can read or change the summary. In an open channel, the channel keeper and administrators who can see the channel can change it. In a closed channel, only the current keeper can change it. The server refuses changes in archived channels and conversations between two people.

In channels, a thread must start at or after the installation's first invitation, even for the owner. Open pages drop earlier channel summaries as soon as the first invitation arrives. This cutoff does not apply to DMs. When an open channel closes, people who retain access can still read existing summaries within that history limit. Anyone who joins or rejoins a closed channel sees summaries only for threads started after they joined. When both events share a millisecond, the stored message sequence decides which came first. Older memberships without that sequence exclude ties.

## Generation

The caller needs permission to invoke agents in this conversation. A DM also requires its agent to be active. The service receives the first message and the most recent replies that fit, in order. It receives only text written by people and agents in this thread. The server omits empty turns, system messages, saved summaries, personal notes and attachments. It offers no tools. The limits are 12 messages, 4,000 characters per message and 12,000 characters in total. A long thread can have a gap between its first message and the selected replies.

One request per thread can run at a time on the server. The server starts the call while it holds the chat locks and releases the database connection before waiting for the answer. Before saving, it checks access, readers, the first message, the selected text and the saved version again. It reads up to the last message sequence selected for that request. New replies can arrive in the meantime. They stay outside this summary. The server uses the last included message ID and stored sequence to list the messages covered at that exact millisecond. A later reply with the same timestamp enables another summary even if the page loads history out of order. An edit to the text the model saw invalidates the answer. Revoking access cannot recall text already sent to the service.

## Saving and checking

Migration `0035_thread_summaries.sql` adds the summary text, version, coverage time and ID of the last message covered to the first message. A summary can hold up to 20,000 characters. A manual edit preserves the coverage time of the last generated summary, or zero before the first generation. Every manual edit requires `expectedAt`. Send zero when creating a summary and the version shown in the editor for subsequent edits. Clearing the text advances the version too. A late response cannot overwrite a newer edit.

The server notifies readers after commit. A failed notification leaves the save intact. Anyone who missed the event gets the current summary on reopening the chat.

Run the following with Docker on disposable installations. The tests use fictitious messages and a simulated AI service.

```sh
POSTGRES_PROOF=1 npx --no-install vitest run test/postgres-thread-summaries.test.ts test/postgres-thread-delivery.test.ts test/postgres-drizzle-schema.test.ts --maxWorkers=1
```
