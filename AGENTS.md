# PopOS

## Coding standard

Read "Coding standard" in `CONTRIBUTING.md` before writing code. In short:

- **Before you finish:** run `npm run standard:check` and the tests of what you touched, and show the output. Don't claim that something passes without having run it.
- **New files** follow the Ultracite format and rules from the first commit. In a file listed in `oxfmt-legacy.json`, keep the style around your change.
- **Never** loosen a rule, add an entry to `oxlint-suppressions.json` or `oxfmt-legacy.json`, or run `oxlint --suppress-all` to pass a check. Change the code. The one exception is a merge from upstream.
- **Input from outside** (a request, an answer from a service, a file) is `unknown` until validated. No `any`.
- **Every call that leaves the process** (HTTP, database, a command) has a time limit. Retry only what is safe to repeat, and with a limit.
- **Errors** shown to a person or a client never carry a stack, a service's own words or a secret. Logs never carry tokens, passwords, message text or whole request bodies.
- **Rules apart from transport:** routes translate, a function that can be tested without HTTP decides, and the database access checks the person in the same transaction (`docs/adr/0005-nucleo-unico.md`).
- **Tests:** a bug gets a test that fails before the fix. A new operation covers success, invalid input, refused access and a failing dependency.
- **Migrations** that reached `main` are never edited: write a new one.
- **Commits** follow Conventional Commits, one logical change each.

### Where this project differs from the house standard

| House rule | Here | Why |
| --- | --- | --- |
| pnpm | npm | Tucano ships `package-lock.json`, and we merge from it |
| Exact versions of dependencies | `^` ranges with the lockfile, exact for the standard's own tools | Same reason |
| `features/`, `platform/`, `shared/` | `src/core`, `src/server`, `src/renderer`, `src/shared` | Tucano's layout |
| Everything formatted | Files from before the standard keep their format | Merges from Tucano |
| `type-check` and `test:coverage` scripts | `typecheck`, and no coverage threshold yet | Names from Tucano. Coverage has not been measured |

## Agent skills

### Issue tracker

Use the GitHub Issues tracker of this fork via `gh`. See `docs/agents/issue-tracker.md`.

### Triage labels

Use the five standard Matt Pocock triage labels. See `docs/agents/triage-labels.md`.

### Domain docs

Use a single context with `GLOSSARY.md` and `docs/adr/` at the root. See `docs/agents/domain.md`.
