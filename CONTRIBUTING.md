# Contributing to Tucano

Thanks for wanting to help. Tucano is a small codebase on purpose: an Electron app, a core process with SQLite, and the coding-agent CLIs people already use. This guide gets you from clone to pull request.

Development talk happens in `#contributing` on our [Discord](https://discord.gg/uQp4x7wUgT): a good place for quick questions or when you get stuck. Anything bigger than a fix still starts as an issue (see below).

## Setup

You need macOS on Apple silicon or Linux (x64 or ARM64), Node 24 or later, and at least one harness signed in (`claude auth login` is the quickest). Windows 10/11 works too, with Git for Windows installed: see [docs/windows.md](docs/windows.md).

For Arch Linux or CachyOS with Niri, see the [validation guide](docs/arch-linux.md), including the checks still needed for desktop integration.

```bash
git clone https://github.com/eduwxyz/tucano.git
cd tucano
npm install
npm run dev
```

`npm run dev` opens the app with hot reload, on its own data folder (`~/Library/Application Support/PopOS Dev`, or `%APPDATA%\PopOS Dev` on Windows), so it never touches the installed app.

Handy environment variables:

| Variable | What it does |
|---|---|
| `TUCANO_DATA=<dir>` | Use another data folder (a fresh install, a copy to test against) |
| `TUCANO_FAKE_ENGINES=1` | Agents answer with a scripted fake engine: no subscription, no tokens. Comes with a sample team |
| `TUCANO_SEED=0` | With fake engines, start empty instead of with the sample team |
| `TUCANO_LOCALE=en-US` | The system language a new install starts in |

To try connectors without any account, add the demo server in **Connectors → Add → Local → "Fill in with the demo server"** (`scripts/demo-mcp-server.mjs`, a local task list).

## Checks

```bash
npm run verify
```

It runs the coding standard, the messages of your commits, the tests and the build, and stops at the first one that fails. It must pass. GitHub runs the same checks on Linux and Windows for every pull request, and on macOS too after the merge.

Each test gets 60 seconds here instead of 5, because on a busy computer slow tests ran out of time with nothing wrong in them. A few tests measure time themselves and can still fail there: run the file alone before you look for a bug.

It compares your branch with your local `origin/main`, so run `git fetch` first. It leaves out two checks that GitHub runs: if you change `native/whatsapp`, run `go vet ./... && go test ./...` there, and if you change the PostgreSQL server, run the [PostgreSQL proof](docs/postgres-proof.md).

Tests cover the core: the CLI stream parsers (with recorded outputs), context building, runs, limits, governance, routines, memory, the migration from the old name. A change in the core comes with a test.

For UI changes, attach a screenshot of the affected screen to the pull request. For desktop chat, run `npm run build` and then `node scripts/screens.mjs server-chat`. This pairs a temporary Electron profile with a [loopback server](docs/desktop-client.md#capturing-the-chat) that serves fixed messages without a database. On Linux, use a disposable, unlocked Secret Service keyring.

## Coding standard

New code follows the house standard, checked by tools: [oxlint](https://oxc.rs/docs/guide/usage/linter) and [oxfmt](https://oxc.rs/docs/guide/usage/formatter) with the [Ultracite](https://www.ultracite.ai/) presets for TypeScript, React and Vitest, including the rules that read types. The format is the preset with no option changed. The rules this project sets are in `oxlint.config.ts`, each with its reason. Two of the conventions below are rules of the project's own, in `scripts/standard/house-rules.ts`: `house/no-module-level-text` and `house/no-direct-shell`, both checked in `src/`.

```bash
npm run standard:check   # format, lint, baselines and types, as CI checks them
npm run format           # formats every file that is not listed as legacy
```

`npm ci` also installs the git hooks (`lefthook.yml`). They check the format, the code and the message of each commit and change nothing (`npm run format` does), and they need `node_modules`, so run `npm ci` in every new worktree. After `npm ci --ignore-scripts`, install them with `npx lefthook install`.

Most of the code is older than the standard. Two files record that, and they only shrink:

- `oxlint-suppressions.json` holds how many findings of each rule each file had. A new finding fails, in a new file or an old one. When you fix some, `npx oxlint --prune-suppressions` takes them out, and the hook does it for you.
- `oxfmt-legacy.json` lists the files that keep their old format, so a merge from Tucano doesn't conflict on every line. When you edit one, keep its style. To adopt the format, take the file off the list and run `npm run format` in a commit of its own. Do it for files Tucano doesn't have.

Never add an entry to pass a check, even when oxlint suggests `--suppress-all`: change the code. Don't run `oxlint --fix` or `ultracite fix` on an old file: they rewrite all of it, and some fixes break the code. If a rule is wrong for a case, disable it on that line with the reason, and say so in the pull request.

What else can happen to these files:

- **You rename a legacy file:** change its name in both.
- **You delete one:** take its line out of `oxfmt-legacy.json` and run `npx oxlint --prune-suppressions`.
- **They conflict in a merge:** take the version from `main`, make your own renames and removals again, then prune.
- **The lint fails on `main` with "suppressions that do not occur anymore":** two pull requests fixed findings in the same file. Prune in a pull request of its own.

A merge from upstream brings code written elsewhere. Label that pull request `upstream`, which lets the baselines grow (run the `Coding standard` job again if you add the label later), run `npx oxlint --suppress-all`, and add its new files that don't pass `npm run format:check` to `oxfmt-legacy.json`.

## How the code is laid out

```
src/
  main/       Electron main process: the window, notifications, the agents' browsers, the system's vault, the tray (Linux, Windows)
  core/       Utility process: SQLite, harnesses, runs, the MCP gateway, connectors, memory, routines
              (platform.ts holds what differs between macOS and Linux: ask it, don't check the platform)
  renderer/   React UI, talking to the core over a MessagePort
  shared/     Types, the RPC contract and the language helper, used by all three
test/         Vitest, for the core
scripts/      Build, release, screenshots, the demo MCP server
docs/         The original design spec (in Portuguese), images
site/         The website
```

No agent work runs in the window or the main process: everything goes through the core, and the core only gives a harness the tools of the agent it is running, through a per-turn MCP URL.

## Conventions

- **Language.** Code, comments, commit messages and pull requests are in English. The app's text lives in the catalogs in `locales/` (one JSON file per language, English the source, Portuguese and English always complete): write `L('ui.pages.save')` or `L('ui.board.askedByName', { name })` from `src/shared/lang.ts`, and add the id to `locales/en.json` and `locales/pt.json`. `locales/README.md` has the format and how to add a language; `npm run i18n:migrate` turns a branch's leftover `L('Português', 'English')` calls into catalog entries, and `npm run i18n:check` checks ids, values and both catalogs. Don't call `L()` in module-level constants (they're evaluated before the language is known): call it where the text is used (`house/no-module-level-text`).
- **Text a model reads.** The same rule covers what an *agent* is given: tool descriptions and the arguments it is told to type, prompts, the curator's and the review's instructions, the guide index it carries on every message, the ids a link is built from. A model-facing string that exists in one language only is a leak, and it does not stay one: an agent in an English workspace quotes Portuguese labels into wiki pages, skills and replies. Write it through `L()`, or give it an id that has no language at all (`#abrir/connectors`, not `#abrir/conectores`; a Portuguese id stays as an alias so old messages keep working). `test/model-facing-language.test.ts` fails on a Portuguese-only string in the prompt, the guide index and the tool prose. Two things are deliberately still open and named in that test: the guide's page bodies are Portuguese (a page's title and summary are translated in `src/core/guide-i18n.ts`) and the tool argument names the agents emit are Portuguese.
- **What every model call carries.** The system prompt, the live context and the app's own tools go to the model on every call of every reply, so a sentence added there is paid for many times over. `test/context-budget.test.ts` measures them from a real run, per language and per kind of agent, against the ceilings in `test/context-budget.json`: growing past one fails until the ceiling is raised in the same pull request (say why in its description), and shrinking well under one fails until it comes down, so a saving stays saved. `TUCANO_CONTEXT_BUDGET=update npx vitest run test/context-budget.test.ts` writes the new numbers.
- **Comments** say why, not what, in plain sentences.
- **macOS, Linux and Windows.** What differs between them lives in `src/core/platform.ts` (finding and spawning CLIs, the agents' shell, stopping process trees, terminals, Chrome); the window reads the system from `snapshot.platform`. Use `path.join`/`dirname` for file paths, never `'/'` string handling, and run commands through `spawnable`/`shellCommand` rather than spawning `/bin/bash` or a bare `.cmd` (`house/no-direct-shell`, which `platform.ts` itself is exempt from).
- **Small and direct.** Prefer the simple version that works over infrastructure for cases that don't exist yet. New dependencies need a reason.
- **Commits** are small and focused, with a [Conventional Commits](https://www.conventionalcommits.org/) message in the imperative: `fix(web): keep the draft`, up to 72 characters, with no full stop.

## Pull requests

1. Open an issue first for anything bigger than a fix, so we can agree on the approach.
2. Branch from `main`, keep the change focused, and make sure typecheck and tests pass.
3. Describe what changed and how you checked it.

## Reporting bugs

Open an issue with your system and its version (macOS, or the Linux distribution and desktop), the Tucano version (**About Tucano**), the harness and model involved, and the steps to reproduce. A screenshot of the conversation, with each step expanded, helps a lot.

For security issues, see [SECURITY.md](SECURITY.md) instead of opening a public issue.

## Helping with triage

You can help without writing code: checking whether old issues still happen, asking for missing details, finding duplicates and testing pull requests. [TRIAGE.md](TRIAGE.md) explains what each label means and when to close something.
