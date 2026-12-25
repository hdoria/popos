# Screenshot stories

Use Node 24 on a visible desktop. On Linux, use a disposable unlocked Secret Service keyring
as in the [desktop performance workflow](../.github/workflows/desktop-performance.yml).

```sh
npm run build
node scripts/screens.mjs server-chat
```

The client pairs a temporary Electron profile with a server on loopback. The server uses the
benchmark's HTTP and event stream bridge and serves two channels of fixed messages. The story
opens each channel, waits for the formatted agent reply and records its size. It writes
`planning.png`, `releases.png` and `frames.json` to `frames/server-chat/after/`.
The client closes and removes the temporary profile when the capture ends, including on failure.

This checks how the paired desktop draws sample replies. The [PostgreSQL proof](postgres-proof.md)
covers real storage, access and delivery.

`node scripts/screens.mjs teams` draws the [team screens](postgres-teams.md#telas). Its fake server applies
each change to its own lists, so the story also creates a team, adds a person and removes them.

`node scripts/screens.mjs team-board` draws [a team's board](postgres-team-board.md#on-the-page) in both themes and on a phone:
the columns, an open card with its comments, a change someone else made meanwhile, the window that edits the columns
and a comment deleted while its author changes it.

`node scripts/screens.mjs suspension` draws the [suspended accounts](postgres-suspension.md#rpc-e-tela): the list, the
confirmation, the new link and the history, in both themes and on a narrow window.

`node scripts/screens.mjs looks` draws the [colors and landscapes](postgres-administration.md) in both themes, the
choice in People and roles, the workspace's menu, the notifications and the drawer of a narrow window.

## Compare builds

Run the same story from the same checkout against two builds that support server pairing.
Pass a built checkout directory to `--app`. Each build needs its own dependencies and renderer.

```sh
node scripts/screens.mjs server-chat --app ../earlier --size 1280x900 --tag before
node scripts/screens.mjs server-chat --size 1280x900 --tag after
```

Use `--out <directory>` to change the output folder. The manifest includes the story path,
the harness hash, the selected app path, the requested viewport and each measured element's selector,
computed styles and bounding box. Its commit and dirty flag describe the checkout running the story.
Record the other build's revision separately. Share the images and check local paths in the
manifest before publishing it.

## Add a story

Create `scripts/screens-<area>.mjs` and import the helpers from `./screens/lib.mjs`.
See [server-chat](../scripts/screens-server-chat.mjs) for a complete example.

- Export the viewport as `size`. A command-line size takes precedence.
- In the default async function, pass the sample channels, messages and supported calls to
  `withApp`. Its callback receives the paired page. Use fictional data and keep calls local.
  Pass `opening` to replace the people or agents the client opens with, and `prefs` for its language or theme.
- Wait for visible content with `until`. Use `shot` for the image and `measure` for the elements.
  Ask for the computed properties that answer the question, such as line height or overflow.
  The helper already records opacity, visibility and display.
- Call `writeFrames` with the output directory and measured rows. Include the frame for each row.
  A missing required selector, a failed assertion or an unexpected page error fails the run.

## Earlier captures

`steer-field-width` and `toast-skin` still use Chromium with the app's stylesheet.
The other 43 earlier stories used the local desktop. Their scripts and original instructions
remain together at `b77583c7`. The server chat story covers only the two channels described above.
