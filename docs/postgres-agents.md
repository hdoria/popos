# Agent conversations on PostgreSQL

This module stores agents, private conversations and pending replies for one installation. The web server on PostgreSQL serves them to the browser (see [In the browser](#in-the-browser)). The desktop connects to the same server.

## Who can call an agent

- Creating and editing an agent and reading its instructions require `manage_agents`. The administration log records ids and the names of changed fields.
- Sending a message requires `post`. Invoking an agent also requires `talk_to_agents`, and a private conversation requires `dm_agents`. A private conversation belongs to the person who opened it.
- In a team channel, mention an agent by handle. When the installation has just one person and the channel has one fixed agent, a message without a mention calls that agent. Both conditions must still hold at dispatch and publication. Mentions inside code and replies written by agents do not start calls. A message naming more than three agents is rejected.

## Where the answer goes

The [routing rules](../src/core/message-routing.ts) run without a database. The server stores the answer's destination in `agent_replies.thread_id` when it writes the person's message. A call inside a thread stays there, including a reply to a reply. A new call in a team channel starts a thread under the message that called the agent. A solo channel or a private conversation with an agent uses its [reply preference](postgres-channels.md#where-agents-answer). A mention between two people stays plain text on this server.

The worker reads context from the original request's thread, independently of the answer's destination. The first call in a channel can therefore include previous top-level messages. A follow-up in the resulting thread sees the root and that thread's replies, subject to the same history and membership limits. A failure note goes where the answer would have gone.

## What leaves the server

The OpenAI adapter reads `TUCANO_OPENAI_API_KEY` and optionally `TUCANO_OPENAI_MODEL` from the server environment. The default model is `gpt-5.4-mini`. Without a service, people can keep talking. The adapter calls the Responses API with `store: false`. It offers a tool only as described in [Tools and approvals](#tools-and-approvals) and [Questions in a DM](#questions-in-a-dm). A provider request sends the agent instructions and conversation text to OpenAI. In a private conversation, top-level requests may also include [recent personal notes and the saved summary](postgres-private-context.md). It sends pictures and PDFs only as described in [Files sent to an agent](#files-sent-to-an-agent).

The worker checks access and starts the request under the same locks that protect membership and role changes. It releases the connection before waiting for the response. A change after dispatch cannot recall text already sent. The worker checks access again when writing the answer.

The context covers at most 12 messages and 12,000 characters in the same conversation and thread, through the message that called the agent. In a closed channel the membership records the last message sequence already present at entry. That sequence separates messages written in the same millisecond. For older memberships without a sequence, the worker excludes earlier context tied with the entry time.

Closing a channel keeps pending requests from people who keep access. A queued request still includes the message that called the agent. Other messages from before the channel closed stay out of its context. Removing a person and adding them back starts a new membership and cancels their earlier requests.

## Files sent to an agent

Pictures and files attached to a message stay in the chat. A person can send a message's pictures and PDFs to the agent by ticking the option above the field, under these rules. The code is in `src/shared/agent-files.ts` and `src/core/postgres/agent-replies.ts`. Migration `0010_agent_reply_files.sql` stores the choice on the reply.

- The option is off by default and applies to one message. The page sends it as `shareFiles: true` on `sendMessage`. The composer offers it only in a DM with an agent that answers, once a picture or a PDF is attached. After the message is sent, the option turns off.
- The server accepts the option only in the person's DM with an agent and only with text. That text tells the agent what to do with the files. A message in a channel or a conversation between two people is refused. So is a message with no text, with no picture or PDF, or over the limits. Nothing is written.
- Only pictures (PNG, JPEG, GIF, WebP) and PDFs go, as the server reads them from their bytes. Other files of the message stay in the chat. A message sends at most 3 of them, each at most 5 MiB and 8 MiB in all.
- The worker reads the files again at dispatch, under the same locks and checks as the rest of the request. It reads only the calling message, and only when the person who asked wrote it in that DM. If access changed, or the files no longer pass the rules, nothing is sent and the reply ends as `revoked`. Files of earlier messages, of other people or of other conversations never go.
- The files go inline in the calling turn, as `input_image` and `input_file` parts, with `store: false`. The transport replaces each PDF name with a numbered name. Changing the attachment selection clears consent. Changing consent on a retry creates a new send. File contents and embedded metadata go to the provider when shared.
- The send's receipt counts the option. Sending the same id again with a different choice is refused as a conflict. Sends without the option keep the digest they had before.

## Tools and approvals

An agent can propose one tool, `create_channel`. Nothing runs until the person whose message called the agent approves it. The code is in `src/shared/tool-approvals.ts` and `src/core/postgres/tool-approvals.ts`, and migration `0009_tool_approvals.sql` stores the proposals.

- The request offers the tool only when that person holds `create_channels` at dispatch. It goes as a strict function tool with `tool_choice: "auto"` and `parallel_tool_calls: false`.
- The worker reads only the structured `function_call` items of a completed response. Text never authorizes anything. A response proposes only with exactly one call to an offered tool and only a `name` argument. The channel name must still be valid after normalization.
- With a proposal, the agent posts a fixed note instead of the model's text. The proposal row is written in the same transaction as that note, after the worker checks `create_channels` again. Each reply holds at most one proposal.
- Only the person who asked can decide, through `decideApproval`. "Always" is refused. The decision transaction locks the proposal and checks its expiry (24 hours). It then checks the person, their access to the source conversation and to the calling message, their permission to call the agent there and `create_channels`. It creates the channel through `makeChannel`, the same rule as `createChannel`: closed, with only that person. The channel and the decision commit together. The events for the new channel and the updated reply go out after the commit, only to that person.
- A second decision, or two decisions in a race, finds the proposal decided and changes nothing. A lost permission or access, or leaving and rejoining the channel, ends the proposal as `revoked`. A name taken in a channel the person reads ends it as `failed`. No channel is created in either case.

Current limits:

- `create_channel` is the only tool that runs something. It takes no topic, agents or other people. The other tool, `ask_question`, only asks (see [Questions in a DM](#questions-in-a-dm)).
- No result goes back to the model. The worker never sends a `function_call_output`, and the conversation shows the outcome only on the requester's card.
- A refusal records no reason. Nothing is approved for good, and no one decides for someone else.
- Expiry is checked on read and on decision. No job sweeps stale proposals.
- The SQLite approval cards, inbox and history do not list these proposals. They appear only over the composer of the conversation where they were asked.

## Questions in a DM

In a person's DM, an agent can ask that person one question and wait for the answer. The code is in `src/shared/agent-questions.ts`, `src/core/postgres/agent-questions.ts` and `src/core/postgres/agent-replies.ts`. Migration `0017_agent_questions.sql` stores the questions.

- The request offers `ask_question` only in the DM of the person whose message called the agent, beside `create_channel` when they hold `create_channels`. A channel never gets it. The tool is strict and takes a `question` and a list of `choices`.
- The worker reads only the structured `function_call` of a completed response. A response asks only with exactly one call, a question of 1 to 300 characters and at most 4 distinct choices of 1 to 80 characters. Anything else asks nothing.
- The agent's message holds the question and its choices, after any text the response had. The question row is written in the same transaction as that message, through the same gate as an answer: the reply must still be `running` and the person must still be able to call the agent in their DM. The reply ends as `done`, so a question holds none of the person's three open replies. A question waits 24 hours. One question waits per person and DM. A new question ends the one before as `replaced`.
- `agentReplies` returns the question on the reply that asked it, only to that person. The page shows an open question over the field, with a button for each choice and Decline.
- An answer is a normal `sendMessage` in the DM. A choice sends its own words, and Decline sends a short line in the page's language. The card's send uses the `clientId` `agent-question:<id>:answer` or `agent-question:<id>:decline`. Sending again after a lost answer returns the first message and writes nothing more. A second answer with other words under the same id is refused as a conflict.
- Typed text also answers the open question. The main field and the card return to the question’s thread. Text in another thread and starting a to-do from the board leave the question open. A late question for an older request stays in the transcript as replaced if the person has already sent a newer message.
- The message's own transaction settles the question (`settleQuestion`) after the chat wrote the message and its receipt. The same transaction queues the reply that resumes, so the message, the answer and the reply commit together or not at all. A card's send for a question that no longer waits (answered, declined, replaced, expired, or someone else's) is refused, and nothing is written.
- The resumed reply reads the question and the answer from the DM history, like any reply. Its instructions add one line that says the last message answers or declines the question. A restart changes nothing: the question, the answer and a pending reply are all rows.
- A reply stopped while the service is answering writes no question, since every write checks that the reply is still `running`. Nothing about a question is logged, and its words go only to the person who asked, in a DM they already read.

Current limits:

- Only the person who asked answers, and only in their DM. A channel has no questions.
- Pick one of up to four options, type an answer or decline. There is no multi-question form.
- The card disappears at expiry. The server checks the deadline on read and on the answer.
- An archived agent cannot accept a card. Lost permission, an overlong message or a full queue rolls back the send and leaves the question open. With the service offline, an accepted answer closes the question without starting a reply.

## Stopping a reply

The person whose message called an agent can stop that reply while it waits or runs, through `cancelAgentReply({ id })` with the id from `agentReplies`. The code is in `src/core/postgres/agent-replies.ts` (`AgentReplies.cancel`).

- The server reads the person from its sign-in. The reply must be theirs and in a conversation they still read. Any other id, including another person's reply in a shared channel, is refused as not found. Nothing about it reaches the caller.
- One guarded update ends the reply as `cancelled`, with no reason and no note in the conversation. It applies only while the reply is `pending` or `running`. Cancelling an ended or already cancelled reply changes nothing and succeeds.
- A cancelled reply no longer counts against the person's three open replies.
- A pending reply is never sent. The claim skips a row the cancel holds, and the dispatch transaction reads the status again under a row lock before it starts the request.
- A running reply has its request aborted in this process. Text, a failure note or a tool proposal that comes back later is not written, because every write checks that the reply is still `running`. The provider may already have received, and billed, the request.
- After the commit, only the person's pages hear an `agent_replies` event. Other members of the conversation see nothing, since no message is written.
- A restart does not resend a cancelled reply. Only `pending` replies run again.

The desktop's `stopRun` stops any run its viewer can see and marks the agent's message as stopped. This server has no agent message until the answer, and keeps a reply to its requester. Only the requester can stop it. Managers and administrators cannot stop someone else's reply here.

## Queue and restart

One process runs the queue for an installation. Up to two calls run at once. A person can have three replies waiting or running across all conversations. Requests time out after 45 seconds. On restart the worker resumes pending replies and marks interrupted requests without sending them again. A [restore](postgres-restore.md) marks both pending and running calls as interrupted because the original server may already have sent them.

If dispatch or saving the answer fails in the database, the worker checks access again before posting a short interruption notice. If even the notice fails, the worker updates just the status to release the person's slot. After an outage the next queue run or new request retries that status update. It never resends the request to the provider.

## In the browser

The web server builds the chat with its agents once (`PostgresChatPages`, `src/server/postgres-chat.ts`) and adds six methods through `src/server/postgres-agents.ts`. Each one reads the person from the server's sign-in and checks the rule again in the database.

| Method | What it does | Who |
|---|---|---|
| `openDm({ agentId })` | Returns the person's own conversation with that agent, the same one every time | `talk_to_agents` and `dm_agents` |
| `createAgent({ name, handle?, instructions? })` | Makes an agent | `manage_agents` |
| `updateAgent({ id, name?, handle?, instructions? })` | Changes its name, handle or instructions | `manage_agents` |
| `agentReplies({ conversationId })` | Lists the replies this person asked for in a conversation they read, each with the tool its answer proposed and the question it asked | anyone who reads it |
| `cancelAgentReply({ id })` | Stops one of this person's waiting or running replies, as described in [Stopping a reply](#stopping-a-reply) | the person who asked |
| `decideApproval({ id, decision })` | Approves or refuses a proposal; approving makes its closed channel in the same transaction | the person who asked |

Talking to an agent, and answering its question, needs no method of its own. A message in an agent's private conversation, or one naming agents by `@handle` in a channel, queues their replies in its own transaction. In a conversation between two people an `@handle` stays text.

The opening tells each page whether agents answer on this server and whether its person manages agents (`postgres.agents`). Only pages of people who manage agents get the instructions. After a change of roles, `PostgresChatPages.peopleChanged()` sends each open page the agents again, with or without instructions, and an `agent_access` event. A read from before the change never arrives after a newer one.

Each change to a reply reaches its person's pages as an `agent_replies` event, after the commit: waiting, being written, answered, failed or cancelled. The page shows that over the field. Without an AI service the page says agents don't answer, people keep talking, and nothing is queued.

The server reads `TUCANO_OPENAI_API_KEY` at start and calls `start()` before it listens. Errors from the provider never reach a page or the log.

## Tests

With Node.js 24, Docker and a disposable installation, run the following from the repository root.

```sh
npm ci
POSTGRES_PROOF=1 npx vitest run test/postgres-agent-rules.test.ts test/postgres-agents.test.ts test/postgres-agent-files.test.ts test/postgres-tool-approvals.test.ts test/postgres-web-tool-approvals.test.ts test/postgres-agent-cancel.test.ts test/postgres-agent-questions.test.ts --maxWorkers=1
npx vitest run test/postgres-tool-approvals-ui.test.tsx test/agent-files.test.ts test/postgres-agent-files-ui.test.tsx test/postgres-agent-cancel-ui.test.tsx test/agent-questions.test.ts test/postgres-agent-questions-ui.test.tsx
```

These tests use a simulated service. They need no OpenAI key. They cover permission changes before dispatch and before delivery, concurrent messages, the membership boundary, isolation and restart.

For the web server and the browser, build first and run the PostgreSQL proofs. The browser test needs Chromium from the lockfile's Playwright.

```sh
npm run build
POSTGRES_PROOF=1 npx vitest run test/postgres-web-agents.test.ts test/postgres-web-agents-ui.test.ts --maxWorkers=1
```

The server test answers the provider through a transport the test injects into the server's own client. The browser test loads `test/helpers/fake-openai.mjs` into the server process, which answers the Responses API locally and refuses any other address outside the machine.
