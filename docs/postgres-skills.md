# Team skills on PostgreSQL

Open Knowledge and choose Skills. Owners and administrators can create, edit, archive, reactivate and delete recipes. Members can read active recipes assigned to at least one active agent they can see. A recipe for all agents is visible to every member. An agent [in test](postgres-agents.md#testing-before-the-team-sees-it) uses it only after its release. An archived agent keeps its assignments. An assignment list becomes global only when an administrator saves it empty. [An agent's page](postgres-agents.md#its-channels-and-skills) gives it a skill or takes one away, and never leaves the list empty.

## Creating and editing

The library accepts Markdown recipes with a name and a description of when to use them. A name is unique among active recipes. The server normalizes it to a short slug. To import a file, choose a single UTF-8 file named `SKILL.md` up to 256 KiB. Include the name and description in its frontmatter. Review the confirmation before uploading. Import immediately activates the recipe for **all agents**. Use the form to limit a new recipe to selected agents before sharing it.

The server has no access to a client's local skill folders. It accepts neither linked paths nor archives. The library has no script runner. Agent proposals and terminal discovery are outside this workflow.

Every change to an existing recipe requires the revision the editor saw in `expectedAt`. Editing or restoring saves the previous text in history. Restoring keeps current assignments. If a different active recipe has taken the historical name, the restored recipe keeps its current name. Only administrators and the owner can view older versions. Deletion also deletes those versions.

## Agent access

An agent can request an assigned recipe while answering a person or running a [routine](postgres-routines.md#what-a-run-looks-up). A retry cannot use it. For a channel, the server checks all current readers, including offline members. A recipe limited to selected agents can be used in that channel only when all readers can see the responding agent.

- `list_skills` looks for names and descriptions. An empty query lists up to 16 active matches, with descriptions up to 240 characters.
- `read_skill` accepts an exact normalized name. The result carries the first 12,000 characters and whether the recipe continues. The service can receive the full text of a short recipe.
- Both calls use the same [three-read budget](postgres-agents.md#reading-the-wiki-and-documents) as documents and wiki pages. After a lookup the service can only read more, answer or ask for [a change in a connected service](postgres-connectors.md#approve-a-change). The server checks the current audience, assignment and revision of each returned recipe before another call and again before publishing.

An edit or withdrawal can stop an answer in progress. It cannot recall earlier provider calls or erase a published answer. After a [restore](postgres-restore.md#reviewing-skills) review the archived recipes before making them available again.

## Verification

With Node 24, Docker and Chromium, build the app and run the PostgreSQL checks.

```sh
NODE_OPTIONS=--no-experimental-sqlite npm run build
NODE_OPTIONS=--no-experimental-sqlite POSTGRES_PROOF=1 POSTGRES_WEB_OPENING=1 npx vitest run test/postgres-skill*.test.* test/postgres-agent-knowledge.test.ts test/postgres-restore.test.ts test/postgres-web-chat-ui.test.ts --maxWorkers=2
```
