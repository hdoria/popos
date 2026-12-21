# tucano-whatsapp protocol

`tucano-whatsapp` links one WhatsApp number as a linked device and talks to the server over
its stdin and stdout. The TypeScript client is `src/core/whatsapp/link.ts`.

```
tucano-whatsapp -number <uuid> -installation <id> [-log-level debug|info|warn|error|none] [-device-name Tucano]
tucano-whatsapp -version
```

- `-number` takes the link's lowercase, hyphenated UUIDv4. Keep the same ID across restarts.
- `-installation` takes the installation ID (1 to 64 ASCII letters, digits or hyphens).
- `-log-level` defaults to `warn`. Logs go to **stderr** only. At `debug`, whatsmeow can log
  message contents.
- `-device-name` sets the name the phone shows under "Linked devices".
- `-version` works without credentials or a database.

## PostgreSQL session

The server starts one process per link. It passes the link's PostgreSQL URL in the child
environment as `TUCANO_WHATSAPP_DATABASE_URL`. Keep the URL out of command arguments and logs.
Use `postgres://` or `postgresql://` with a login, password, host and database name. The port
defaults to 5432. The only supported query parameter is `sslmode`, which defaults to
`verify-full` and also accepts `verify-ca`, `require` or `disable`.

`verify-full` and `verify-ca` use the system trust store. Use `verify-full` to also check
the hostname. `require` guarantees encryption only. The driver ignores the user's `root.crt`,
but can still load `postgresql.crt` and `postgresql.key` from `~/.postgresql` (or
`%APPDATA%\postgresql` on Windows) and present a client certificate if requested. On Unix the
driver can find the account's home even without `HOME`. Run the helper under an account
without those files unless you intend to use that certificate.

Before startup, provision the login and schema in the installation database. Both names are
`wa_` followed by the link UUID without hyphens. The program sets its search path to that schema.
The login needs `USAGE` and `CREATE` there and read-only access to the operator's
`session_identity` table. That table must contain exactly one row matching both IDs.
Keep the login separate from application and migration roles. Memberships, privileges on
application tables in `public` or `meta`, and access to other links' schemas prevent startup.

The program checks permissions and identity, takes a session-level advisory lock for this link,
upgrades the whatsmeow tables, then reads the stored devices. A successful read of zero devices
produces `ready` with `linked: false`. One valid device produces `linked: true`. A second process
for the same link, multiple devices or a database error cause exit code 1 before `ready`.
There is no fallback to a local file or the application's database credentials.

Use a PostgreSQL connection that preserves the same server session for the process lifetime.
Transaction pooling breaks the lock. If the driver invalidates or discards the connection,
the process exits with code 1 without waiting for the next health check. A check runs every
10 seconds, even while disconnected from WhatsApp. Its 5-second ping timeout starts once
the connection is free. A failed ping also ends the process with code 1. The parent can
restart it to repeat the checks and acquire a new lock.

A successful `logout` removes the device, its LID mappings and its privacy tokens.
On remote logout, whatsmeow may still be deleting the device when the event arrives.
The helper attempts cleanup and logs a warning if it cannot confirm or clear an empty
store. It checks again before reporting an unlinked `ready` and on a fresh `connect`
without a device, including `onlyLinked`. Cleanup verifies the device table is empty
under lock, deletes residual mappings and tokens, and resets the in-memory LID cache.
Failure at startup prevents `ready`. Failure during `connect` returns `failed` before pairing.

## Framing

- Every line is one JSON object (UTF-8, `\n`-terminated), in both directions. stdout carries
  nothing else.
- **Request** (core → program): `{"id": <string|number>, "cmd": "<name>", ...fields}`. The
  command's fields sit next to `id` and `cmd`.
- **Response** (program → core): exactly one per request, with the same `id`:
  - `{"id": …, "ok": true, "result": {…}}`. `result` is `{}` when there is nothing to return.
  - `{"id": …, "ok": false, "error": {"code": "…", "message": "…", "messageId"?: "…"}}`
- A line that isn't JSON, or has no valid `id` (a string or a number, not null), gets an error
  with `"id": null`.
- **Event** (program → core, unsolicited): `{"event": "<name>", ...fields}`.
- Requests run concurrently, so responses can come back in a different order. If two requests
  must happen in order (for example, presence and then a send), wait for the first response.
- A panic inside a command becomes an `internal` error response, and the process keeps running.
- The process exits with code 0 when stdin ends, on SIGINT or SIGTERM, or after it answers
  `shutdown`. Requests still running get up to 5 s to answer. Then the connection and the
  database close.
- Times are Unix **milliseconds**. Chat ids are `<digits>@s.whatsapp.net`, or `<digits>@lid`
  while the phone number behind a hidden id is unknown. When a command takes a chat, plain
  digits (with or without `+`) also work. **Groups, broadcasts, status and channels are not
  supported.** No event is ever emitted for them, and commands refuse them with
  `unsupported_chat`.

### Error codes

