# The desktop app as a server client

The Electron app, PopOS, is a client of PopOS servers. It runs no agents, no core, no database and no workspaces on the
computer. Its window shows a connection page. A paired server's own page opens over that page, in a view with its own
session.

## What starts

`src/main/index.ts` is the whole entry. At launch it:

1. Opens the window on `popos://desktop/connect`. The page comes from `src/main/connect-page.ts`, is served by the
   app's own protocol handler with a strict Content Security Policy, and gets only `src/preload/connect.ts`.
2. Restores the paired servers from `servers.json` (`src/main/servers.ts`). The server that was on screen at the last
   quit comes back on screen. The others load off screen, so their notifications arrive.
3. Starts the tray and the menu. The app checks for updates only with an explicit `TUCANO_UPDATE_URL`.

It never opens or creates `tucano.db`, `workspaces.json` or a workspace folder. It forks no utility process, starts no
phone link, writes no install file and lends the computer to no server. When the data folder still holds a
`tucano.db` from an earlier local install, the page says that the data stays where it is. Nothing reads it.

## Its own identity

`config/identity.json` holds what the system tells the app apart by, and it does not change with the product's name
([ADR 0003](adr/0003-marca-e-identidade.md)):

| | PopOS | The original Tucano |
|---|---|---|
| App id | `br.com.popcode.popos.desktop` | `dev.tucano.app` |
| Data folder (macOS: `~/Library/Application Support`, Linux: `~/.config`, Windows: `%APPDATA%`) | `PopOS` | `Tucano` |
| Keychain entry | `PopOS Safe Storage` | `Tucano Safe Storage` |
| Links the system hands over | `popos://` | `tucano://` |
| Executable (Linux, packages) | `popos`, `/opt/PopOS` | `tucano`, `/opt/Tucano` |

So both can be installed and open on the same computer. The lock that keeps one copy open goes by the data folder, so
each app has its own. A new PopOS over an older one with the same id keeps its servers. On a Mac, the keychain also ties
the entry to who signed the app: a build signed by someone else asks for permission the first time it reads it.

From the code (`npm run dev`), the data folder is `PopOS Dev`, and the app doesn't take links from the system.

## Packages

The macOS, Linux and Windows installers omit the [server-side WhatsApp connector](postgres-whatsapp.md).
Release jobs skip the Go build, and Electron excludes binaries left in `build/whatsapp` by earlier tests.
The server keeps device sessions in PostgreSQL. A desktop never needs the session database login.

## Signing in

The page asks for an email, then for the 6-digit code the server sends ([ADR 0013](adr/0013-entrada-por-e-mail.md)). Someone whose
email has an invite waiting reads who invited them and as what, says their name and is in. If that invite changes before
they answer, the page shows the new one and asks again. Someone who already has a connected server skips all of it: the
last one opens.

`src/main/door.ts` keeps the state and `src/main/server-door.ts` talks to the server, with a 15-second limit and no
redirects. The page draws what they send and gives back what was typed. It never sees the key or the secret of the
request. Before asking for a code, main checks that this computer can seal the key.

If the person is disconnected, the server's page asks for the email inside the app's window. Main seals the new key it
gets there, so the next launch opens signed in.

### The server's address

Main takes the first of these that has one:

1. `desktop.json` in the data folder: `{ "server": "https://popos.example.com" }`. For whoever installs the app on a
   company's computers.
2. `POPOS_SERVER` when the app is built: `POPOS_SERVER=https://popos.example.com npm run build`.
3. `server` in `config/product.json`, empty in this repository.

With none, the page asks for the address and checks that a PopOS answers there. **Use another address** is always one
click away. Only https is accepted, or http on loopback. A wrong address stops the build, and one in `desktop.json` is
ignored.

## Pairing

A pairing link is either `popos://connect?url=<origin>&code=<code>` or the browser link `https://<host>/?code=<code>`.
A `tucano://connect` link, from an older server or a phone's QR code, still works when pasted. The system hands those to
the Tucano app, never to this one.
`parsePairing` (`src/shared/servers.ts`) accepts https, or http on loopback only, and no address with a folder: the app
keeps the host alone, and the root there may be another system. The person pastes the link on the
connection page, or the system hands it over (`open-url`, or an argument on Windows and Linux).

