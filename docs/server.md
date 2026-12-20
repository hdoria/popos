# Tucano on a server

Tucano can run on a server you own, such as a VPS or a machine at home, for a team that uses it from a browser or the phone app. The server keeps the installation's data in a PostgreSQL database of its own ([ADR 0001](adr/0001-postgresql-por-instalacao.md)) and serves the app's own screens. Nothing goes through a Tucano service: the server, the database and the data are yours.

Status: **under construction**, for the [enterprise pilot](plans/enterprise-pilot.md). The server signs people in, shows invites, lets people join and pairs devices. The app's page opens on the chat: channels, messages, threads, search, unread counts and who reads a closed channel. It also supports team management, invitations, roles, themes and [agent conversations](postgres-agents.md) through the server's own AI service.

What needs the desktop app's core does not run on the server: harnesses, routines, connectors, uploads, documents, the wiki, the vault, WhatsApp, MCP, agents' computers, browsers and pages, and backups. Those addresses answer `503`.

The server keeps nothing in SQLite. Without `TUCANO_DATABASE_URL` it does not start, and it never creates `tucano.db`. It does not read or convert the data directory of an earlier server that ran on SQLite.

## What you need

| | |
|---|---|
| Linux or macOS, x64 or ARM64 | |
| A PostgreSQL database for the installation | Reachable from the server. The proof and the tests use PostgreSQL 18.7 ([postgres-proof.md](postgres-proof.md)) |
| [Node.js](https://nodejs.org) 24+ | From the source only: the Docker image has it |
| Optional: an OpenAI API key | For agent replies (`TUCANO_OPENAI_API_KEY`). Without one, people talk and agents don't answer |

The PostgreSQL roles and their permissions are yours to create. [postgres-proof.md](postgres-proof.md) shows one way, with a role that migrates and a role that can only read and write rows.

## With Docker Compose

The image in this repository runs the server only: it has no harnesses, no Chromium and no WhatsApp. Build it from a clone with Docker Compose. The database is outside the container, and the container must be able to reach it before you start.

Put the settings in a `.env` file next to `docker-compose.yml`, and never commit it:

```bash
TUCANO_DATABASE_URL=postgres://tucano_app:password@db.example.internal:5432/tucano
TUCANO_INSTALLATION_ID=acme-1
# Optional:
# TUCANO_DATABASE_MIGRATION_URL=postgres://tucano_admin:password@db.example.internal:5432/tucano
# TUCANO_URL=https://tucano.example.com
# TUCANO_TRUST_PROXY=1
# TUCANO_LOCALE=en
# TUCANO_INSTALLATION_NAME=Acme
# TUCANO_OPENAI_API_KEY=...
# TUCANO_OPENAI_MODEL=gpt-5.4-mini
```

Then build, start, and activate the owner once:

```bash
docker compose up -d --build
docker compose exec tucano node out/main/server.js owner "Ana Lima"
docker compose exec tucano node out/main/server.js pair     # a one-time link that signs a browser in as the owner
```

The server listens on `127.0.0.1:7337` on the host. Reach it through one of the ways under **Reaching it**. The Compose file keeps two volumes: `state`, the data directory (`server.key`, pairing codes, `owner.key` until you delete it), and `revocations`, the installation's revocation registry. Back up both, apart from each other and from the database (below).

## From the source

As the user that will run Tucano (not root):

```bash
git clone https://github.com/eduwxyz/tucano.git
cd tucano
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci   # the server doesn't need Electron itself
npm run build
export TUCANO_DATABASE_URL=postgres://tucano_app:password@127.0.0.1:5432/tucano
export TUCANO_INSTALLATION_ID=acme-1
npm run server -- owner "Ana Lima"     # once: the first owner of an empty installation
npm run server                          # the server
npm run server -- pair                  # in another terminal: a one-time link that signs a browser in as the owner
```

## Starting

At each start, the server checks its settings before it writes anything or listens. A missing or invalid setting stops it with code 1 and a message that names the setting, and it creates no data directory, key or registry. This covers a missing `TUCANO_DATABASE_URL`, a URL that is not PostgreSQL, a missing or invalid `TUCANO_INSTALLATION_ID`, `TUCANO_TOKEN` set, an invalid `TUCANO_PORT`, a `TUCANO_REVOCATIONS` inside or around the data directory, a brand with a problem, and `link`. The messages never repeat a password.

Then, before it listens, the server does the following:

1. It refuses a confirmed SQLite restore waiting in `restore/` in the data directory, and leaves it where it is: move that folder out of the data directory to start.
2. It connects with `TUCANO_DATABASE_MIGRATION_URL`, or with `TUCANO_DATABASE_URL` when that is not set.
3. It applies the migrations in `db/migrations/` that the database does not have yet.
4. It records the installation's id and the fingerprint of its `server.key` in a new database, or checks them in one that has them.
5. It claims the installation's revocation registry (below), with the same connection.
6. It opens the database with `TUCANO_DATABASE_URL`.

The server does not start, and exits with code 1, when PostgreSQL cannot be reached, when the database has migrations this version does not have, when the database belongs to another installation or to another server key, or when the revocation registry is missing, damaged or another installation's. Backups of PostgreSQL are not available yet.

Keep `server.key` with the data directory: the database accepts only the key it was set up with.

## The revocation registry

Each change that takes someone out of a closed channel is written to the installation's revocation registry before it commits, so a restored copy of the database can take that access away again ([postgres-restore.md](postgres-restore.md)). The registry is the file `<installation id>.revocations.jsonl` in `TUCANO_REVOCATIONS`, by default the data directory's path followed by `-revocations` (`~/.tucano-server-revocations`). It must be apart from the data directory: the server refuses a directory inside it, around it, or a link.

The first start (or `owner`) on a database that names no registry starts one there and records its id in `meta.revocation_registry`, with the migration connection: the application role only reads `meta`. From then on the server starts only with that registry, whole and named after this installation, its name and its key. It never starts another one in its place. So keep the directory, back it up apart from the database, and keep `TUCANO_INSTALLATION_NAME` as it was when the registry started. An installation prepared elsewhere (the [proof](postgres-proof.md), say) is started with `TUCANO_REVOCATIONS` pointing at the directory that already holds its registry.

## Who signs in

Everyone signs in with a key of their own, kept in the browser's `tucano` cookie. The owner is a person of the installation with the owner's role. There is no server token: the server makes no `server-token`, refuses to start with `TUCANO_TOKEN`, `link` refuses to run, and a `?token=` link signs no one in (it counts as a wrong guess). A key opens the server only while its person is active. The server asks the database about the key on every request, so a removed person's key stops at once (their browser gets the page that says they no longer have access), and a changed role counts from the next request.

Twenty wrong keys or codes from one address in ten minutes lock that address out for ten minutes. A valid key still opens from a locked address. Once a browser has the cookie, the server answers only its own page: a page of another site (a sibling subdomain included) can't call it, and no site can show it inside a frame.

## Activating the owner

An installation starts with no one in it. Activate its owner once, on the server, as the user that runs Tucano:

```bash
node out/main/server.js owner "Ana Lima"
node out/main/server.js pair                  # a one-time link that signs a browser in as the owner
```

`owner` starts the database as the server does, with the same checks. Then, in one transaction, it creates the owner and one key, and writes the key to `owner.key` in the data directory. On POSIX the file is created with mode `0600`. On Windows, restrict the data directory to the account that runs the server before running `owner`. [Node's file mode bits](https://nodejs.org/docs/latest-v24.x/api/fs.html#file-modes) cannot set per-user permissions on Windows. The transaction commits only once the file is on disk. The key is never printed. `owner` refuses to run, and writes nothing, when the database has anyone in it already: an owner, someone removed, or people restored from a copy. So it never replaces an owner and never brings back a key a restore took away. It also refuses when `owner.key` already exists. The server never writes that file, so restarting it makes no new key.

Open the link that `pair` prints in the owner's browser. Keep `owner.key` in a password manager and delete the file: it opens the installation as its owner. Run `pair` again for each new browser or phone of the owner. Each one gets a key of its own.

`owner` also makes a channel everyone reads (`geral`, or `general` in English) with the owner, so a new installation opens on it. When upgrading from the sign-in release, the server creates this channel at startup only if there is an active owner and no conversations. Existing conversations and their access rules stay as they are.

## On a phone

The Tucano app for iPhone signs in with a one-time code. On the server, run:

```bash
node out/main/server.js pair          # tucano://connect?url=…&code=…   and   https://…/?code=…
node out/main/server.js pair 1440     # good for a day instead of 10 minutes (up to a week: 10080)
```

Open the first line on the phone (or show it as a QR code and point the Camera at it). The app trades the code for a key of its own, and the code stops working. The second line does the same for a browser. The same link opens it in the desktop app, in **Settings › Servers › Connect to a server**. A code made by `pair` is the owner's. Once signed in, **Settings › People › Connect a phone** makes a code for whoever is signed in: each person connects their own phone, as themselves. The app needs the server on HTTPS (a reverse proxy, below), or on `127.0.0.1` while testing.

Someone you invite can also open the invite link in the app: one page shows the team, who invited them and their name already filled in, and they're in.

## Reaching it

By default the server only listens on the server itself (`127.0.0.1`). Pick one of these ways to reach it:

- **SSH tunnel**, the simplest: run `ssh -L 7337:127.0.0.1:7337 you@your-server`, then open the link `pair` printed on your computer.
- **Tailscale** (or another private network): set `TUCANO_HOST` to the server's Tailscale address, and `TUCANO_URL` to the address people open.
- **A reverse proxy with HTTPS** (Caddy, nginx) on a domain of yours: keep Tucano on `127.0.0.1` and point the proxy at it. Set `TUCANO_URL` to the address people open, so `pair` prints it, and `TUCANO_TRUST_PROXY=1`, so wrong keys are counted per visitor rather than all as the proxy. Turn off response buffering for `/events`, which is a live event stream, and keep the proxy's access log off or without query strings, since pairing and invite links carry their codes. For example, with Caddy:

  ```
  tucano.example.com {
    reverse_proxy 127.0.0.1:7337 {
      flush_interval -1
    }
  }
  ```

Never expose port 7337 on a public address without HTTPS. Without a key, `GET /` answers `401`, which a health check can count as healthy.

## Keeping it running

From the source, run Tucano as a systemd service, under your own user. Keep the settings in an environment file only that user reads (`chmod 600`), and save this as `/etc/systemd/system/tucano.service`, with your user and paths:

```ini
[Unit]
Description=Tucano
After=network-online.target

[Service]
User=you
WorkingDirectory=/home/you/tucano
EnvironmentFile=/home/you/tucano.env
ExecStart=/usr/bin/npm run server
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

Then run `sudo systemctl enable --now tucano`. The logs are in `journalctl -u tucano`. Run `owner` and `pair` as the same user, in the same folder, with the same settings.

To update Tucano, run `git pull && npm ci && npm run build && sudo systemctl restart tucano`. The next start applies the new migrations.

## What answers

| Before sign-in | |
|---|---|
| `GET /brand.json`, `/brand.css`, `/manifest.webmanifest` and `/brand/*` | The installation's public brand, theme, manifest, icon and legal documents. The invitation and pairing pages use the same brand. |
| `GET /?invite=<code>` and `POST /join` | The invite's page and form. Two joins with the same invite let one person in. An invite that is spent, past its week, taken back or of another installation shows the dead invite and lets no one in. |
| `GET /?code=<code>` and `POST /pair` | Pairing a device with a one-time code. A code made by `server.js pair` is the owner's. |
| `GET /` without a key | `401`. |
| Everything else | `503`: it needs the desktop app's core (`/mcp`, a connector's authorization, a routine's or WhatsApp's address). |

| Signed in | |
|---|---|
| `GET /session` | `{ "person": { "id", "name", "role" } }`, who the key signs in as. Same origin only. |
| `POST /pair/new` | A pairing code for one more device of the person signed in. Same origin only. |
| `GET /`, `/tucano-web.js` and the app's files | The app's page. It opens on the general channel. |
| `GET /events`, `POST /rpc`, `POST /viewing` | The chat (below). Same origin only. |
| Everything else | `503`: uploads, files, documents, the server's folders and agents' pages need the desktop app's core. |

When the database fails while answering, the request gets `503`, never a refusal of the key or the invite, and the server keeps running.

## The chat

`src/server/postgres-chat.ts` answers the page's line on the pool the server opened at start, with `PostgresChat`, `ChatSessions` and `answerRpc` (`src/core/postgres/`).

- `/events` opens the page's line: `hello` with its id, then each answer and each event for its person. The server reads the opening when the page requests its first `snapshot`. Changes committed during that read follow the answer in order. Agent details from before the request are discarded because the person's role may have changed since connecting. If the person is taken out of a channel before the opening goes out, it is read again without that channel. Closing the line disconnects the page and what it had open.
- `/rpc?c=<line>` takes one call `{ id, method, params }` of that line's person (`410` for another's line, `413` past 8 MiB) and answers it on the line. It serves the chat, channels, team management and agent methods listed in `postgres.methods`. An unsupported method gets the error `<method> is not available on PostgreSQL yet`. When the database fails, the page gets a plain "try again", and the log gets the error's kind and code only.
- `/viewing?c=<line>` tells `ChatSessions` which conversation the page has open. With two pages of the same person, the last one told wins.

The opening includes the person's visible conversations, messages, team, agents and settings. A person can use a private agent conversation or mention an agent in a channel. A mention in a conversation between two people stays private to those two people. Only people with `manage_agents` can read or edit instructions. The server checks permissions on each operation.

With a key configured, the server sends the agent's instructions, the request and recent context from the same conversation to OpenAI. See [agent access and replies](postgres-agents.md) for the limits. Without a key, people can still talk to each other.

## Settings

| Variable | Default | |
|---|---|---|
| `TUCANO_DATABASE_URL` | none: required | `postgres://user:password@host:5432/database`, the installation's database, used by the running server |
| `TUCANO_INSTALLATION_ID` | none: required | 1 to 64 letters, digits or hyphens, the same at every start |
| `TUCANO_DATABASE_MIGRATION_URL` | `TUCANO_DATABASE_URL` | A role that may change the schema, to apply migrations and record the installation |
| `TUCANO_INSTALLATION_NAME` | brand in the sidebar, id in the registry | An explicit name overrides the sidebar label. Keep this setting unchanged after the first start, even if you left it unset. With no explicit name, the sidebar follows the [brand](branding.md) across restarts. |
| `TUCANO_REVOCATIONS` | the data directory's path followed by `-revocations` | Where the installation's revocation registry lives, apart from the data directory (**The revocation registry**, above) |
| `TUCANO_DATA` | `~/.tucano-server` | The data directory: `server.key`, pairing codes, and `owner.key` until you delete it |
| `TUCANO_HOST` | `127.0.0.1` | The address to listen on |
| `TUCANO_PORT` | `7337` | |
| `TUCANO_URL` | where it listens | The address people open, behind a proxy (`https://tucano.example.com`): what `pair` prints |
| `TUCANO_TRUST_PROXY` | off | `1` behind a reverse proxy: each visitor's address comes from `X-Forwarded-For` |
| `TUCANO_LOCALE` | `pt` | The installation's language for what the server names itself, such as the first channel (`en`, `pt`) |
| `TUCANO_OPENAI_API_KEY` | none | Server-only OpenAI key for agent replies. Keep it out of the browser and the brand directory |
| `TUCANO_OPENAI_MODEL` | `gpt-5.4-mini` | Model for these replies |
| `BRAND_DIR` | none (the product's) | An absolute path to a company's brand: name, colors, icon, support and legal documents. Public: see **A company's brand**, below |
| `TUCANO_TOKEN` | | Not supported: the server refuses to start with it |

## A company's brand

`BRAND_DIR` points at a folder with `brand.json`, `art/` and `legal/` ([branding.md](branding.md) has the fields and a full example). The server reads it once at start and refuses to start if anything in it is wrong.

**Everything in `BRAND_DIR` is public.** The name, colors, icon, support contact and legal documents are served to anyone who reaches the server, before sign-in (`/brand.json`, `/brand/icon.png`, `/brand/legal/…`, `/manifest.webmanifest`), so that an invite and a pairing page can show them. Put nothing private there: no keys, no internal contacts, no draft contracts.

With Docker, keep the folder outside the volumes and mount it read-only, so the server can't change it:

```yaml
services:
  tucano:
    volumes:
      - ./brand:/etc/tucano-brand:ro
    environment:
      BRAND_DIR: /etc/tucano-brand
```

The files need to be readable by the container's user. Change them on the host and restart the container (`docker compose restart tucano`) to show the new brand. Sessions and paired devices stay.

## Traces with OpenTelemetry

Traces come from the desktop app's core, which this server does not run: the server sends none. This section describes the desktop app.

Tucano can send a trace of its agents' work to any backend that takes OTLP over HTTP. It's off until you set an endpoint, and nothing goes to the people who make Tucano.

**From the app:** an admin sets it in **Settings › Connections › Traces**:
- **The address:** the base address the backend gives. Examples fill it in for Langfuse, Grafana Cloud and a local Collector. Tucano adds `/v1/traces` and sends JSON.
- **Headers:** one per line, as `Authorization: Basic …`. They are stored encrypted and never shown again.
- **Test connection:** sends one test trace and says whether the backend took it.

A remote address needs `https://`. Plain `http://` works only for `localhost`. Changes apply at once, and each workspace has its own setting. Every change goes to **Settings › Workspace › Activity** with who made it and the address's origin, never the headers.

**From the environment:**

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=https://collector.example.com
OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer%20your-key
```

When the environment names an endpoint, it wins: the screen shows it as configured by the server's environment, and can't change it. Only the environment Tucano's process starts with counts. Your login shell's profile never configures traces, because an agent that can edit `~/.zshrc` could otherwise send your conversations to a server of its own. So a desktop app opened from the Finder has no traces. Started from a terminal, it also needs `TUCANO_OTEL=1`, since your terminal may hold `OTEL_*` variables for another tool.

| Variable | Default | |
|---|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | none | The backend's address. Traces go to `/v1/traces` under it |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | none | The full traces address, used exactly as written. Wins over the one above |
| `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_EXPORTER_OTLP_TRACES_HEADERS` | none | `key=value,key2=value2`, percent-encoded. The second wins, key by key |
| `OTEL_EXPORTER_OTLP_PROTOCOL`, `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL` | `http/protobuf` | Or `http/json`. gRPC isn't supported |
| `OTEL_EXPORTER_OTLP_TIMEOUT`, `OTEL_EXPORTER_OTLP_TRACES_TIMEOUT` | the exporter's | In milliseconds |
| `OTEL_SERVICE_NAME` | `tucano` | |
| `OTEL_RESOURCE_ATTRIBUTES` | none | Extra attributes on every span, such as `deployment.environment.name=prod` |
| `OTEL_SDK_DISABLED`, `OTEL_TRACES_EXPORTER` | | `true` and `none`, respectively, turn traces off even with an endpoint |
| `TUCANO_OTEL` | off | On the desktop app, `1` is required for the variables above to count |

- **A trace** is one execution of one agent's reply. Its tool calls are child spans, and so is one `chat <model>` span for the reply's model calls, with its tokens, cost (`gen_ai.usage.cost`) and the model id the harness reports (`gen_ai.response.model`). Backends such as Langfuse count usage on that span. A harness runs as a whole, so its separate model calls aren't separate spans.
- **`session.id`** is the task: every reply it set off, across agents. `gen_ai.conversation.id` is the conversation. A reply another agent asked for has a span link to the reply that asked, except a hand-off that had to wait for that agent to finish another reply.
- **Other model calls** (router, titles, memory, wiki, classifiers) are short traces of their own, marked with `tucano.operation`.
- **Spans carry no content** unless an admin turns on **Send the conversation text** in Settings › Connections › Traces. By default they hold agent names, harness, model, duration, status, tokens, cost and tool names. They hold no prompt, reply, tool arguments, tool results, error text, attachments or names of people. Name your agents with that in mind. `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` isn't supported: setting it only logs a warning.
- **With the conversation text on,** each reply span carries the message it answers and its final reply, as `gen_ai.input.messages` and `gen_ai.output.messages`. Nothing else is sent: tool calls, attachments, memory, wiki, work handed over from another conversation and Tucano's own model calls stay metadata only. When the server's environment configures traces, no text is sent at all.
  - **Masking:** every Vault key's value becomes `[cofre:NAME]` first, and known token shapes are masked too. A key kept as a 1Password reference is masked only once a use has read it. A secret typed loose in a message that isn't in the Vault and doesn't look like a token still goes out, just as it already goes to the model's provider.
  - **Whose conversations:** text goes only from conversations the admin who turned it on can read. Someone else's DM keeps sending metadata only. If that admin stops being an admin, the text stops.
  - **A new address or new headers turn it off,** until an admin turns it on again for them.
- **Where traces go is in the log.** At startup Tucano writes the endpoint's address.
- **A collector that's down never affects a reply.** Spans wait in a bounded queue and are dropped when it's full.
- **Don't give Tucano a backend key that agents could use.** Tucano removes the `OTEL_*` variables from what agents and harnesses inherit, so a harness's own OpenTelemetry settings don't reach it through Tucano either. But the operating system keeps a process's original environment, and a program running as the same user can read it (`ps eww`, `/proc`). So an agent running directly on the machine, outside its isolated computer, or a connector run by the same user, could read the key. The safe setup is a **local OpenTelemetry Collector** on `127.0.0.1`: point Tucano at it with no headers, and let the collector hold the key.
