# Agent conversations on PostgreSQL

This module stores agents, private conversations and pending replies for one installation. The HTTP server and browser need a separate integration. The desktop keeps its existing engines.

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

One process runs the queue for an installation. Up to two calls run at once. A person can have three replies waiting or running across all conversations. Requests time out after 45 seconds. On restart the worker resumes pending replies and marks interrupted requests without sending them again.

If dispatch or saving the answer fails in the database, the worker checks access again before posting a short interruption notice. If even the notice fails, the worker updates just the status to release the person's slot. After an outage the next queue run or new request retries that status update. It never resends the request to the provider.

## Tests

With Node.js 24, Docker and a disposable installation, run the following from the repository root.

```sh
npm ci
POSTGRES_PROOF=1 npx vitest run test/postgres-agent-rules.test.ts test/postgres-agents.test.ts --maxWorkers=1
```

These tests use a simulated service. They need no OpenAI key. They cover permission changes before dispatch and before delivery, concurrent messages, the membership boundary, isolation and restart.