| code | meaning |
| --- | --- |
| `bad_request` | Missing or invalid fields. |
| `unknown_command` | No command has that name. |
| `not_connected` | The command needs a live, linked connection. |
| `not_linked` | No device is linked in this schema (`contacts`, `contact`). |
| `unsupported_chat` | A group, broadcast or channel. |
| `too_large` | The file is over the limit. |
| `not_found` | The file to send isn't there or can't be read. |
| `timeout` | WhatsApp took too long (an upload or a download). |
| `unconfirmed` | The message was sent, but WhatsApp didn't confirm it in time, so it may have arrived. `messageId` holds its id. |
| `media_expired` | WhatsApp no longer has that file (HTTP 404/410). |
| `failed` | WhatsApp refused, the network or database failed, or the stored device was ambiguous. |
| `internal` | A bug in the program. |

The TS client adds codes of its own: `no_answer` (no response before its time limit),
`exited` (the program died while the request was open), `stopped`, `not_running` and
`spawn_failed`.

## Events

### Lifecycle

| event | fields | when |
| --- | --- | --- |
| `ready` | `version`, `whatsmeow`, `linked`, `phone?` | Once, after the PostgreSQL session checks and device read succeed. |
| `connecting` | — | `connect` started a connection. |
| `qr` | `code`, `timeoutMs` | Linking by QR. Draw `code` as a QR. It rotates: the first lasts about 60 s, then about 20 s each (whatsmeow gives 6). |
| `pairing_code` | `code` | Linking by phone number. 8 characters, no dash, to type on the phone. |
| `paired` | `phone`, `lid?`, `platform?`, `businessName?` | The phone accepted the link. `connected` follows after WhatsApp's one restart. |
| `connected` | `phone`, `lid?`, `pushName?` | Logged in and live (after linking, and after every reconnect). |
| `disconnected` | `reason`, `loggedOut`, `reconnecting`, `detail?`, `expiresInSec?` | See below. |
| `history` | `type`, `chats`, `messages`, `progress?` | A history batch was delivered (its `contact` and `message` events came first). `type` is WhatsApp's: `INITIAL_BOOTSTRAP`, `RECENT`, `PUSH_NAME`, `ON_DEMAND`, … |

`disconnected.reason`:

