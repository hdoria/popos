# Your devices on PostgreSQL

On an installation whose data is in PostgreSQL, each person sees where they are signed in and can disconnect any of
those devices, as the SQLite core allows (`myDevices`, `removeDevice`). The list is on the people page
(`PeopleRoles.tsx`, card "Your devices"), which reuses the Settings list (`MyDevices` in `People.tsx`).

## What a device is

A device is one key of its person (`person_keys`): a browser that accepted an invite, the owner's first browser, or a
phone or browser a pairing code signed in. The database keeps only the key's hash.

The page never sees the key or the hash. Each device has an id derived from its hash (`deviceIdFromHash` in
`src/core/postgres/devices.ts`): `d_` and 43 base64url characters. The id stays the same across restarts. A device id signs no one in.

The SQLite core uses the hash itself as the device id. PostgreSQL does not.

## Rules

- A person lists only their own devices, newest first. The device the page signed in with has `current: true`.
- A person disconnects only their own devices. Another person's device id, an unknown id, or a device that is
  already disconnected all get the same answer: "That device was already disconnected." Nothing in that answer says
  whether the device exists.
- A person removed from the installation has no devices to list or to disconnect.
- A person may disconnect the device they are on. The page asks for confirmation first.
- A disconnected device leaves the page's list at once, even if the read that follows is lost. When the answer to the
  removal itself is lost, the page reads the list again: only the server knows whether the device is out.
- On the people page, a second click on a device that is on its way out asks the server nothing more. Its button works
  again when the person doesn't confirm, and when the removal fails or the network loses it. The other devices' buttons
  keep working.
- When a device is disconnected here, the page says which one, unless it is the device the page is on. When a row that
  has the focus leaves the list, the focus goes to the next device's row, or the one before, or the text above the list.
  None of them is a button, so an Enter pressed again disconnects nothing. The Leve does the same (`use-row-focus.ts`).

## What disconnecting does

1. One transaction: the person row is held (`FOR SHARE`), the key moves from `person_keys` to `revoked_keys` (hash,
   person, time), and the transaction commits. Two removals of the same device at the same time: one succeeds, the
   other gets "already disconnected".
2. From the commit on, the key cannot sign in.
3. After the commit, the server ends that device's open lines (`PostgresChatPages.closeDevice`): the
   event stream (`/events`) and its calls (`/rpc`, `/viewing`). A disconnected line gets no more events. The answer
   to the removal goes out first, also when the page disconnected its own device. Requests from that device that
   signed in just before the commit get 401.

What the device was told of [while the app is closed](postgres-push.md) ends in the same transaction: its row in
`push_devices` goes with the key.

The person's other devices and other people's devices are not affected.

## Signing out the device you are on

`POST /sign-out` (`src/server/sign-out.ts`) disconnects the device whose key the request carries, the same way. The
desktop app calls it when its person [forgets the server](desktop-client.md#reconnecting-switching-and-disconnecting).

- It takes no parameters, so it can never end another device.
- `204`: the key signs no one in any more, also when another request ended it first. `401`: no such key worked here. Both
  carry the header `x-key-ended`, and the app trusts only that: what stands in front of a server, such as a network's own
  sign-in page, can answer any address with any status.
- `403` for another origin's page and `405` for another method: the key still works. `503` while the database fails: it
  may still work.
- The browser that signed in by email with this key stops being a known one, since the app clears all it kept.

## A device whose key is changed

A server that [moves into a folder](server.md#reaching-it) of its address changes the key of each browser that signed in
at the root (`src/server/folder-key.ts`). In a folder the key's cookie is `tucano-folder`, and at the root it is `tucano`
(`src/server/key-cookie.ts`), which is how the server tells one from the other. The three requests of one opening do it:

1. The page puts the key in a cookie of the folder with a name for the way, `tucano-moving`. Nothing changes in the
   database. A page that arrives late, after another tab went through all this, finds the folder's cookie as it was.
2. The page's bridge (`/tucano-web.js`) finds the key under the root's name still, so it is kept at the root too. The browser
   gets a new one: `renewKey` (`src/core/postgres/device-keys.ts`) writes it with the label and the date of the old
   one, and what the device is told of and the browser it is go with it. The new key is made from the old one and the
   server's own, so two tabs get the same.
3. The events bring the new key and the old one. The old one is disconnected as above, and its cookie goes.

Both keys work between the last two steps, so an answer lost on the way signs nobody out. A new key that was disconnected
is not brought back by the old one, which ends as the browser next opens the page. A key that was only ever in the
folder isn't changed: it gets the cookie's new name, and goes on in every browser that has it.

## Integration contract

- Sign-in: `PostgresChatPages.handle(req, res, url, person, device?)` takes the device id from the request's key:
  `deviceIdOf(cookieKey(req))`. Without it, nothing is marked `current` and `closeDevice` cannot find that page's
  lines (the key is still refused at the next sign-in).
- Signed-out page: `PostgresPeople.removedKey(key)` recognizes removed people and disconnected devices. The page explains how to pair again. This does not count as a failed guess.
- Methods: `servePeople` registers `myDevices` and `removeDevice` (`src/server/postgres-devices.ts`). The page offers
  the card only while the server lists both in `postgres.methods`.
- Migration `0024_revoked_keys.sql` adds `revoked_keys`. `schema.ts` describes it as `revokedKeys`.

## Limits

- A single server holds the event streams for the installation. See [the instance lock](server.md#one-server-per-installation).
- Other pages of the same person don't hear of the removal. Their list updates the next time it is read.

## Tests

- `test/pair.test.ts` covers the one-time code file, expiry, device labels and link formats. It runs without a database.
- `test/postgres-pair-link.test.ts` connects the pairing handlers to PostgreSQL on a loopback HTTP server.
  It covers previews, the browser form, phone and desktop requests, and two devices with three event streams.
  Removing one device closes both of its streams and leaves the other device signed in.
  The prefetch header check also runs without Docker.
- `test/postgres-devices-web.test.ts`: ids, isolation and line closing through the web server, without a database.
- `test/postgres-devices.test.ts` checks sign-in, device ownership and revocation on PostgreSQL (`POSTGRES_PROOF=1`).
- `test/postgres-devices-ui.test.tsx`: the card on the people page, and where the focus goes when a device leaves.
- `test/people-cards-retry-ui.test.tsx` and `test/leve-devices-retry-ui.test.tsx`: the list when an answer is lost, on the
  people page and in the Leve. The second also covers the focus in the Leve.
- `test/folder-key.test.ts`: the change of key, with a browser's cookies and without a database.
  `test/postgres-folder-key.test.ts` checks the database's side on PostgreSQL, and `test/postgres-web-server.test.ts`
  moves a whole server.
- `test/server-sign-out.test.ts`, `test/sign-out.test.ts`, `test/servers-forget.test.ts` and
  `test/servers-given-key.test.ts`: `POST /sign-out` and the desktop app's side of it, without a database.
  `test/postgres-web-server.test.ts` runs both together on PostgreSQL.
