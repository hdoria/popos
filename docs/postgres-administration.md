# Administering people, roles and invites on PostgreSQL

This page is part of the [PostgreSQL proof](postgres-proof.md). It describes custom roles, what every member holds, and how people and invites are administered when an installation's data lives in PostgreSQL. `PostgresAdministration` in `src/core/postgres/administration.ts` holds the rules.

The web server calls `PostgresAdministration` through `src/server/postgres-people.ts`. For `peopleAndRoles`, the server identifies the reader from the session. The page sends no person id.

One read-only `REPEATABLE READ` transaction on one connection covers the reader's permissions, people, roles and member defaults. The answer carries the reader's own access with the lists, so what the page offers and what it shows are the same version. An unknown or removed reader gets a refusal. The next request reads the current access again.

- Everyone sees the member defaults and each current person's name and base role.
- Readers with `manage_members` or `manage_roles` also see all custom roles, their holders and each person's roles and permissions.
- Other readers see only their own custom roles and permissions. Each role lists the reader as its only holder, even when others share it.

## Your profile

In People, edit your name and what you do. The server takes the person id from the session. `setMyName` keeps the current description if you omit it and clears it if you send an empty string. The RPC accepts up to 500 characters in the description. The installation keeps its own name.

Joining, editing a profile and naming an agent share the same name lock. A person's name cannot match an agent's name or handle. A new agent handle cannot take a person’s first-name mention. Removed people keep their names. A name change goes to the team after commit. The profile and theme share a revision so a late reply cannot undo a newer change on another page.

### Your display preferences

Choose the interface language under People, next to the theme. The available languages are English and Portuguese. The choice applies to the current account on this installation. It does not change the language of the server's own messages or set a language for agent replies.

