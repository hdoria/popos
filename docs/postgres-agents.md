# Agent conversations on PostgreSQL

This module stores agents, private conversations and pending replies for one installation. The web server on PostgreSQL serves them to the browser (see [In the browser](#in-the-browser)). The desktop keeps its existing engines.

## Who can call an agent

- Creating and editing an agent and reading its instructions require `manage_agents`. The administration log records ids and the names of changed fields.
- Sending a message requires `post`. Invoking an agent also requires `talk_to_agents`, and a private conversation requires `dm_agents`. A private conversation belongs to the person who opened it.
- In a channel, mention an agent by handle. Mentions inside code and replies written by agents do not start calls. A message naming more than three agents is rejected.

## What leaves the server

The OpenAI adapter reads `TUCANO_OPENAI_API_KEY` and optionally `TUCANO_OPENAI_MODEL` from the server environment. The default model is `gpt-5.4-mini`. Without a service, people can keep talking. The adapter calls the Responses API with `store: false` and no tools. A provider request still sends the agent instructions and conversation text to OpenAI.

The worker checks access and starts the request under the same locks that protect membership and role changes. It releases the connection before waiting for the response. A change after dispatch cannot recall text already sent. The worker checks access again when writing the answer.

The context covers at most 12 messages and 12,000 characters in the same conversation and thread, through the message that called the agent. In a closed channel the membership records the last message sequence already present at entry. That sequence separates messages written in the same millisecond. For older memberships without a sequence, the worker excludes earlier context tied with the entry time.

Closing a channel keeps pending requests from people who keep access. A queued request still includes the message that called the agent. Other messages from before the channel closed stay out of its context. Removing a person and adding them back starts a new membership and cancels their earlier requests.

## Queue and restart

One process runs the queue for an installation. Up to two calls run at once. A person can have three replies waiting or running across all conversations. Requests time out after 45 seconds. On restart the worker resumes pending replies and marks interrupted requests without sending them again. A [restore](postgres-restore.md) marks both pending and running calls as interrupted because the original server may already have sent them.

If dispatch or saving the answer fails in the database, the worker checks access again before posting a short interruption notice. If even the notice fails, the worker updates just the status to release the person's slot. After an outage the next queue run or new request retries that status update. It never resends the request to the provider.

## In the browser

The web server builds the chat with its agents once (`PostgresChatPages`, `src/server/postgres-chat.ts`) and adds four methods through `src/server/postgres-agents.ts`. Each one reads the person from the server's sign-in and checks the rule again in the database.

| Method | What it does | Who |
|---|---|---|
| `openDm({ agentId })` | Returns the person's own conversation with that agent, the same one every time | `talk_to_agents` and `dm_agents` |
| `createAgent({ name, handle?, instructions? })` | Makes an agent | `manage_agents` |
| `updateAgent({ id, name?, handle?, instructions? })` | Changes its name, handle or instructions | `manage_agents` |
| `agentReplies({ conversationId })` | Lists the replies this person asked for in a conversation they read | anyone who reads it |

Talking to an agent needs no method of its own. A message in an agent's private conversation, or one naming agents by `@handle` in a channel, queues their replies in its own transaction. In a conversation between two people an `@handle` stays text.

The opening tells each page whether agents answer on this server and whether its person manages agents (`postgres.agents`). Only pages of people who manage agents get the instructions. After a change of roles, `PostgresChatPages.peopleChanged()` sends each open page the agents again, with or without instructions, and an `agent_access` event. A read from before the change never arrives after a newer one.

Each change to a reply reaches its person's pages as an `agent_replies` event, after the commit: waiting, being written, answered, failed or cancelled. The page shows that over the field. Without an AI service the page says agents don't answer, people keep talking, and nothing is queued.

The server reads `TUCANO_OPENAI_API_KEY` at start and calls `start()` before it listens. Errors from the provider never reach a page or the log.

## Tests

With Node.js 24, Docker and a disposable installation, run the following from the repository root.

```sh
npm ci
POSTGRES_PROOF=1 npx vitest run test/postgres-agent-rules.test.ts test/postgres-agents.test.ts --maxWorkers=1
```

These tests use a simulated service. They need no OpenAI key. They cover permission changes before dispatch and before delivery, concurrent messages, the membership boundary, isolation and restart.

For the web server and the browser, build first and run the PostgreSQL proofs. The browser test needs Chromium from the lockfile's Playwright.

```sh
npm run build
POSTGRES_PROOF=1 npx vitest run test/postgres-web-agents.test.ts test/postgres-web-agents-ui.test.ts --maxWorkers=1
```

The server test answers the provider through a transport the test injects into the server's own client. The browser test loads `test/helpers/fake-openai.mjs` into the server process, which answers the Responses API locally and refuses any other address outside the machine.