| reason | loggedOut | reconnecting | meaning |
| --- | --- | --- | --- |
| `network` | false | true | A temporary drop. The program tries again on its own, waiting 2 s × the number of failures, up to 60 s. `connected` comes when it's back. |
| `logged_out` | true | false | WhatsApp ended the link (removed from the phone, or 401/403/406). Local deletion may still be in progress. A new pairing is required. Also sent after a successful `logout` request (`detail: "requested"`). |
| `replaced` | false | false | Another program opened the same link (WhatsApp's stream error 440). The keys stay. |
| `temp_banned` | false | false | WhatsApp blocked the number for a while (`expiresInSec`). |
| `client_outdated` | false | false | WhatsApp says this build is too old. Update whatsmeow. |
| `connect_failed` | false | false | The connection couldn't be made, or WhatsApp refused it. `detail` says why. |
| `qr_timeout` | false | false | No one scanned (or typed the code) before the codes ran out. |
| `pair_failed` | false | false | Linking failed: WhatsApp refused the phone number, or the phone sent an error. |
| `requested` | false | false | After a `disconnect` request. |

After any reason except `network`, the program stays disconnected until the next `connect`.

### `message`

Something a person reads: one-to-one chats only, live or from history.

```json
{"event":"message","id":"3EB0…","chat":"5511911112222@s.whatsapp.net","phone":"5511911112222",
 "fromMe":false,"ours":false,"pushName":"Alice","at":1765000000000,"live":true,"offline":true,
 "content":{"type":"image","text":"caption","media":{"kind":"image","mime":"image/jpeg","size":48211,"ref":"…"}},
 "quoted":{"id":"3EB0…","fromMe":true,"sender":"5511900000000","content":{"type":"text","text":"…"}}}
```

- `fromMe`: sent from this number. That includes a person answering on the phone. Messages a
  person sends from the phone (or another linked device) **are reported**, so the core can pause
  agents.
- `ours`: this program sent it (within the last 1000 sends of this process). WhatsApp doesn't echo
  a device's own sends, so this mostly marks history copies.
- `pushName`: the name the sender chose for themselves (absent when `fromMe`).
- `live`: false for history (after linking, or after `request_history`). History never wakes
  anyone.
- `offline`: live, but part of the backlog delivered right after connecting. The flag stays on until
  WhatsApp says the backlog is over, and for no more than 90 s.
- `content.type`: `text | image | video | audio | sticker | document | location | contact | poll`.
  - `text`: the words, or the caption of an image, video or document.
  - `media`: `kind` (`image | video | audio | sticker | document`), `mime`, `fileName?` (only a
    name, never a path, at most 120 characters), `size?` (the size the sender declared, in bytes),
    `seconds?`, `voice?` (a voice note), and `ref`, an opaque string to pass to `download`. Keep
    `ref` with the message: a file can still be downloaded later, even after a restart.
  - `poll`: `name`, `options[]`, `selectableCount`.
  - `location` and `contact` carry no details.
- `quoted`: the message this one answers. Its `content` has no `ref`.
- Messages that aren't for reading (protocol messages, poll votes, unknown kinds) are dropped.
  Wrapped content (disappearing chats, view once, captioned documents) is unwrapped.

### `change`

Something happened to a message that already exists. Only live changes are reported. The
program's own reactions, edits and deletes are not reported, because the core already knows them.

```json
{"event":"change","kind":"reaction","chat":"…","phone":"…","target":"<message id>","fromMe":false,"emoji":"👍","at":…}
```

- `kind: "edit"`: `content` holds the new content.
- `kind: "delete"`: deleted for everyone.
- `kind: "reaction"`: `emoji` (an empty string means the reaction was taken back).
- `fromMe`: done from this number's phone or another device.

### `contact`

```json
{"event":"contact","chat":"…","phone":"…","name":"Saved name","pushName":"Their own name","businessName":"…","lastAt":…}
```

Every field except `chat` is optional, and each event carries only what changed. Sources: the
phone's address book (`name`), profile names (`pushName`), business names, and history
conversations (`name`, `lastAt`). Merge them by `chat`. A saved `name` wins over `pushName`.

## Commands

| cmd | fields | result |
| --- | --- | --- |
| `ping` | — | `{pong: true, version}` |
| `status` | — | `{state, linked, phone?, lid?, pushName?}`. `state` is `disconnected | connecting | pairing | connected`. |
| `connect` | `phone?`, `onlyLinked?` | `{linked, started, state}`. With no link yet: `qr` events follow, or one `pairing_code` when `phone` (the full international number) is given. `onlyLinked: true` (the app starting) clears any residue and stays offline when there is no link (`started: false`). Calling it while already connecting or connected also returns `started: false`. |
| `disconnect` | — | `{}`. Closes the connection and keeps the link. |
| `logout` | — | `{told}`. Unlinks: tells WhatsApp when connected (`told: true`) and erases the keys either way. |
| `shutdown` | — | `{}`. Then the process exits with code 0. |
| `send_text` | `chat`, `text`, `reply?` | `{messageId, at}` |
| `send_file` | `chat`, `path`, `kind`, `mime`, `fileName?`, `caption?`, `voice?`, `reply?` | `{messageId, at}` |
| `send_poll` | `chat`, `name`, `options[]`, `selectableCount` | `{messageId, at}` |
| `react` | `chat`, `target: {id, fromMe}`, `emoji` | `{messageId, at}`. `emoji: ""` takes the reaction back. |
| `edit` | `chat`, `target`, `text` | `{messageId, at}`. Only for this number's own messages (WhatsApp allows about 20 min). |
| `revoke` | `chat`, `target` | `{messageId, at}`. Deletes for everyone. Only for this number's own messages. |
| `mark_read` | `chat`, `ids[]` | `{}`. Up to 200 ids. Only mark what the other person wrote. |
| `presence` | `chat`, `state` | `{}`. `state` is `composing`, `recording` or `paused`. |
| `download` | `ref`, `path`, `maxBytes?` | `{path, size, mime}` |
| `request_history` | `chat`, `before: {id, fromMe, at}`, `count?` | `{}`. Asks the phone for up to 50 messages older than `before`. They arrive later as `message` events with `live: false`, followed by a `history` event of type `ON_DEMAND`. |
| `check_phone` | `phone` | `{exists, chat?, phone?}`. Whether the number is on WhatsApp, and its chat id. |
| `contacts` | — | `{contacts: [{chat, phone?, name?, pushName?, businessName?}]}`. Read from PostgreSQL, even when disconnected from WhatsApp. |
| `contact` | `chat` | `{contact: {…} | null}` |

Details:

- `reply` is `{id, fromMe, text}`. `text` is the line shown inside the quote. If it's empty, the
  quote shows `…`.
- `send_file`: `path` must be absolute. The file must be non-empty and at most 100 MB (the core
  enforces its own, lower, limit). `kind` is `image | video | audio | document`. An audio whose
  mime contains `ogg` or `opus` goes as a voice note (`audio/ogg; codecs=opus`) unless
  `voice: false`. Documents use `fileName`, or else the path's base name. `caption` is ignored for
  audio.
- `send_poll`: the question is required, with 2 to 12 different options. `selectableCount` is
  clamped to between 1 and the number of options.
- Sends time out after 60 s (the upload of a file gets 120 s of its own). A send that left
  without a confirmation answers `unconfirmed` with its `messageId`.
- `download`: `path` must be absolute. The file is written to `path + ".part"` with mode 0600 and
  renamed only when it is whole. If the declared size is over `maxBytes`, nothing is downloaded.
  The declared size is the sender's word, so `maxBytes` also holds while the bytes are written:
  past it the download stops and the part file is deleted (`too_large`). Errors never include the library's
  text, which can hold the file's signed address. Old media that WhatsApp has deleted answers
  `media_expired`. The program doesn't ask the phone to upload it again.
- `presence`: on every connect the program announces itself as "unavailable". It never announces
  "available", because that would stop the phone's own notifications. `presence` only sets typing
  or recording in one chat.
