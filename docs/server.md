# Tucano on a server

The browser and [desktop client](desktop-client.md) connect to the same server. Each installation has its own PostgreSQL database ([ADR 0001](adr/0001-postgresql-por-instalacao.md)). Use a new database and fresh volumes for this [pilot](plans/enterprise-pilot.md). Test with fictional data.

The server supports sign-in, invitations, roles, themes and chat. People can edit their profiles, create channels, change names and topics, choose readers, search messages and talk with [agents](postgres-agents.md). A team channel keeps each agent reply in the thread of the call. A person working alone or talking privately with an agent can [choose where replies appear](postgres-channels.md#where-agents-answer). With OpenAI configured, an agent can propose a closed channel. The person who asked must approve it. The server checks their permissions again and creates the channel with that person as its only member.

Someone in a closed channel can [leave it or hand it on](postgres-channels.md#leaving-a-closed-channel). Knowledge includes [personal and team folders with version history](postgres-documents.md), [personal notes](postgres-private-context.md) and a [wiki that everyone in the installation can read and edit](postgres-wiki.md). An agent can [ask a question in a DM](postgres-agents.md#questions-in-a-dm).

The owner and administrators [connect outside services](postgres-connectors.md) over remote MCP and set each agent's access.

Local agent tools, routines, connectors that run as a program, workspace uploads, wiki curation and the vault are outside this build. So are WhatsApp, the local app's own MCP server and the original desktop backup flow. Unsupported HTTP routes return `503`.

The server keeps nothing in SQLite. Without `TUCANO_DATABASE_URL` it does not start, and it never creates `tucano.db`. Keep the earlier server's directory separate. There is no automatic import.

## What you need

| | |
|---|---|
| Linux or macOS, x64 or ARM64 | |
| A PostgreSQL database for the installation | PostgreSQL 17 or newer, with `UTF8` encoding, reachable from the server. Document search uses the `pg_c_utf8` [collation](https://www.postgresql.org/docs/17/collation.html), which older versions and other encodings don't have. The server refuses to start on them, before it changes anything. The proof and the tests use PostgreSQL 18.7 ([postgres-proof.md](postgres-proof.md)) |
| [Node.js](https://nodejs.org) 24+ | From the source only: the Docker image has it |
| Optional: an AI provider's API key | For agent replies. The owner or an administrator [connects it in the app](postgres-agents.md#ai-providers), or the server has an OpenAI one in `TUCANO_OPENAI_API_KEY`. Without any, people talk and agents don't answer |
| Optional: a Claude, ChatGPT or Grok subscription | In place of a key. The owner or an administrator [signs in to it in the app](postgres-agents.md#subscriptions). The host has to be Linux with kernel 6.2 or newer ([Subscriptions](#subscriptions), below) |

The PostgreSQL roles and their permissions are yours to create. [postgres-proof.md](postgres-proof.md) shows one way, with a role that migrates and a role that can only read and write rows.

## One command per company

On a Docker host, `npm run new-client` makes a company's whole installation: PostgreSQL with both roles, the server, its brand and HTTPS. See [new-client.md](new-client.md). The sections below set up the same pieces by hand.

## With Docker Compose

Use Compose for this pilot. For Kubernetes, see the [Helm chart](../charts/tucano/README.md). Use an image built from this fork and separate persistent volumes for state and revocations.

The image in this repository runs only the server. Build it from a clone with Docker Compose. The database is outside the container, and the container must be able to reach it before you start.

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
# TUCANO_CONNECTOR_INTERNAL_ORIGINS=https://mcp.example.internal
# TUCANO_AI_PROCESSES=2
# TUCANO_AI_PROCESS_MEMORY=384
```

Then build, start, and activate the owner once:

```bash
docker compose up -d --build
docker compose exec tucano node out/main/server.js owner "Example Owner"
docker compose exec tucano node out/main/server.js pair     # a one-time link that signs a browser in as the owner
```

The server listens on `127.0.0.1:7337` on the host. Reach it through one of the ways under **Reaching it**. The Compose file keeps two volumes: `state`, the data directory (`server.key`, pairing codes, `owner.key` until you delete it), and `revocations`, the installation's revocation registry. Back up both, apart from each other and from the database (below).

## From the source

As the user that will run Tucano (not root):

```bash
git clone https://github.com/hdoria/popos.git
cd popos
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci   # the server doesn't need Electron itself
npm run build
export TUCANO_DATABASE_URL=postgres://tucano_app:password@127.0.0.1:5432/tucano
export TUCANO_INSTALLATION_ID=acme-1
npm run server -- owner "Example Owner"     # once: the first owner of an empty installation
npm run server                          # the server
npm run server -- pair                  # in another terminal: a one-time link that signs a browser in as the owner
```

## Starting

At each start, the server checks its settings before it writes anything or listens. A missing or invalid setting stops it with code 1 and a message that names the setting, and it creates no data directory, key or registry. This covers a missing `TUCANO_DATABASE_URL`, a URL that is not PostgreSQL, a missing or invalid `TUCANO_INSTALLATION_ID`, `TUCANO_TOKEN` set, an invalid `TUCANO_PORT`, a `TUCANO_REVOCATIONS` inside or around the data directory, a brand with a problem, and `link`. The messages never repeat a password.

Then, before it listens, the server does the following:

1. It takes the installation's lock on the database with `TUCANO_DATABASE_URL`, on a connection of its own ([below](#one-server-per-installation)).
2. It refuses a confirmed SQLite restore waiting in `restore/` in the data directory, and leaves it where it is: move that folder out of the data directory to start.
3. It connects with `TUCANO_DATABASE_MIGRATION_URL`, or with `TUCANO_DATABASE_URL` when that is not set.
4. It applies the migrations in `db/migrations/` that the database does not have yet.
5. It records the installation's id and the fingerprint of its `server.key` in a new database, or checks them in one that has them.
6. It opens the database with `TUCANO_DATABASE_URL`.
7. It claims the installation's revocation registry with a separate connection using the migration credentials.

The server does not start, and exits with code 1, when another server holds the installation's lock, when PostgreSQL cannot be reached, when the database has migrations this version does not have, when the database belongs to another installation or to another server key, or when the revocation registry is missing, damaged or another installation's. An installation made by [`new-client`](new-client.md) has [encrypted backups](backup.md). For any other, back up PostgreSQL yourself.

Keep `server.key` with the data directory: the database accepts only the key it was set up with. The AI providers' keys and the connectors' sign-ins in the database are encrypted under it, so nobody can read them without this file.

## One server per installation

Run one server per installation's database. Two servers on one database would both take back what a stopped server left, run the same agents twice and migrate under each other. The server makes sure of it with a PostgreSQL advisory lock (`src/server/instance-lock.ts`):

- Before it migrates, recovers or starts anything, the server opens one more connection with `TUCANO_DATABASE_URL` (the application credentials), named `tucano-server instance lock` in `pg_stat_activity`, and takes a session lock there. It keeps that connection for as long as it runs.
- A second server on the same database finds the lock taken. It exits with code 1 and says which PostgreSQL process holds it and since when, before it migrates, claims the registry or writes anything to the database. Another installation's database is another lock.
- PostgreSQL lets the lock go when that session ends. A server that stops, crashes or loses its connection frees the database for the next start. With `restart: unless-stopped` (Compose) or `Restart=on-failure` (systemd), a refused server is started again until the lock is free.
- On SIGTERM or SIGINT the server stops accepting work, closes event streams and drains active RPCs. A page with a call still running keeps its stream for up to 2 seconds, so that an answer that comes in that time reaches it. An answer already on its way to a slow page goes on until the connections are closed, below. [Links the wiki is still reading](postgres-wiki-sources.md#links-públicos) and files that the wiki or Documents still has to read are cut at once, however slow the site or the file is, and whoever added them is told that nothing was saved. What was already read is saved first. It releases its lock after closing the application pool. After 10 seconds it closes the connections that did not end by themselves, such as a request whose body stopped half way, and logs how many. A request it is still working on is left to end. If shutdown takes 20 seconds, it exits with code 1. Allow a longer grace period in the supervisor.
- A second SIGTERM or SIGINT, such as Ctrl+C twice, doesn't hurry it. To end it at once, send SIGKILL: `docker kill <container>`, `systemctl kill --signal=SIGKILL <unit>` or `kill -9 <pid>`. PostgreSQL rolls back what was not committed, and the next start marks the answers that were being written as interrupted. SIGQUIT also ends it at once, but may leave a dump of its memory on the disk, with the keys and messages that were there.
- The server checks the lock on its connection every 5 seconds. When the connection fails or ends, a check gets no answer within 10 seconds, or the session no longer holds the lock, the server logs `Tucano server stopped: Lost the lock…` and exits at once with code 1. It doesn't finish what it was doing: another server may already hold the lock. What was not committed is rolled back by PostgreSQL.
- When any other connection to PostgreSQL is lost, the server goes on with a new one. The log has `[server] lost a connection to PostgreSQL:` and the code PostgreSQL or the network gave, such as `57P01` or `ECONNRESET`, never the error's words, a query or an address. The same line comes at most once a minute, however many connections fell. One lost while the start migrates and checks the database or claims the revocation registry stops it: it says at which step, with the same code, and can be started again. The migrations of a start are one transaction, so half of them never stay.
- `server.js owner` and `server.js pair` don't take the lock, so they run beside a running server. `owner` migrates under the migration lock and makes the owner in one transaction.

Connect `TUCANO_DATABASE_URL` straight to PostgreSQL, or through a pooler in session mode. Do not use transaction pooling. A pooler in transaction mode (PgBouncer's `pool_mode = transaction`) can't keep a session lock. The server checks that its own session holds the lock it took, at start and at every check, and refuses to start or stops when it doesn't, but a pooler may hand both to the same session by chance, so don't count on that check. After a misconfigured pooler, close the pool sessions holding the lock before retrying. The messages name the database by host and port only, never its URL or a password.

The lock is an operational guard for one instance. A network partition can delay loss detection for up to one check interval plus the timeout. Stop the previous process before replacing it. The lock does not fence each write.

To find the server holding an installation, run this as the migration role:

```sql
SELECT pid, backend_start, client_addr FROM pg_stat_activity WHERE application_name = 'tucano-server instance lock';
```

## The revocation registry

Each change that takes someone out of a closed channel, closes one or hands one on is written to the installation's revocation registry before it commits, so a restored copy of the database can take that access away again ([postgres-restore.md](postgres-restore.md)). The registry is the file `<installation id>.revocations.jsonl` in `TUCANO_REVOCATIONS`, by default the data directory's path followed by `-revocations` (`~/.tucano-server-revocations`). It must be apart from the data directory: the server refuses a directory inside it, around it, or a link.

The first start (or `owner`) on a database that names no registry starts one there and records its id in `meta.revocation_registry`, with the migration connection: the application role only reads `meta`. From then on the server starts only with that registry, whole and named after this installation, its name and its key. It never starts another one in its place. So keep the directory, back it up apart from the database, and keep `TUCANO_INSTALLATION_NAME` as it was when the registry started. An installation prepared elsewhere (the [proof](postgres-proof.md), say) is started with `TUCANO_REVOCATIONS` pointing at the directory that already holds its registry.

## Who signs in

Everyone signs in with a key of their own, kept in the browser's `tucano` cookie (`tucano-folder` in a [folder of an address](#reaching-it)). The owner is a person of the installation with the owner's role. There is no server token: the server makes no `server-token`, refuses to start with `TUCANO_TOKEN`, `link` refuses to run, and a `?token=` link signs no one in (it counts as a wrong guess). A key opens the server only while its person is active. The server asks the database about the key on every request, so a removed person's key stops at once (their browser gets the page that says they no longer have access), and a changed role counts from the next request.

Twenty wrong keys or codes from one address in ten minutes lock that address out for ten minutes. A valid key still opens from a locked address. Once a browser has the cookie, the server answers only its own page: a page of another site (a sibling subdomain included) can't call it, and no site can show it inside a frame.

## Signing in by email

With an SMTP server, people sign in with a 6-digit code sent to their address, in the browser and in the [desktop app](desktop-client.md#signing-in). Without one, the page says to open an invite or ask for a link, and nothing else changes. [ADR 0013](adr/0013-entrada-por-e-mail.md) has the rules and the limits.

Give the server these variables and restart it:

| Variable | Default | |
|---|---|---|
| `TUCANO_SMTP_HOST` | none | The SMTP server's name or address, without a port |
| `TUCANO_SMTP_FROM` | none | The address messages come from, such as `popos@example.com` |
| `TUCANO_SMTP_USER` | none | The user, if the server asks for one |
| `TUCANO_SMTP_PASSWORD` | none | Its password. Never in a file under version control |
| `TUCANO_SMTP_PASSWORD_FILE` | none | An absolute path to a file with the password, in place of the variable |
| `TUCANO_SMTP_SECURITY` | `starttls`, or `tls` on port 465 | `starttls`, `tls` from the first byte, or `none`. `none` is refused unless the server is on this same machine |
| `TUCANO_SMTP_PORT` | 587, 465 or 25 | By the security: `starttls`, `tls` or `none` |

With any of them set and another one missing or wrong, the server refuses to start and names the variable. It never sends anything before TLS with a certificate that checks out.

### Gmail and Google Workspace

An account of Google Workspace can send the codes, with an app password in place of its own:

| Variable | Value |
|---|---|
| `TUCANO_SMTP_HOST` | `smtp.gmail.com` |
| `TUCANO_SMTP_FROM` | The address of that account, such as `popos@example.com` |
| `TUCANO_SMTP_USER` | The same address, in full |
| `TUCANO_SMTP_PASSWORD` | The app password, without spaces |

Leave out the security and the port: the defaults are `starttls` on 587, one of the two pairs [Google documents](https://developers.google.com/workspace/gmail/imap/imap-smtp). The other is `tls` on 465, for a network that blocks 587. Set only `TUCANO_SMTP_PORT=465` for it.

- The account needs [2-Step Verification](https://support.google.com/accounts/answer/185833) before it can have an app password. The option doesn't show for an account whose 2-Step Verification takes only security keys, or that is in Advanced Protection, and an organization may hide it.
- Changing the account's password revokes its app passwords. Every message then fails with `535` in the log until you set a new one.
- Google lets a paid account send [2,000 messages a day](https://developers.google.com/workspace/gmail/imap/imap-smtp), and a trial one 500. The limit is the account's, shared with whatever else sends from it, so give the codes an account of their own.

### Who has an address

Each person puts their own address on their account, in **Pessoas e papéis** (People and roles), and confirms it with a code. An administrator can't do it for them. An invite can carry the address of whoever it is for: that person signs in with it, says their name and is in.

With `TUCANO_URL` set to the address people open, that invite also goes by email. An address that only the server itself answers doesn't count: `http://127.0.0.1:7337`, which `docker-compose.yml` fills in when you leave it out, or `localhost`. The message says where to go and that a code will come, without the invite's link, who made it or anything they typed. The list of invites says whether it is being sent, was sent or couldn't be confirmed as sent, and **Make another link** sends it again and cancels the link before it. One address gets at most 3 of them an hour and 6 a day, and one person sends at most 30 an hour and 100 a day. Past that, or without such a `TUCANO_URL`, whoever made the invite sends its link. "Sent" means that the mail server took the message.

A device that came in by email is in **Your devices** like any other. Behind a reverse proxy, set `TUCANO_TRUST_PROXY=1`, or everyone shares one network's limit.

When a message doesn't go, or the mail server's answer to it is lost, the log has a line that starts with `[email]` and the mail server's error code. It never has the address or the code of a sign-in. Up to 5 tries are made while the code still works, and an invite's message waits up to a day. Whoever is confirming their own address reads in the settings that the server couldn't confirm that the code was sent. The sign-in page never says it, since that would tell which addresses have an account.

At most 3,000 sign-in codes and invites go out in an hour. Past that, the log says `[email] not sent, too many this hour`.

## Calls

Audio and video calls in a conversation need two more programs: [LiveKit](https://docs.livekit.io/home/self-hosting/deployment/), which carries the media, and the voice service (`agentes-voice`), which controls it. [`calls-host`](calls-host.md) starts both with one command. With them set up, a button to call appears in channels and in conversations between two people. Browsers only give a page the camera and the microphone over HTTPS. [Reuniões](postgres-calls.md) has the rules, and [ADR 0015](adr/0015-porta-da-reuniao.md) says why the browser reaches LiveKit's signalling only through this server.

| Variable | Default | |
|---|---|---|
| `TUCANO_VOICE_URL` | none | The voice service's address, such as `http://10.0.0.2:7900` |
| `TUCANO_VOICE_TOKEN` | none | Its service token, at least 32 characters. Never in a file under version control |
| `TUCANO_VOICE_TOKEN_FILE` | none | An absolute path to a file with the token, in place of the variable |
| `TUCANO_LIVEKIT_URL` | none | LiveKit's signalling address, such as `http://10.0.0.2:7880` |
| `TUCANO_VOICE_BRIDGE_TOKEN` | none | Gives agents a voice. What the voice service shows when it asks this server something, at least 32 characters and not the same as its service token |
| `TUCANO_VOICE_BRIDGE_TOKEN_FILE` | none | An absolute path to a file with that token, in place of the variable |

Without the first four, this server offers no calls, and ends the ones in progress when it starts. With one set and another missing or wrong, it refuses to start and names the variable.

With `TUCANO_VOICE_BRIDGE_TOKEN`, a person can also call an agent in their private conversation with it. The voice service then runs its worker, which hears and speaks through Deepgram and ElevenLabs and asks this server for the rest, at `/voice-bridge` on the address people open. What the person says goes to those companies. [ADR 0019](adr/0019-voz-dos-agentes.md) says what each one gets and keeps, and what it costs. Without the variable, `/voice-bridge` answers nothing and there are no calls with agents.

- Keep both addresses on a private network. Whoever reaches LiveKit's signalling port with an old credential enters without this server knowing, until it compares the room with the call, every 5 seconds. Use `http` only inside that network.
- LiveKit 1.14.1 is the oldest version this server is tested with. Don't use an older one.
- Set `room.auto_create: false` in LiveKit. Otherwise a credential reopens a room that was closed. Don't give it Redis: after a crash, it would bring back whoever was in a call. `calls-host` does both.
- A reverse proxy in front of this server must pass WebSocket connections under `/calls/`. Caddy, which [`new-client`](new-client.md) sets up, closes them when it loads another configuration: the calls connect again by themselves, and the audio and video, which don't go through it, don't stop.
- When something goes wrong with the media, the log has the status the service gave, never its words, the token or a credential. The same line comes at most once a minute.

## Signing in with the company's account

The owner can connect the company's identity provider, any that speaks OpenID Connect. Whoever is already here links the account they have there and signs in with it from then on. Whoever was invited can accept the invite with it. The other ways in still work. [ADR 0014](adr/0014-entrada-pela-empresa.md) has the rules and what is still missing.

1. In **Pessoas e papéis** (People and roles), under **Entrada pela empresa** (Company sign-in), choose **Conectar provedor** and copy the return address. It is `https://<your address>/sign-in/company/callback`, built from `TUCANO_URL`.
2. In the provider, create a web application and register that address in it.
3. Back in the dialog, paste the provider's address and the client's id and secret. The server asks the provider who it is before it keeps anything.
4. Each person links their own account, in the same place, under **Você** (You).

| Provider | Its address (issuer) |
|---|---|
| Google | `https://accounts.google.com` |
| Microsoft Entra ID | `https://login.microsoftonline.com/<tenant id>/v2.0`, with the tenant's id and not `common` |
| Okta | `https://<your org>.okta.com` |

- **An invite made for an email** takes only an account whose email the provider says it checked (the `email_verified` claim), and that email becomes the person's here. They can start from the invite's link or from the sign-in page. An invite without an email takes any account of whoever has its link, unless the provider says it checked an email that is already someone's here. The invite's own form, with only a name, still works.
- Microsoft Entra ID usually doesn't send `email_verified`. Make those invites without an email and send their link, or let people link the account after they are in.
- **Turning someone off in the provider doesn't take them out of here.** Their devices stay signed in. [Suspend](postgres-suspension.md) or remove them here too.
- Whoever runs the provider can sign in as anyone who linked an account.
- Changing the provider's address or the client's id undoes every link, and each person links theirs again. A new secret for the same client keeps them.
- A provider inside your own network needs its origin in `TUCANO_CONNECTOR_INTERNAL_ORIGINS`, as a [connector](postgres-connectors.md) does.
- When it fails, the log has `[server] company sign-in failed:` and the kind of failure: `client` is a wrong id or secret, `protocol` an answer that isn't OpenID Connect, `unreachable` and `timeout` a provider that is down. It never has the account or the code.

## Activating the owner

An installation starts with no one in it. Activate its owner once, on the server, as the user that runs Tucano:

```bash
node out/main/server.js owner "Example Owner"
node out/main/server.js pair                  # a one-time link that signs a browser in as the owner
```

`owner` starts the database as the server does, with the same checks. Then, in one transaction, it creates the owner and one key, and writes the key to `owner.key` in the data directory. On POSIX the file is created with mode `0600`. On Windows, restrict the data directory to the account that runs the server before running `owner`. [Node's file mode bits](https://nodejs.org/docs/latest-v24.x/api/fs.html#file-modes) cannot set per-user permissions on Windows. The transaction commits only once the file is on disk. The key is never printed. `owner` refuses to run, and writes nothing, when the database has anyone in it already: an owner, someone removed, or people restored from a copy. So it never replaces an owner and never brings back a key a restore took away. It also refuses when `owner.key` already exists. The server never writes that file, so restarting it makes no new key.

Open the link that `pair` prints in the owner's browser. A new installation opens on [its first setup](first-setup.md): the first agent and its AI. Keep `owner.key` in a password manager and delete the file: it opens the installation as its owner. Run `pair` again for each new browser or phone of the owner. Each one gets a key of its own.

`owner` also makes a channel everyone reads (`geral`, or `general` in English) with the owner, so a new installation opens on it. When upgrading from the sign-in release, the server creates this channel at startup only if there is an active owner and no conversations. Existing conversations and their access rules stay as they are.

## On a phone

The Tucano app for iPhone signs in with a one-time code. On the server, run:

```bash
node out/main/server.js pair          # popos://connect?…, https://…/?code=… and tucano://connect?…
node out/main/server.js pair 1440     # good for a day instead of 10 minutes (up to a week: 10080)
node out/main/server.js pair 1440 "Ana Souza"   # for another person, by name or id, such as after a restore
```

The first line it prints says whose link it is. The minutes always come before a name: anything else in their place is refused, and no link is made.

The three lines after it carry the same code, and the first one used spends it:

- **`https://…/?code=…`** works everywhere: a browser opens it, and the Tucano app on a phone and the PopOS app on a computer take it pasted. The phone app's own QR reader takes it too. For a server in a [folder of an address](#reaching-it), `pair` prints this line alone, and only a browser opens it.
- **`tucano://…`**, marked as the phone's, is for the phone's Camera. Show it as a QR code and point the Camera at it, or open it on the phone: the system hands it to the Tucano app. A QR code of the `https://` line, read by the Camera, opens the browser instead.
- **`popos://…`** opens the PopOS app on a computer. The phone app doesn't read it.

The app trades the code for a key of its own, and the code stops working. A code made by `pair` without a name is the owner's. Once signed in, **Settings › People › Connect a phone** makes a code for whoever is signed in: each person connects their own phone, as themselves. The app needs the server on HTTPS (a reverse proxy, below), or on `127.0.0.1` while testing.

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
- **A folder of an address already in use** (`https://example.com/os`): set `TUCANO_URL` to the whole address, folder included, and have the proxy take the folder off before it hands the request over and send `/os` to `/os/`. The cookie, the web app and the links stay inside the folder. It is meant for trying Tucano beside another system: both share the browser's origin, so a flaw in one reaches the other. The desktop and phone apps keep only the host and can't reach a folder, so there a one-time code and an invite have the browser's link alone. The short-lived cookies of a sign-in by email or with the company's account, and the one that remembers a browser that signed in by email, are for the whole host (over HTTPS they are `__Host-` cookies, which a browser takes no other way): the system at the root receives them too, and could finish a sign-in that is under way. For real use, give it an address of its own.

  **A server already in use can move into a folder.** Each browser signed in at the old address keeps its key in a cookie for the whole host, and sends it to whatever answers at the root from then on. As it opens the page in the folder, the server changes that key for one kept in the folder alone, ends the old one and drops its cookie. Nobody signs in again, and the [notices](postgres-push.md) of that browser go on. Until then the old key works, so have everyone open the new address once in each browser before another system takes the root. A browser that doesn't come back keeps a key that works, and so do the desktop and phone apps, which go on asking the root: each person disconnects theirs under [**Your devices**](postgres-devices.md). The page on an iPhone's or iPad's Home Screen, or in a Mac's Dock, has a copy of Safari's cookies: once one of the two has a new key, the other may ask the person to sign in again. If the other system took the root before everyone had, it may have old keys, and one that hasn't ended gets it the new one too: have those people disconnect that browser and sign in again. Going back to the root, or on to another folder, signs the browsers out.

Never expose port 7337 on a public address without HTTPS. While the process is listening, an anonymous `GET /` answers `401` even if the pool cannot reach the database. Losing the lock connection stops the process. Configure the supervisor to restart it. The container sends `HEAD /readyz` from loopback. A query on the application pool must succeed for a `204` response. A database error returns `503`. Keep this path out of the public reverse proxy.

## Several workspaces on one server

[`new-client`](new-client.md) does this for you. By hand, run one [installation](adr/0001-postgresql-por-instalacao.md) per workspace. Each needs a PostgreSQL database with its own credentials, a stable installation ID, two persistent volumes and a separate HTTPS origin. Give each process a local port and set resource limits based on the load you expect.

Build the image from this fork. Prepare `$HOME/.config/popos/a.env` and `b.env` outside the checkout, readable only by the operator. In each file set `TUCANO_DATABASE_URL` and, for a separate migration role, `TUCANO_DATABASE_MIGRATION_URL` as in [the Compose example](#with-docker-compose). Both URLs in one file must reach the same database from inside that container. Use a different database for the other file.

```bash
docker build -t popos-server:local .

start_popos_installation() {
  local name="$1" port="$2"
  docker run -d --name "tucano-$name" --restart unless-stopped --init --stop-timeout 30 \
    --env-file "$HOME/.config/popos/$name.env" \
    -e "TUCANO_INSTALLATION_ID=team-$name" -e "TUCANO_INSTALLATION_NAME=Team $name" \
    -e "TUCANO_URL=https://$name.tucano.example.com" -e TUCANO_TRUST_PROXY=1 -e TUCANO_PROXY_ELSEWHERE=1 \
    -p "127.0.0.1:$port:7337" \
    -v "tucano-$name-state:/state" -v "tucano-$name-revocations:/revocations" \
    --read-only --tmpfs /tmp:size=128m,mode=1777 --cap-drop=ALL \
    --security-opt no-new-privileges=true popos-server:local
}

start_popos_installation a 7337
start_popos_installation b 7338
```

Point each subdomain at the corresponding port. Preserve the `Host` header for `/rpc` and `/events`, disable event buffering and keep query strings out of access logs. The desktop and mobile clients keep the origin, so a path prefix cannot separate installations. A Caddyfile for a proxy on the host can use these blocks.

```
a.tucano.example.com {
  respond /readyz 404
  reverse_proxy 127.0.0.1:7337 {
    flush_interval -1
  }
}
b.tucano.example.com {
  respond /readyz 404
  reverse_proxy 127.0.0.1:7338 {
    flush_interval -1
  }
}
```

Once `docker ps` shows both containers as healthy, [activate each owner](#activating-the-owner) once. Run `pair` privately for each device and check the subdomain before opening its link.

```bash
docker exec tucano-a node out/main/server.js owner "Example Owner A"
docker exec tucano-b node out/main/server.js owner "Example Owner B"
docker exec tucano-a node out/main/server.js pair
docker exec tucano-b node out/main/server.js pair
```

Keep each installation's name and ID stable. Keep its state, revocation registry and database backups separate. If using Compose, use distinct project names and change the second project's published port. The [desktop client](desktop-client.md) can pair with both installations and switch between them under **Servers**.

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
| `GET /sw.js` | The [worker a browser wakes for a notice](postgres-push.md). It is the same on every installation. |
| `GET /?invite=<code>` and `POST /join` | The invite's page and form. Two joins with the same invite let one person in. An invite that is spent, past its week, taken back or of another installation shows the dead invite and lets no one in. |
| `GET /?code=<code>` and `POST /pair` | Pairing a device with a one-time code. A code made by `server.js pair` is the owner's, or the person's it names. |
| `GET /` without a key | `401`. A browser also gets the page to sign in with. |
| `GET /sign-in` and `POST /sign-in` | [Signing in by email](#signing-in-by-email): the page's forms, from this origin only, and the same in JSON for the desktop app. |
| `GET /connectors/callback` without a key | `401`, with a page that hands the sign-in to the [desktop app](desktop-client.md#connecting-a-service) or the phone app. With an `error` from the service and no code, it says the service refused and ends that sign-in. Without a code and a state, or on a server in a folder, it says to sign in to this server in the same browser. |
| `POST /runner/next`, `/runner/file` and `/runner/answer` | The [agents' computer](agent-computers.md) asking what to do, with its own key: `401` without one that was made here. |
| Everything else | `503`: it needs the original local core (`/mcp`, a routine's or WhatsApp's address). |

| Signed in | |
|---|---|
| `GET /session` | `{ "person": { "id", "name", "role" } }`, who the key signs in as. Same origin only. |
| `POST /pair/new` | A pairing code for one more device of the person signed in. Same origin only. |
| `POST /sign-out` | Ends the key the request came with, and no other ([devices](postgres-devices.md#signing-out-the-device-you-are-on)). Same origin only. |
| `GET /`, `/tucano-web.js` and the app's files | The app's page. It opens on the general channel. |
| `GET /connectors/callback` | The way back from [a service's sign-in](postgres-connectors.md#connect-a-service), once, for whoever started it. Asked again by that person within 10 minutes of a success, it gives the same answer. With `Accept: application/json` it answers `{name}`, or `400` with `{error}`, for the desktop app. |
| `GET /events`, `POST /rpc`, `POST /viewing` | The chat (below). Same origin only. |
| `GET /artifact/<id>/<name>` | A message attachment for a current reader of its message. Add `?download=1` to save it. |
| `GET /doc/<id>/<name>` | The signed-in person’s own file. Add `?download=1` to save it. |
| Everything else | `503`: workspace uploads, local files, the server's folders and agents' pages need the original local core. |

When the database fails while answering, the request gets `503`, never a refusal of the key or the invite, and the server keeps running.

## The chat

`src/server/postgres-chat.ts` answers the page's line on the pool the server opened at start, with `PostgresChat`, `ChatSessions` and `answerRpc` (`src/core/postgres/`).

- `/events` opens the page's line: `hello` with its id, then each answer and each event for its person. The server reads the opening when the page requests its first `snapshot`. Changes committed during that read follow the answer in order. Agent details from before the request are discarded because the person's role may have changed since connecting. If the person is taken out of a channel before the opening goes out, it is read again without that channel. Closing the line disconnects the page and what it had open. Openings are read two at a time for the whole server: one opening holds everything its person may read in memory while it is read, written out and compressed, so this keeps the server's memory within its container when many pages open together, after a restart for instance. The turns go round between people, one at a time for each person, so someone with many pages open stands in line once. A line has one opening at a time: a new `snapshot` call while the line's opening waits takes its place in line, and the call it replaces is answered with the plain "try again"; a call that comes while the opening is being read is read after it. A turn ends when the opening is compressed and ready to leave, whether or not the page took a byte of it, and is given back after an error and after 60 s at the latest. An opening the server failed to read, because the database was restarting for instance, is answered with the plain "try again" marked `passing`: the page keeps its opening screen and starts over by itself, 1 s later and then a little longer each time, up to 30 s. A refusal has no mark, and the page stays. A line refused before its `hello`, by the server while its database is away or by a proxy in front of it, is asked for again by the page for as long as it takes, unless the person's access ended: only the line, never the page, with waits that grow up to 30 s and differ from one page to another. What is ready and not yet sent waits in the line's own queue and is counted for the whole server and for each person. A phone app's stream is not compressed, so a large answer to one waits compressed in that queue and is inflated as the socket takes it, a piece at a time; it counts as its compressed size until its last piece left. Who may open follows from those counts alone (`src/server/opening-room.ts`): below 64 MB unsent, everyone; from 64 MB, a person with 16 MB or more of their own unsent waits for some of it to leave, and everyone else goes on; from 128 MB, only someone with nothing unsent; from 256 MB, nobody. A page or file is read in a process of its own, whose memory is in none of those counts, so on the server a reading takes one of the same two turns, one reading at a time, and starts only while less than 64 MB is unsent: after many openings the server keeps part of their memory for a while, and beside that the default container of 1 GB has room for one reader, not for two. A person counts for no more than 16 MB toward that limit, so the slow lines of one do not keep everyone else's files from being read. What they hold over it is still memory, so a reading that starts that way, with 64 MB or more unsent in all, has no other reader's process beside it, a page being downloaded included, and none starts from 96 MB, whoever holds them. The app on a person's own computer still reads two at a time. It waits up to 20 s for its turn and for that room, counted from when it was asked for, a second reading behind the first within the same 20 s, and then its person is told that the readers are busy and to try again in a moment. A page is downloaded before that turn, by the same process and one page at a time, so a slow site keeps no opening waiting, and no file either while less than 64 MB is unsent: the turn is only for opening what came. The place to download goes round between people, one at a time for each person, so someone with many slow links holds up another person's link by one of them at most, while less than 64 MB is unsent. Until its page is opened, that process is ended when it takes more than 160 MB. Downloading and opening have up to 20 s each, and the waits for both 20 s together. In all it takes no longer than 40 s, as before. An agent that asked for a page is told the same in its own words, and may ask for that address again in the same answer, as long as the site was not asked for it yet: a page that came and found no turn did not open, for that answer. When a call arrives on a line that has 32 MB or more of its own unsent, the call waits until that left, and every other line goes on, the same person's other pages included. The line's calls already running count too, 1 MB each until their answer is there (its opening does not: that has the rules above), so up to 32 run at once on a line with nothing unsent, and a call that comes alone never waits for them. How large an answer will be is not known before, so one over 1 MB can still take a line above 32 MB. The number is twice the largest opening measured as it waits (15 MB), so a page with one opening on its way never waits for it. `leave` and `removeDevice` never wait. What waits is limited as well, since it is held for the call: with 16 calls waiting, or when one more would take what they hold over 8 MB as their bodies came, the line is ended and its page starts over. A call larger than 8 MB by itself, a message with a large file for instance, does not wait and is run at once: ending the line would lose what its person sent. A call that waited 30 s is let go of at that time, whether or not bytes leave its line, is not run any more and is told to try again: a phone app gives a call up after 60 s, and what it gave up must not be done later. A line that has bytes to send with none leaving for 90 s is ended, and for 20 s when its own person's next opening waits on those rules or the server is at 128 MB. A slow line that still takes some is kept: the system takes bytes for a slow connection in bursts (15 s apart at 1 Mbit/s, 69 s at 160 kbit/s, measured), so only a line slower than that may be ended and come back, or one slower than 1 Mbit/s in those two cases. A page whose opening waits hears `wait` every 25 s in place of the beat, keeps its place, and counts the beats toward starting over only once its turn has come. A phone app does not know `wait`, and gives up on any call after 60 s: its line is ended once its opening waited 40 s, so the app comes back on a new line and asks again, whatever its version. A turn that reaches a line that ended goes to the same person's next in line, so whoever came back keeps their place. An opening whose page left while it waited is not read, and what a person lost while waiting is not in it, since the read begins after the wait.
- `/rpc?c=<line>` takes one call `{ id, method, params }` of that line's person (`410` for another's line, `413` above [what that call may carry](../src/server/rpc-body.ts)) and answers it on the line. It serves the chat, channels, team management, board and agent methods listed in `postgres.methods`. An unsupported method gets the error `<method> is not available on PostgreSQL yet`. When the database fails, the page gets a plain "try again", and the log gets the error's kind and code only.
- `/viewing?c=<line>` tells `ChatSessions` which conversation the page has open. With two pages of the same person, the last one told wins. A page out of sight (`hidden`: another tab, a locked phone) counts as closed until it is back, so what arrives meanwhile stays unread.

The opening includes the person's visible conversations, messages, team, agents and settings. A person can use a private agent conversation or mention an agent in a channel. A mention in a conversation between two people stays private to those two people. Only people with `manage_agents` can read or edit instructions. The server checks permissions on each operation.

With a key configured, the server sends the agent's instructions, the request and recent context from the same conversation to OpenAI. A private reply outside a thread can also use personal notes and the saved DM summary. Documents in Knowledge remain separate. See [agent access and replies](postgres-agents.md) for the limits. Without a key, people can still talk to each other.

The [board](postgres-tasks.md) keeps each person's to-dos private. Starting one sends it to the selected agent in a DM or in the channel the person chose. If the destination is no longer available, the to-do stays on the board. Opening a card takes you to the conversation, where you can [stop a pending or running reply](postgres-agents.md#stopping-a-reply). Each team has [a board of its own](postgres-team-board.md), whose cards its people share. You can also change or remove [your picture](postgres-administration.md#your-picture) in People.

### Sending files and retrying a message

Use the paperclip, paste an image or drop files into the chat. A file can go on its own or with text. The [server limits](../src/shared/message-attachments.ts) are six attachments, 5 MiB per file and 10 MiB total per message. The app sends the files in the same request as the text. Allow for base64 expansion when setting a proxy's request limit. Only the calls that carry files need that much: the server refuses any other past about 8 MB, without reading the rest. A client that doesn't write the call's `id` and `method` first gets the larger limit. A `HEAD` request on a file's address answers from its details, without reading the file.

The server keeps file bytes in a separate PostgreSQL table. Conversation history and live updates carry the file details. Opening or downloading a file checks the person's current access to the message, including the history limit. Losing access stops future downloads. Someone who already saved a file keeps their copy. Files increase the size of the database and its backups. By default, attachments stay in the chat. In a private conversation with an agent you can [share the pictures and PDFs in a single message](postgres-agents.md#files-sent-to-an-agent) with OpenAI. Changing the selection clears that choice. An agent that answers is told how many files of each kind came with a message, without their names or contents. An attachment alone never starts an agent reply.

If a confirmation goes missing, press Send again with the draft unchanged. After a reload, select the same files again. The tab keeps the draft text and a fingerprint of the pending upload, and drops both when the page learns that the device was signed out. A tab reloaded before the page learns of it drops them too, as the page to sign in opens. Once a send succeeds, sending the same text again creates another message.

The client gives each send a `clientId`. The server records a receipt for that person, conversation and id together with the message, files, unread counts and agent requests. A retry checks current access and compares the content with the receipt. Changed content under the same id is refused, unless the person has edited or deleted that message since: then nothing is left to compare with, and the retry counts as matching. A matching retry has no new effects. The server keeps a receipt for seven days and clears older ones when it starts and once a day. After that, the same id sends a new message. A to-do's receipt stays, so it never starts twice. Older clients that omit the id get a new message on each request.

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
| `TUCANO_URL` | where it listens | The address people open, behind a proxy (`https://tucano.example.com`), or a [folder of one](#reaching-it) (`https://example.com/os`), whose names may only have letters, numbers, `-` and `_`: the server doesn't start with anything else in the path, nor with a folder and no `https://` in front. It is what `pair` prints, where services send people back to, and where an [emailed invite](#who-has-an-address) sends them |
| `TUCANO_TRUST_PROXY` | off | `1` behind a reverse proxy: each visitor's address comes from `X-Forwarded-For` |
| `TUCANO_PROXY_ELSEWHERE` | off | `1` when that proxy runs in another container, on another machine, or on the host in front of a port Docker publishes on `127.0.0.1` only (published on `0.0.0.0`, the program can come back in through Docker's gateway, which isn't the server's own address). The server then counts every connection from its own container or machine as one visitor and ignores its `X-Forwarded-For`, so a [subscription's](#subscriptions) program can't change address to get around the limit on wrong guesses. Leave it off when the two share a network: both straight on one machine, `--network host`, or the same pod. There the limit has no such protection |
| `TUCANO_LOCALE` | `pt` | The installation's language for what the server names itself, such as the first channel (`en`, `pt`, `tr`) |
| `TUCANO_OPENAI_API_KEY` | none | Server-only OpenAI key for agent replies. Keep it out of the browser and the brand directory. Not needed when providers are [connected in the app](postgres-agents.md#ai-providers) |
| `TUCANO_OPENAI_MODEL` | `gpt-5.4-mini` | Model for these replies, until an administrator picks another default |
| `TUCANO_CONNECTOR_INTERNAL_ORIGINS` | none | Servers inside the company's network that [connectors](postgres-connectors.md#the-servers-network) may reach: origins separated by commas |
| `TUCANO_SMTP_*` | none | The SMTP server that sends the codes: see [signing in by email](#signing-in-by-email) |
| `TUCANO_AI_PROCESSES` | `2` | How many calls to [subscriptions](#subscriptions) run at once, from 1 to 32. The others wait their turn |
| `TUCANO_AI_PROCESS_MEMORY` | `384` | The memory one of those calls may use, in MB, up to 8192. A call that goes over is ended |
| `BRAND_DIR` | none (the product's) | An absolute path to a company's brand: name, colors, icon, support and legal documents. Public: see **A company's brand**, below |
| `TUCANO_TOKEN` | | Not supported: the server refuses to start with it |

## Subscriptions

An agent can answer through a [Claude, ChatGPT or Grok subscription](postgres-agents.md#subscriptions). The server then runs Claude Code, Codex or Grok Build as a child process and holds it with Landlock and a seccomp filter, protections of the Linux kernel. There is nothing to install in the Docker image.

- **Kernel.** Linux 6.2 or newer, with Landlock on. `cat /sys/kernel/security/lsm` lists `landlock` when it is. Ubuntu 24.04 and Debian 13 have both. The proof runs on x64 with kernel 6.8 and a newer one, and on ARM64, with Docker's default seccomp and AppArmor profiles, no capabilities and `no-new-privileges`.
- **Without it** the accounts don't answer, and signing in says that the program couldn't be prepared. API keys still work. On macOS that is always so outside Docker.
- **Memory.** A call takes about 150 MB, and 105 MB with Grok. The two calls the server runs at once by default fit in a container of 1 GB. Beside them it runs at most one sign-in and one sign-out, each held to the same `TUCANO_AI_PROCESS_MEMORY`. For each one more in `TUCANO_AI_PROCESSES`, give the container 400 MB more. If you raise `TUCANO_AI_PROCESS_MEMORY`, multiply it by the number of calls, plus two for a sign-in and a sign-out to fit at their limit too, and leave 256 MB for the server.
- **Disk and network.** The first sign-in of each kind fetches its program into the data directory. The three then take about 850 MB.

  | Program | Fetched from | Download | On disk | Talks to |
  | --- | --- | --- | --- | --- |
  | Claude Code | `downloads.claude.ai` | 330 MB | 330 MB | `claude.ai`, `platform.claude.com`, `api.anthropic.com` |
  | Codex | `github.com`, `release-assets.githubusercontent.com` | 92 MB | 320 MB | `auth.openai.com`, `chatgpt.com` |
  | Grok Build | `x.ai` | 186 MB on ARM64, 218 MB on x64 | the same | `auth.x.ai`, `cli-chat-proxy.grok.com` |
- **From the source**, the host also needs `nice`, `choom` and a `setpriv` with Landlock and `--seccomp-filter`: util-linux 2.41 or newer. Grok doesn't answer where `/etc/grok` has settings for every Grok of the machine, because they win over the server's.

The credentials are in `ai-accounts/` in the data directory, and [backups](backup.md) leave them out.

Claude Code also obeys `/etc/claude-code/managed-settings.json` on the machine it runs on, over what the server asks of it. The image has none and the program can't write there. If you run the server from the source on a host that has one, its settings count for every account. Grok has the same in `/etc/grok`, and where either of its files exists the server doesn't run it.

Claude Code tells the model the e-mail address of the account it is signed in to, and has no setting to leave it out. The server tells the model whose address that is, who is asking, and not to use or reveal it. That is an instruction, not a barrier: assume that anyone who can talk to an agent on a Claude subscription could learn the address. Codex and Grok tell their models nothing of the account.

Removing a Grok account deletes its sign-in from the server, but Grok doesn't tell xAI. To end the access there too, its person does it in their xAI account.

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

The original local core exported traces. This server and the paired desktop client do not include that exporter.

When moving from a local installation, remove the old exporter settings and collector credentials from the service environment. These settings have no effect on this build.

- Endpoints and credentials used `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` and `OTEL_EXPORTER_OTLP_TRACES_HEADERS`.
- Transport used `OTEL_EXPORTER_OTLP_PROTOCOL`, `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL`, `OTEL_EXPORTER_OTLP_TIMEOUT` and `OTEL_EXPORTER_OTLP_TRACES_TIMEOUT`.
- Service identity and switches used `OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES`, `OTEL_SDK_DISABLED`, `OTEL_TRACES_EXPORTER` and `TUCANO_OTEL`.

If you retain traces from an earlier installation, check its capture settings. Spans carry no content by default in the old exporter. An administrator could opt in to sending conversation text.