**Colors and landscape** holds eight looks, each with a light and a dark side: Forest, Beach, Ipe, Backlands, Highlands, City, Olinda and Paper. All but Paper draw a place over the sidebar. `setMySkin` saves the choice for the account, and whoever never picked one sees Paper. A server without the method hides the picker. [Branding](branding.md#colors-light-and-dark) says how a look and a company's colors share the page.

The sidebar remembers the Channels, People and Agents sections, plus the list of archived agents. That list starts closed, so its stored mark means open. Other groups keep their state in the current tab. Older servers without these methods keep all folds in the tab and hide the language picker.

`setMyLanguage` accepts a catalog code. `setMyFold` sets or clears one of four marks, without replacing the other sections. The server uses only the named preference and derives the person from the session. The same row and revision order these changes, the theme, the look and profile edits. Only that person's pages receive the updated settings.

People also has **Show when I'm writing**. Turned off, `setMyTyping` keeps [who is writing](postgres-typing.md) from being told of you. It is saved like the choices above.

### Your picture

In People, pick or remove your picture. `setMyPicture` changes only the signed-in person's row, under the administration lock, so a removed person cannot set one. Send no picture, or an empty one, to remove it. The app shrinks a photo to a 128 px WebP before it sends it. The server accepts only an inline PNG, JPEG or WebP data URL of at most 40,000 characters whose first bytes match the declared type (`isPersonPictureContent` in `src/shared/person-picture.ts`). It refuses addresses, SVG and text sent under an image type. The column `people.picture` (migration 0014) also caps the length. After commit, a `person_picture` event updates just that member on connected pages. Openings and team changes include pictures only for current members. Removing someone clears their picture and their personal to-dos. The server checks the image header only. A client calling the API directly should strip metadata before upload. A picture change writes no audit row, as on SQLite.

## Workspace picture

The owner or an administrator can set the workspace picture in People. Everyone signed in sees it in the sidebar. A valid invite also shows it before sign-in, including in its JSON preview. Clearing the picture restores the sidebar initial. Previously viewed copies can remain on other devices.

`setWorkspacePicture` accepts an inline PNG, JPEG or WebP of up to 40,000 characters. The server checks the media type and file signature. It refuses remote addresses and SVG. Send `{}` to remove the picture. The server checks the current role inside the same transaction as the change.

Migration `0049_workspace_picture.sql` adds one shared row per installation. A change advances its revision even when clearing the picture. The server sends a `workspace_picture` event after commit and drops late results from older revisions. Personal settings events leave the shared image alone.

## Permissions

A person has one base role (owner, admin or member) and, if they are a member, any number of custom roles. A custom role has a name and a set of permissions from this catalog (`src/shared/administration.ts`):

| Permission | What it lets a person do | Sensitive |
|---|---|---|
| `post` | Write in conversations | no |
| `talk_to_agents` | Call agents in a channel | no |
| `dm_agents` | Write to an agent in a DM | no |
| `create_channels` | Create channels | no |
| `use_computers` | Have an agent run code on the [agents' computer](agent-computers.md) | no |
| `invite_members` | Make, list, take back and renew member invites | no |
| `manage_agents` | Create, change and remove agents | no |
| `manage_members` | Rename and remove members, read the audit | yes |
| `manage_roles` | Create, change and delete roles, give and take them | yes |

What a person may do is computed on every call, from the database:

- The owner and admins hold every permission.
- A member holds what every member holds, plus each permission of each of their roles. Roles add up.
- Someone removed, [suspended](postgres-suspension.md), or never here, holds nothing.

Every member holds `post`, `talk_to_agents`, `dm_agents` and `create_channels` in a new installation, as any member of a Tucano may today. Only the owner changes that set (`setMemberPermissions`), and it never includes a sensitive permission.

**No permission opens a private conversation.** A closed channel, a conversation between two people and a DM stay their people's, whatever anyone's base role or custom roles. The owner and admins can [select a member's agents and open channels](postgres-member-access.md). The server checks the selection against the installation's active agents and open team channels. These grants leave private membership unchanged. [Teams of people](postgres-teams.md) add agents and open channels to that selection, and their managers get no permission from this catalog.

## Pending invites

`PostgresAdministration.invites` checks `invite_members` and passes the same PostgreSQL client to `pendingInvites` in `src/core/postgres/pending-invites.ts`. Both reads share one read-only `REPEATABLE READ` transaction. The list includes expired invites until they are used or revoked. It sorts by creation time, newest first, then by hash. The hash goes by its bytes (`COLLATE "C"`), so invites of the same millisecond come in the same order in every installation, whatever the locale its database was created with. Someone who comes in with a code sent by email takes the first invite of their address that still admits someone, in that same order. The hash is the id. Neither the code nor the access scope goes to the page. When the server [emailed the invite](server.md#who-has-an-address), `mail` says `waiting`, `sent` or `failed`: `invites.emailed` keeps whether the mail server took the message, and one in `email_outbox` that has not expired is waiting. Where the server emails no invite, it reads as `failed`. Using, renewing or taking an invite back deletes its row in `email_outbox`, with the address.

The pending list and member access queries use `drizzleOn(c)` from `src/core/postgres/drizzle.ts` on the transaction's client. The helper takes no pool connection and opens no transaction. Every Drizzle query runs inside a transaction opened by `transaction` in `src/core/postgres/transaction.ts`.

`schema.ts` describes every table that the migrations and their runner create, including `meta.installation`, `meta.revocation_registry` and `meta.schema_migrations`. The SQL files in `db/migrations` still define the database, and there is no drizzle-kit. With `POSTGRES_PROOF=1`, `test/postgres-drizzle-schema.test.ts` migrates a disposable PostgreSQL and compares the schema with its catalog. It compares tables, columns, types, nullability, defaults, identity, primary keys, unique constraints, foreign keys and their actions, checks, and indexes. Checks and index predicates are written exactly as PostgreSQL prints them. It also compares the start, increment and cycle of each identity column's sequence, and checks that the application role holds only what a server needs: `SELECT`, `INSERT`, `UPDATE` and `DELETE` on the tables of `public`, `SELECT` on those of `meta`, and `USAGE` and `SELECT` on sequences. The `member_permissions` row that a migration inserts is read through Drizzle.

The test does not compare primary key or foreign key names: Drizzle creates nothing in this database, so the names it would give are never used, and no code reads the real ones. It also leaves out the bounds and cache of identity sequences, operator classes and collations. A schema change needs a new migration first and then a matching edit to `schema.ts`. The rest of PostgreSQL administration uses `pg` directly. The server build bundles Drizzle alongside `pg`.

The administration test compares the result with the previous SQL on the same installation, including two invites with the same creation time.

## When someone joins

The person who issued the invitation sees the new arrival at the bottom of the page. They can open a conversation, review a member's access if they administer the team, or close the notice. Opening a conversation clears the notice only after the conversation opens. The page asks for the next notice when the oldest one expires.

The inbox returns up to 200 unseen arrivals, newest first. It includes only people still on the team who joined within the last 14 days, including the cutoff. The notice carries the person's ID and acceptance time. The page uses the recipient's own roster for the name and role.

After a failed inbox read, the page retries after two seconds. Repeated failures double the delay up to one minute. A new snapshot, inbox or refresh replaces the retry. At each deadline the page removes only expired items and asks again. A delayed or failed expiry check leaves other items in place. The page stops reading after sign-out. A change of access still clears the inbox before the page asks again.

Migration `0047_joined_notices.sql` adds a flag to each invitation. Recent acceptances can appear on upgrade. A dismissal checks the caller's current membership and updates only invitations they issued. After commit, their open pages get an inbox refresh signal without the person's details. Concurrent dismissals change the flag once. A restored copy can show a notice again if the backup predates the dismissal.

`test/postgres-invites.test.ts` covers the cutoff and concurrent dismissals. `test/postgres-web-people.test.ts` checks who receives the event and what survives a restart. `test/postgres-web-people-ui.test.ts` checks two tabs and both wide and narrow layouts.

## Who may change what

Every method takes the id of the person acting, as the server's sign-in found it. The module reads that person again inside the transaction. A role or permission sent by a page never counts.

- **Giving.** Only the owner gives or takes a sensitive permission, by role or by base role. Anyone else gives or takes only permissions they hold themselves. Nobody raises their own permissions.
- **People.** No one acts on the owner or on themselves through these methods. Only the owner acts on an admin or on a member who holds a sensitive permission. A removed person can't be changed and can't act.
- **Base role.** Only the owner promotes a member to admin or makes an admin a member. Either change drops custom roles. A member's selection is suspended during their time as an admin and applies again on demotion.
- **Invites.** Holders of `invite_members` can list and revoke member invites. Restricted members cannot create or renew them. Only the owner and admins can configure or renew a selection. Only the owner can invite an admin. An invite can carry [teams](postgres-teams.md#equipes-no-convite), only those its maker may add people to.

## What a change leaves behind

Each change runs in one transaction after an advisory lock (`ADMINISTRATION_LOCK`). Two changes to who may do what never interleave. A change that fails writes nothing.

- **Deleting a role** takes it from everyone in the same statement (`ON DELETE CASCADE`).
- **Losing `invite_members`**, by any change, takes back in the same transaction the invites that person made and that no one has used yet. An invite made while its maker loses the permission is refused, or taken back with that loss.
- **Removing a person** sets `removed_at`, drops their custom roles, takes them out of every team and takes back their pending invites. It also ends [what they had under way](postgres-person-exit.md#what-ends-at-once) with the agents. From the commit, `PostgresPeople.authenticate` refuses their keys and `removedKey` says they were removed. Their name stays reserved. See [leaving and purging personal data](postgres-person-exit.md) and [team history](postgres-team-history.md).
- **[Suspending a person](postgres-suspension.md)** sets `suspended_at`, deletes their device keys, takes back their pending invites, cancels the agent replies they asked for, expires their approvals and questions, and pauses their routines. Everything else of theirs stays. Reactivating clears it and brings none of that back.
- **Renewing an invite** checks the selection again, takes the old code back and issues a new one with the same role, name, description, access and teams for another week. If the invite has an address, its email goes again. An active invite keeps its place. Renewing an expired one requires a free place under the limit of 100 active invites.

Each change returns, after the commit, what the server must do:

```ts
interface Effects {
  reopenFor?: string
  reopen?: string[]
  summaryFloor?: number
  changedChannels?: string[]
  notices: { type: 'person-removed' | 'person-changed'; id: string }[]
  invitesRevoked: string[]
  stopped?: Stopped
}
```

`person-removed` ends the person's streams and sign-ins. `person-changed` marks a change of name, role, permissions or access. When `reopenFor` is present, that person's pages reconnect with the same credentials and read a fresh snapshot. `reopen` does the same for several people, after a change to a [team](postgres-teams.md). `stopped` is what ended with the person's access, when they were suspended or removed or left: the agent replies, whether any routine was paused and, for a suspension, the devices.

## Audit

Each change writes one row to `activity` in its transaction: who acted, the kind of change, its target id, and the roles or permissions involved. These rows never hold names, invite codes, descriptions or what anyone wrote. Entries about [team documents](postgres-documents.md#the-teams-log) are in the same table and hold names, so `audit` leaves them out. It leaves out entries about [routines](postgres-routines.md#the-teams-log) too. `audit(actorId)` lists the rest for holders of `manage_members`.

Pass the last entry's `{ at, id }` as `before` for the next page. One change can revoke several invites in the same millisecond, so both fields determine where the page ends.

## Schema

Migration `0005_roles_and_administration.sql` only adds tables and an index:

- `roles`: id, name (unique regardless of case), permissions. A check refuses any permission outside the catalog.
- `person_roles`: who holds which role.
- `member_permissions`: one row, what every member holds. A check keeps sensitive permissions out.
- `invites_pending_by_creator`: a partial index for taking back a person's pending invites.

An installation on schema 4 migrates in place and keeps its people and invites. `test/postgres-administration.test.ts` checks this on a separate database.

## Tests

```sh
npx vitest run test/postgres-administration-rules.test.ts
POSTGRES_PROOF=1 npx vitest run test/postgres-administration.test.ts
npx vitest run test/postgres-profile-picture-ui.test.tsx
POSTGRES_PROOF=1 npx vitest run test/postgres-profile-picture.test.ts
```

The first file needs no database. It checks the rules and that the migration's lists match the catalog. The second starts the proof's two disposable installations and covers roles that add up, escalation attempts, removal, invites, concurrency, a rollback halfway through a removal, closed channels, the audit, isolation between installations and the migration from schema 4.

## Not here yet

- Moving the owner role to someone else, and invites that carry custom roles.
- Screens for [teams of people](postgres-teams.md). Their rules and RPC are in place.
- Handing a removed person's agents and routines to the owner, as SQLite's `People.remove` does.