An invite's link works too: `https://<host>/?invite=<code>` pasted, or `popos://connect?url=<origin>&invite=<code>`, which
the invite's page offers as **Open in the app**. After the same dialog, the app asks for the name on its own page. Only
then is the invite spent.

1. Main shows its own dialog with the server's address. Nothing is spent before the person confirms.
2. `redeemCode` (`src/main/redeem.ts`) posts the code to `<origin>/pair` and gets a device key back. A used, expired or
   rate-limited code returns `used`, and the page shows why.
3. The key is sealed with `safeStorage`. When the system's store is unavailable (or Linux's `basic_text`), nothing is
   saved and the app says so.
4. The key becomes the `tucano` cookie (`httpOnly`, `sameSite: lax`, `secure` on https) in the server's own partition
   `persist:server-<id>`. It never appears in an address or in a log.

## Connecting a service

A [service's sign-in page](postgres-connectors.md#connect-a-service) opens in the system's browser, where the person's
passwords are. That browser may not be signed in to the server, and this app is. The page it comes back to then has a
`popos://sign-in-return?url=<origin>&state=<state>&code=<code>` link (`src/shared/sign-in-return.ts`).

1. `parseSignInReturn` reads the link strictly. Any web page can have the system open one.
2. The app looks for a server it already has at exactly that address. Without one, it sends nothing and says so.
3. `finishSignIn` (`src/main/finish-sign-in.ts`) asks that server for `/connectors/callback` with this computer's key.
   The server takes the state once, and only from the person who started. Asked again in the next 10 minutes, it tells
   that person that the service is connected.
4. Once the server confirms, its page comes on screen with the new connector. When it refuses, or its answer settles
   nothing, the app shows a dialog and leaves the screen as it was.

The link gives access to nothing by itself. Another program that got it has no key, and the code works only with what
the server kept when the sign-in started. An app from before this link says that it isn't a connection link: update it.

## Isolation

- The connection page reaches main through six calls: `servers:list` (no tokens), `connect:pair`, `connect:door`,
  `servers:open`, `servers:local` and `connect:forget`. Main checks that each call comes from the window's main frame at exactly
  `popos://desktop/connect`.
- A server's page gets `src/preload/server.ts` only: notifications, update state, the list of servers, moving to
  another server, and saying how this one shows among them (`server:face`: its workspace's name and picture). Every
  connected server's page gets the others' addresses, names and pictures. Main takes a name of up to 80 characters and
  an inline image of up to 32,000, never an image's address, tells the other pages at most four times a
  second, and keeps them in memory only. The page never gets
  the connection page's bridge. Its session grants notifications, clipboard writes, the microphone, full screen,
  the camera and the screen the person picks, and nothing else.
- The camera goes only to the page itself, loaded from the server's own address (`/`) in the window's main frame: never
  to a frame inside it, an agent's page or a file (`src/shared/server-media.ts`). Those two always open in a window of
  their own. The first time, the app asks the person in a dialog of its own, with the server's address, whether that
  server may use it. A yes is kept in `servers.json` until the server is
  forgotten or paired again. A no isn't kept: the next time the person turns the camera on, the app asks again. Until
  they click or type in that page, it is refused without asking. Only one question is open at a time. A server that
  isn't on screen, or whose window is hidden, neither asks nor gets the camera, even one that already may. A camera
  already on stays on, also with another server on screen or the window hidden. On a Mac the system then asks for the app as a whole, for the microphone too, and a refusal there
  reaches the page as one (`src/main/server-media.ts`).
- The screen goes only to the same page, and only when the person picks it, each time (`src/main/server-screen.ts`).
  The app shows the screens and windows in a window of its own, without a script (`src/main/screen-picker.ts`). The page
  gets what was picked, never the list, a window's title or its picture, and never the computer's sound. A server out of
  sight can't bring that window up, there is only one, and once they cancel it a page has to be clicked or typed in to
  bring it up again. A click or a key in the first 0.7 s after it comes up picks nothing: it was meant for something
  else. When what they picked can't be shown, the app says so. On Linux with Wayland the system's own window asks first, and the app's then shows what was picked
  there. A Mac that doesn't let the app see the screen gets a message with a way to the system's settings, and the app has to open again after it is allowed.
- What was picked doesn't go to the page itself (`src/main/screen-share.ts`). The app shows it in a window of its own
  that nobody sees, and the page gets that window, once the sign below is in sight. If the sign doesn't come in ten
  seconds, nothing is shared and the app says so. While the page takes it, or any copy of it, a small window over all
  others, another app that fills the screen included, says at which server it is shared and has a button that stops it.
  That button, the system's own, the shared window closing and the app's window closing all end every copy. So does the
  sign crashing or going out of sight, as when a Mac's app is hidden. Hiding or minimizing the app's window alone
  doesn't: it covers what the person wants to show. There is one share at a time over all servers.
- Chromium has an older way to capture the screen that brings up no choice, and Electron asks for it in the same words.
  A page that uses it is closed before it gets anything, and the log says so.
- Closing the app's window during a call turns the camera off, and the voice goes on (`src/main/camera-off.ts`). The app
  tells the pages, and half a second later ends the process in which Chromium has the camera, so it is off whatever a
  page does, and any copy it kept ends. Chromium starts that process again by itself, so the app ends it over and over:
  every 50 to 150 ms for three seconds, and then every 5 to 15 seconds, for as long as there is no window, and five
  more times in the first half second of the next one. No page was measured sending a picture later than 0.6 seconds after the app was told to close the window, which is up to 0.51 seconds after
  the window was gone (with Chromium's test camera, on a Mac and on Linux). When the window opens again the camera is still off, and a page gets it only after the
  person clicks or types there. A page opened again comes back to its call with the camera on only if the app says
  that the window didn't close since that server last got the camera. Where no page has had the camera since the app opened, nothing is ended. Because that
  process may end while a page asks which cameras there are, the app has Chromium keep no list of them.
- Closing the window with the preview of a call open turns the microphone off too: nobody is in a call yet.
- The app draws a 40 px bar over a server's page, with the server's address and the way back. On a Mac, a page whose
  workspace menu is on screen (`server:own`) fills the window, and the window's buttons go in its header. A page that doesn't send `server:face` is from an older
  server, without a way to the connection page of its own, and keeps the bar. The address is
  then in that menu, or in the rail with more than one server, drawn by the page. The bar comes
  back when the menu goes or the page doesn't load. On Windows and Linux the bar always stays.
- Lending the computer to a server (`server:lend`, `servers:node`) has no handler. A `node` flag saved by an earlier
  version stays in `servers.json` and is never used.

## Reconnecting, switching and disconnecting

- A page that fails to load, hangs for 15 seconds or gets a 5xx answer shows a reconnecting page and tries again after
  1, 2, 3, 5, 8, 13 and 20 seconds, then every 30 seconds. Waking the computer, unlocking it or focusing the app tries
  at once.
- The bar's **Servers** button (without the bar, **Connect to a server** in the page's workspace menu), the menu's
  **Servers** submenu and the tray switch between servers or go back to the
  connection page.
- With more than one server, the page's rail has them at its top, each by its workspace's picture or its initial, and
  **+** to add another. The workspace menu then lists none. The simple look (Leve) has no rail and keeps them in the
  menu, as does a page in an app from before `server:face`.
- **Forget** asks first, then removes the server's view, clears its partition (cookies and storage) and deletes its
  entry. Before that it ends this computer's key on the server (`src/main/sign-out.ts`,
  [`POST /sign-out`](postgres-devices.md#signing-out-the-device-you-are-on)). When the server doesn't confirm that in 5
  seconds, or is older than that address, the app forgets it all the same and says that the key may still work there,
  until the person disconnects this computer in the list of their devices.
- A key that came ready-made in a link (`popos://connect?url=…&token=…`) may be on other devices too: forgetting the
  server leaves it working there, and the question says so.

## Tests

- `test/desktop-packaging.test.ts` checks the release scripts and electron-builder's file filters on each target.
- `test/desktop-client-page.test.ts` runs the connection page's script against a stand-in bridge.
- `test/door.test.ts` runs the way in against a stand-in server, and `test/desktop-door-page.test.ts` its page.
- `test/postgres-email-desktop.test.ts` drives the built app against the built server, PostgreSQL and a stand-in SMTP
  server: by email, by an invite's link and signing in again. It needs a screen, so CI skips it.
- `test/sign-in-return.test.ts` checks the link of a service's sign-in and what the app does with one.
- `test/postgres-connector-desktop.test.ts` connects a service from the built app, through a browser no one is signed
  in on. It needs a screen, so CI skips it.
- `test/server-media.test.ts` checks who gets the camera and the screen, when the app asks and when it turns the camera off.
  `test/postgres-calls-desktop.test.ts` has a call between the built app and a browser, over a real LiveKit, with
  Chromium's fake devices and a real window shared. It needs a screen that is on and unlocked, and a Mac has to let the
  program that runs it see the screen. CI skips it.
- `test/screen-share.test.ts` checks what ends a shared screen, and `test/screen-share-desktop.test.ts` checks in a real
  Electron that the sign stays while a page keeps any copy of it, and on a Mac over another app that fills the screen. It
  needs the same as the call above, and CI skips it. Run one at a time: that other app takes the screen from both.
- `test/desktop-client.e2e.mjs` drives the built app with Playwright against a stand-in server on `127.0.0.1`, in a
  temporary data folder, with `--use-mock-keychain` so the system's keychain is not touched. It covers start-up without
  a core, pairing and the spent code, the bar, isolation, the sealed key, reconnecting, restart, forgetting, the logs
  and the earlier local data.

```bash
npm run build
node test/desktop-client.e2e.mjs
```

## Measuring the desktop

Run `NODE_OPTIONS=--no-experimental-sqlite npm run build` with Node 24. On a visible desktop, run
`node scripts/bench-desktop.mjs 7` and `node scripts/bench-interactions.mjs`. To compare two builds,
append the path to a second built checkout to each command. Both builds must support server pairing.
On Linux use a disposable unlocked Secret Service keyring as in the desktop performance workflow.

Each revision pairs a temporary profile with a loopback server using sample messages. A warm-up precedes
the measurements. The benchmark measures launch, channel switches, loading older messages, mounted rows,
send time, streaming delay and frame intervals. Sends go through the HTTP and event stream bridge.
Streaming events enter the renderer directly. The server supplies fixed replies and uses no database.
Use the [opening proof](postgres-opening.md) to measure queries against PostgreSQL.

## Capturing the chat

On a visible desktop, run `npm run build` and then `node scripts/screens.mjs server-chat`. On Linux,
use a disposable, unlocked Secret Service keyring as in the [benchmark](#measuring-the-desktop).
The screenshot uses the same HTTP and event stream bridge. A temporary Electron profile pairs with
a sample server on loopback that serves fixed messages without a database.

For the former local desktop's 43 screenshot scripts, `e2e-kill-restart.mjs`, `e2e-connector-icon-paste.mjs`
and `seed-no-limit.mjs`, see `scripts/` at `b77583c7`, the last revision before the switch to a server client.
`screens-toast-skin.mjs` and `screens-steer-field-width.mjs` still run independently in Chromium.

## Limits

- Scripts such as `scripts/qa-background.mjs` that launch `electron .` to drive the local core now get the
  client. Vitest suites import `src/core` from source to exercise the core directly.
- The modules of the former local desktop (`workspaces.ts`, `browser.ts`, `home-link.ts`, `home-phone-net.ts`, `self-signed.ts`,
  `migrate.ts`, `omarchy.ts`, `image-bytes.ts`, `local-file.ts`, `background-qa.ts`, `notification-batch.ts`) and
  `src/preload/index.ts` stay as source for their tests. The entry no longer imports them.
- The old desktop no longer issues device keys. The PostgreSQL server handles phone and desktop pairing at
  `POST /pair`. The HTTPS transport tests use a fake core. The server tests check key revocation and open streams.
- Pairing again with a server already in the list replaces its key here. The earlier key stays on the server's list of
  devices until its person disconnects it.
