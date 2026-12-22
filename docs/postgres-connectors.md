# Connectors on PostgreSQL

The owner and administrators connect outside services, and decide what each agent may do with each one. The server talks to a service over remote [MCP](https://modelcontextprotocol.io) (streamable HTTP). The [decision](adr/0011-conectores-remotos.md) explains the choices.

The screen is **People and roles**, under **Connectors**. The code is in `src/core/remote-mcp/` (network, sign-in and one conversation with a service), `src/core/postgres/connectors.ts` and `src/server/postgres-connectors.ts`. The catalog is `src/shared/connector-catalog.ts`, the same one the local app uses, without the services that need a program on someone's computer. Migration `0056_connectors.sql` creates the tables.

## Connect a service

Pick it in the catalog, or give its MCP address. There are three ways to sign in:

| Way | What happens |
| --- | --- |
| The service's page (OAuth) | The server registers itself with the service and gives a link to its page. After signing in, the person comes back to `<TUCANO_URL>/connectors/callback` |
| A token | It is pasted once, and sent to that service only |
| None | For a service open to whoever reaches it |

Some services register no app on their own: Google, Slack and Figma. The window shows how to create the company's app there, with the return address to paste.

A service is kept only after it answers with its tools. A wrong token, an address that isn't an MCP server and a service that doesn't answer within 20 seconds each get their own message. Nothing is kept for someone who stops being an administrator, or is [suspended](postgres-suspension.md), before the service answers.

What the agents do there is done as the account that signed in, for everyone here. Use an account that has only what they need.

Whoever signs people in for a service must identify itself by the address it was found at. One that names someone else is refused before anything is sent to it. The company's own app is kept for connecting again, and asked for again when the service starts signing people in elsewhere.

A sign-in at the service's page works once, for the person who started it, within 10 minutes. It must end in a browser signed in to this server. In the desktop app the link opens in the system's browser, so that browser has to be signed in too.

## What a connector shows

| State | Meaning |
| --- | --- |
| Connected | Agents with access can use it |
| Waiting for a check | The installation was restored from a backup. Check it, then give the agents their access again |
| Connect again | The service refuses the sign-in, or this server can't read it since `server.key` changed. One connected with no sign-in has none to do again: remove it and connect the service again |

**Check** asks the service for its tools again. **Connect again** replaces the token or the sign-in and keeps the agents' access. **Remove** erases what signs in to it, its tools and every agent's access. Nothing changes at the service itself, so revoke the token there too.

Limits are in `CONNECTION_LIMITS` ([connections.ts](../src/shared/connections.ts)) and `TOOL_LIMITS` ([session.ts](../src/core/remote-mcp/session.ts)). A tool that is malformed or too large is left out, and the connector says how many were.

## What an agent may do

Access is per agent and connector: none (the default), read, or read and write. Only the owner and administrators set it. `manage_agents` is not enough.

A tool counts as reading when the service declares `readOnlyHint` and nothing against it, or when the catalog knows it only reads. Everything else counts as writing. A name never makes a tool a reading one, but it can take that back: `delete_issue`, `run_query` and `http_request` count as writing whatever the service declares.

Agents don't use connectors in their answers yet. The access set here is what they will have.

## The server's network

A service must have a public `https` address. The server checks every address its name resolves to, connects to the one it checked, and refuses loopback, private ranges, Docker's networks and cloud metadata. A redirect stays on the same origin. An answer can weigh 4 MB.

To let agents use a server inside the company's network, the operator lists its origin in the server's environment and restarts it:

```bash
TUCANO_CONNECTOR_INTERNAL_ORIGINS=https://mcp.example.internal:8443,http://10.0.0.7:3000
```

Each entry is a whole origin, without a path. The server doesn't start with one it can't read. Everyone who administers the installation can then connect that server. Only a connector at one of these origins can lead the server to another of them, such as the company's own sign-in server. A [backup](backup.md) never brings this setting back by itself.

## What is stored

What signs in to a service is encrypted under the installation's `server.key`, for that connector only. No page, log, event, error or history entry gets it. The [team history](postgres-team-history.md) records `connector.connected`, `.reconnected`, `.checked`, `.renamed`, `.removed` and `.access`, with the names of the connector and the agent.

## Verification

```bash
npx vitest run test/remote-mcp.test.ts test/connector-catalog.test.ts
POSTGRES_PROOF=1 npx vitest run test/postgres-connectors.test.ts test/postgres-web-connectors-ui.test.ts
```

The service is a server the tests start (`test/helpers/fake-remote-mcp.ts`), with an OAuth server of its own. No real service is called. The last file needs the build and Chromium.
