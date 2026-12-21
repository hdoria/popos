# Channel summaries on PostgreSQL

Open the summary in the channel header. The panel reads it from the server when opened. People can edit and clear it without an AI service. It stays out of later agent requests. [DM context](postgres-private-context.md) and [thread summaries](postgres-thread-summaries.md) have their own rules.

## Readers and editors

Access to the channel is required, including for administrators. In an open channel, the keeper and administrators may edit the summary. In a closed channel only the keeper may edit it. Editing requires permission to post. Archived channels reject edits. Conversations between two people have no channel summary.

A summary cannot expose history before the first invitation, even to the owner. In a closed channel the oldest message used must be within the reader's history. Continuing readers retain their access when a channel closes. For a first manual draft without source messages, the server records the current memberships in the closed channel. An edit preserves the original boundary. A new keeper who cannot read the old text sees a blank field and a version number and can start over.

## Generation

Asking the service to replace a summary requires permission to invoke agents. The service receives only instructions and up to 12 recent top-level messages from people and completed agent answers, up to 4,000 characters each and 12,000 in total. Thread replies, attachments, routine prompts, failed answers, tool proposals and the previous summary stay out. The request offers no tools. The service may charge for a request even if the result is discarded.

The server allows one generation at a time per channel. If the same messages are still the latest eligible sources, it explains that there are no new messages and keeps the existing summary without calling the service again. It releases the database connection while waiting. It checks the audience, permissions, version and original messages again before saving. Later messages can arrive during generation. The stored IDs at the final timestamp let the panel recognize a later message in the same millisecond.

## Storage and verification

Migration `0043_channel_summaries.sql` creates one row per channel with up to 20,000 characters. The panel sends the version it read on every edit or generation, using zero for the first save. A concurrent edit wins over a late generation. After commit, current channel readers get a signal with only the channel ID. An open panel for that channel reads again. Reopening recovers a missed signal.

With Node 24, Docker and Playwright Chromium, use disposable installations and the simulated service.

```sh
export NODE_OPTIONS=--no-experimental-sqlite
npm run build
POSTGRES_PROOF=1 npx --no-install vitest run test/postgres-channel-summaries.test.ts test/postgres-channel-summaries-ui.test.tsx test/postgres-web-channels-ui.test.ts test/postgres-drizzle-schema.test.ts --maxWorkers=2
```
