# Connectors on PostgreSQL

The owner and administrators connect outside services, and decide what each agent may do with each one. The server talks to a service over remote [MCP](https://modelcontextprotocol.io) (streamable HTTP). The [decision](adr/0011-conectores-remotos.md) explains the choices.

The screen is **People and roles**, under **Connectors**. The code is in `src/core/remote-mcp/` (network, sign-in and one conversation with a service), `src/core/postgres/connectors.ts` and `src/server/postgres-connectors.ts`. The catalog is `src/shared/connector-catalog.ts`, the same one the local app uses, without the services that need a program on someone's computer. Migration `0056_connectors.sql` creates the tables.

## Connect a service

Pick it in the catalog, or give its MCP address. There are three ways to sign in:

| Way | What happens |
| --- | --- |
| The service's page (OAuth) | The server registers itself with the service, and **Connect** opens the service's page in the browser. A browser that blocks the new tab leaves a link to it in the window. After signing in, the person comes back to `<TUCANO_URL>/connectors/callback` |
| A token | It is pasted once, and sent to that service only |
| None | For a service open to whoever reaches it |

Some services register no app on their own: Google, Slack and Figma. The window shows how to create the company's app there, with the return address to paste.

A service is kept only after it answers with its tools. A wrong token, an address that isn't an MCP server and a service that doesn't answer within 20 seconds each get their own message. Nothing is kept for someone who stops being an administrator, or is [suspended](postgres-suspension.md), before the service answers.

What the agents do there is done as the account that signed in, for everyone here. Use an account that has only what they need.

Whoever signs people in for a service must identify itself by the address it was found at. One that names someone else is refused before anything is sent to it. The company's own app is kept for connecting again, and asked for again when the service starts signing people in elsewhere.

A sign-in at the service's page works once, for the person who started it, within 10 minutes. If the same link arrives again in the 10 minutes after it ends well, that person hears that the service is connected, and nothing is done twice. It ends where that person is signed in to this server. The desktop app opens the link in the system's browser, which may not be: the page it comes back to then has **Open in the app**, and [the app finishes the sign-in](desktop-client.md#connecting-a-service). The phone apps work the same way, with the phone's browser. For such a link a phone app opens another server than the one on the screen only when a sign-in was started on that phone, for that server, in the last 10 minutes. A server in a folder of an address has no such button, because the app reaches none. Nor has the page in a browser signed in as someone else: sign out there first, or start in that browser. When the service refuses, the page says so and that sign-in ends: go back to the app and start again. The phone apps hear of it at once, for up to 10 minutes after, and offer to start again. Only the person who started that sign-in is told.

## What a connector shows

| State | Meaning |
| --- | --- |
| Connected | Agents with access can use it |
| Blocked | It is connected, and the [allowed destinations](postgres-destinations.md) leave out its domain. No agent uses it until the list includes it |
| Renewal blocked | They leave out only the domain that renews its sign-in. Agents use it until the sign-in has to be renewed |
| Waiting for a check | The installation was restored from a backup. Check it, then give the agents their access again |
| Connect again | The service refuses the sign-in, or this server can't read it since `server.key` changed. One connected with no sign-in has none to do again: remove it and connect the service again |

**Check** asks the service for its tools again. **Connect again** replaces the token or the sign-in, keeps the agents' access and ends the requests waiting for approval. **Remove** erases what signs in to it, its tools and every agent's access. Nothing changes at the service itself, so revoke the token there too.

Limits are in `CONNECTION_LIMITS` ([connections.ts](../src/shared/connections.ts)) and `TOOL_LIMITS` ([session.ts](../src/core/remote-mcp/session.ts)). A tool that is malformed or too large is left out, and the connector says how many were.

## What an agent may do

Access is per agent and connector: none (the default), read, or read and write. Only the owner and administrators set it. `manage_agents` is not enough.

A tool counts as reading when the service declares `readOnlyHint` and nothing against it, or when the catalog knows it only reads. Everything else counts as writing. A name never makes a tool a reading one, but it can take that back: `delete_issue`, `run_query` and `http_request` count as writing whatever the service declares. So does a name that every JavaScript object has, such as `constructor`.

## In an answer

An agent with access gets three tools, the same for every service and every [AI provider](postgres-agents.md#ai-providers):

| Tool | What it does |
| --- | --- |
| `service_tools` | Lists the service's tools, or finds them by words |
| `service_read` | Calls a tool that only reads, while the agent answers |
| `service_propose` | Leaves a request to call a tool that changes something. Nothing runs yet |

The code is in `src/shared/agent-service-tools.ts` and `src/core/postgres/connector-use.ts`. Limits are in `SERVICE_LIMITS`: 2,000 characters of arguments in a reading, 8,000 in a request, and 8,000 characters of each result for the model. Each reading has 20 seconds, within [the limits of the whole answer](postgres-agents.md#limits-of-an-answer-that-looks-things-up), and an answer can have [up to 3 at a time](postgres-agents.md#several-lookups-at-once). A request to change something always goes alone. One the service can't take proposes nothing, and what the person reads then is in [When nothing is proposed](postgres-agents.md#when-nothing-is-proposed).

A whole number too large to arrive as written is refused, and the model is told to send it as text. A tool whose arguments don't fit the limit is listed without them, and says so.

An answer has one source. Once it read a service it reads nothing else: no other service, no wiki, documents, notes or earlier threads. Nor does it run code. Once it read something of the team's, or [ran code on its computer](agent-computers.md#in-an-answer), it reads no service. This keeps a hostile text in one place from sending private data to another. A round that carries the person's notes or the conversation's summary doesn't offer `service_read`. Looking a tool up reads only this server's database, and takes both out of the rounds that follow. What the model wrote or reasoned before that stays with it. The paths of the folders [a document may go in](postgres-agents.md#a-document) don't go in any round of an answer that has a service, and one that was told them reads none. The arguments of a reading can still carry words from the conversation, or from files sent with the message, to that one service.

In a channel, services are available only while everyone who reads it sees the agent. A [routine](postgres-routines.md#connected-services) reads them by itself and never asks for a change, even when its agent may write there. New attempts at an answer don't use them.

### Approve a change

The card shows the service, the tool and the exact arguments. A character that would hide shows as its code, except one picture selector right after an emoji. Only the person who asked sees it and decides, within 24 hours. "Always allow" is refused. In a channel, the agent's note says neither the service nor the tool.

What is written in a file, a document, a web page or a connected service can shape what the agent asks for, as with [code that ran on a file](agent-computers.md#in-an-answer). So the card says that one may have been read before. It says so when this answer was [sent a picture or a PDF](postgres-agents.md#files-sent-to-an-agent), listed, searched or read [Documents](postgres-agents.md#reading-the-wiki-and-documents), or read a service, the same one included. It also says so when another of the same conversation was sent one or asked for any of these, or asked to [open a page](postgres-agents.md#reading-a-web-page) or searched the web. This holds however long ago it was, and even if the message was deleted since. An answer that opened a page asks for no change itself. After code and any of these, the card has one sentence for both. Once decided, the card still says it, as what happened and with nothing left to check. It never gives the name of the file, the document or the service, or the address. It says nothing of a file the agent wasn't sent, or that only went to its computer and no script read. Once that message is deleted, the server can't tell which kinds of file it had, and the card gives the notice. Nor does it say anything of the team's wiki or recipes ([why](adr/0011-conectores-remotos.md#o-que-conta-como-leitura-no-aviso)), of looking up which tools a service has, or of what came from another conversation. A request made before the server kept this has no notice.

They can [edit the texts in the arguments](postgres-agents.md#change-the-words-before-approving) first. The service, the tool, its account and the other values stay. An address or a channel is a text too, so the card shows the edited arguments before they can be approved. An agent's instructions, such as whom it may write to, do not bind what its person writes there. Only the agent's access to the connector limits it.

Approving sends the call once, as shown. The server first asks the service for its tools again and checks the person, the conversation, the agent and its access. The last check happens once the connection is open, right before the call is handed to it. After access is taken away, no call is handed over; one from just before may still be on its way.

| Outcome | Meaning |
| --- | --- |
| `done` | The service confirmed |
| `failed` | The service said it did not take it, the tool answered with an error, or it was never sent |
| `revoked` | Someone lost access before it was sent. Taking the agent's access away and giving it back also ends what it asked before |
| `changed` | The tool is gone, or its description, arguments or class changed. It was not sent |
| `reconnected` | Someone signed in to the service again after it was asked, maybe with another account. It was not sent, and what was waiting ends at once. Renewing a token by itself ends nothing |
| `blocked` | Its service isn't one of the [allowed destinations](postgres-destinations.md). It was not sent |
| `unknown` | It was sent, and nothing says whether it happened: a timeout, a lost connection, an error inside the service, or a server that stopped. Look at the service before asking again |

An approved call has 45 seconds and is never sent a second time. The card never shows the service's own words.

## The server's network

A service must have a public `https` address. The server checks every address its name resolves to, connects to the one it checked, and refuses loopback, private ranges, Docker's networks and cloud metadata. A redirect stays on the same origin. An answer can weigh 4 MB.

To let agents use a server inside the company's network, the operator lists its origin in the server's environment and restarts it:

```bash
TUCANO_CONNECTOR_INTERNAL_ORIGINS=https://mcp.example.internal:8443,http://10.0.0.7:3000
```

The [allowed destinations](postgres-destinations.md) are another check, on the names agents may ask for. A server listed here still has to be among them when that list is on.

Each entry is a whole origin, without a path. The server doesn't start with one it can't read. Everyone who administers the installation can then connect that server. Only a connector at one of these origins can lead the server to another of them, such as the company's own sign-in server. A [backup](backup.md) never brings this setting back by itself.

## What is stored

What signs in to a service is encrypted under the installation's `server.key`, for that connector only. No page, log, event, error or history entry gets it. The [team history](postgres-team-history.md) records `connector.connected`, `.reconnected`, `.checked`, `.renamed`, `.removed` and `.access`, with the names of the connector and the agent. It also records each reading that was sent (`connector.used`) and each decision on a request (`connector.action`), with who asked, the agent, the connector, the tool and the outcome, and what the card said may have come before it: code, or a file, a document, a web page or a service, never which one. A reading in a routine's run says so, under the person it ran for. The owner and administrators see these for private conversations too, without anything that was said.

The arguments of a request stay with it in `tool_approvals`, and only the person who asked reads them. The results of a reading are in memory for that answer only. What the agent wrote from them stays in the conversation. Migration `0057_connector_use.sql` adds the new kinds of request, outcome and receipt.

## Verification

```bash
npx vitest run test/remote-mcp.test.ts test/connector-catalog.test.ts test/agent-service-tools.test.ts
POSTGRES_PROOF=1 npx vitest run test/postgres-connectors.test.ts test/postgres-connector-use.test.ts
POSTGRES_PROOF=1 npx vitest run test/postgres-web-connectors-ui.test.ts test/postgres-web-connector-use-ui.test.ts
```

The service is a server the tests start (`test/helpers/fake-remote-mcp.ts`), with an OAuth server of its own. No real service or AI provider is called. The last two files need the build and Chromium. With `CONNECTORS_UI_SHOTS=<folder>` they save pictures of the screens.
