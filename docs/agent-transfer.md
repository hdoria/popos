# Agents in a file, on PostgreSQL

Whoever [manages agents](postgres-agents.md) can take agents out of an installation in a file, with the skills they use, and bring them into another. It carries what an agent is and what it is told. It never carries what the agent may reach, or anything the team said to it.

## Exporting

On an agent's page, open **More actions** and choose **Export**. Other agents can go in the same file. The server writes the file, and the page shows it before the download.

| In the file | Never in the file |
| --- | --- |
| Name, handle, role, look, effort and instructions | Conversations, memories, documents and wiki pages |
| Active skills of these agents: name, description, text | AI provider, model and account |
| Which of these agents use each skill | Connections, folders, channels, routines and people |

The server writes each field by name. A field added to an agent or a skill later stays home until someone adds it to `src/core/postgres/agent-transfer-format.ts`. A skill that every agent uses goes as a skill of the exported ones, and a skill shared with an agent that stays doesn't mention it.

People write the instructions and the skills, so they can hold a name, a price or a password. The page asks to read them again, and lists what looks like a password or key, an email, a phone or document number, an address, or the name of someone here. It shows a password or key masked, whole: whatever follows the sign of "Password:" or `DB_PASS=` on the line, or is on the line under it, and all that quotes hold after it, or, out of a table, the rest of the line when nobody closes them. The list helps and can miss things: nothing is taken out of the file.

- **A link** right after the label, as in "Password: https://…", "Password of the store: https://…" or "Password (store): https://…", is the password, and none of it shows. A link further along the line, or after other words, as in "To change the password in the app: https://…", is listed as an address.
- **Inside an address**, only the key is masked: a password before the `@`, `?token=`, `?sig=`, and all that comes after the start of a webhook of Slack, Discord, Teams, Google Chat, Zapier or Make, or of a Telegram bot.
- **Without a sign**, as in "password - …", a title, a table or "the password is …", and after "pass:" and "PIN:", it counts only when what follows looks like a password. After "is", that takes a digit, a sign or a capital inside it, or quotes: "the password is required" says nothing, and neither does a plain word there. What a password has to be, as in "password - at least 8 characters", and what kind of thing a token is, as in "the token is OAuth2", say nothing either, as long as the line says nothing else and what comes under it is a sentence that seems to tell no password.
- **More than one line**: under "password: |" or "password: >", as YAML writes a long value, all of the block is the password. "value:" under "name: DB_PASS" is read as "DB_PASS:".
- **Lists**: under the name of several, as "Passwords:" or "## Passwords", each item is a password, whatever it says it opens ("Wi-Fi: …"). An item that reads as a sentence isn't, unless it holds a digit: the phone in "If the door sticks, call …" doesn't show there. Under a title with no sign an item counts only when what it says looks like a code, and an email does: "Questions: ana@…" under "## Passwords" doesn't show either. Under the name of one, as "Password:" or "Credentials:", only the items at the start of the list that are a value and nothing else count, and a link isn't one.
- **Lines with no mark** right under "Passwords:" count while each is a name, its sign and a short value, as in "Gate: …". One whose name says that it is to reach someone, as "Support: …" or "Sales: …", ends them, and what it says is listed. It knows only the common names: under "Passwords:", an email after any other name is taken for a password.
- **What it can't tell apart**: in "password: ab ana@…", with no quotes, only the first word is masked, for "password: ask ana@…" looks the same, and there the address is what someone should see. Quotes solve it.
- **In a table**, a title or a label may name the password along with something else, as in "Wi-Fi password", "Password (current)" or "User/Password". Under it, or beside it, what looks like a code is masked, in the first row too. A label or a title that names two things, as "User/Password", also names the next cell, as in "| User/Password | ana | … |", unless one cell holds both or the next one has a label. When the next column has a title of its own, a phone, an email or a link there is what that title says. A table inside a quotation is read like any other, but there a few plain words beside a label in the first row are masked as well.
- **More than one on a line**: once a line holds a password, it shows only up to the first word that a password goes by. "pass: blue bird / PIN: 4821" shows as "pass: ••••", though "blue bird" alone may not look like one. There, "code:" counts as such a word too. In a table row that holds a password, every cell under or beside such a word is masked, whatever it looks like. The same goes for the words before the label of a line that comes right after "Password:".
- **The list holds up to 50.** When there is more, it says so. A password with its label comes first, and the many cells that a column titled "Token" or "Key" may bring come last.

Someone who sees only some agents can export only those. To them, another agent's id gets the same answer as one that doesn't exist.

In the phone apps, the share button on the agent's page does the same: the app shows the file, and then opens the phone's own sharing. Its copy of the file goes away one minute after the sharing ends, so that the app that took it has time to read it. It goes at once when the person signs out, and when the app opens again if it was closed before that minute was over.

## Importing

In **New agent**, choose **Import from a file**. The page shows every agent and skill with its whole text, the names they will have here, and what in the file stays out. Nothing is saved until the person confirms.

In the phone apps, it is in the **+** of the team. If the answer to an import gets lost, or the server fails at it, the app says that the agents may have come in, and **Try again** asks for the same import. With a server from before that, the app shows a new preview before it lets anyone import again.

- Every agent comes in [in test](postgres-agents.md#testing-before-the-team-sees-it): only people who manage agents see it until its release. It has no wiki, folder, connection, channel or routine, and answers through the installation's default AI. A folder or a skill open to every agent here stays closed to it until the release too, because nobody here wrote what it is told.
- Someone who sees only some agents gets the ones they import added to [their selection](postgres-member-access.md), as with a channel they create. They can talk to them, edit them and release them right away. Nobody else's selection changes. If they stop managing agents, the ones still in test disappear for them, and come back with the permission or at the release. An administrator sees every agent, but may have a selection from before, which applies again if they become a member. What they import is added to it too.
- A skill comes in for the imported agents alone, never for every agent. Only the owner and administrators [add skills](postgres-skills.md). For anyone else who manages agents, the skills stay out and the page says so.
- A name that an agent, a person or a skill already has here gets a number: "Faro 2", `@faro-2`. Nothing here is replaced.
- An import is one transaction. If any part fails, nothing comes in. The server reads and checks the file again, whatever the preview said.
- An import asked for twice comes in once. The page and the apps name each import with an id of their own, and send the same one when they ask again. The second request waits for the first, answers with the agents that one brought and that are still here, and tells nobody again. The id belongs to the person who used it, and is refused with another file. The server keeps it for 7 days, with the ids of what came in and a digest of the file, and never the file. Choosing the file again on the page, or opening the import again, starts another import.

The file is text from anywhere, and nothing in it is trusted:

- It holds up to 40 agents, 100 skills and 1,000,000 characters. An export that would go over is refused too.
- A file cut short, from a newer version, with a part this version doesn't know, or with two equal handles or skill names is refused with the reason.
- Each value passes the rules that apply to an agent or a skill made here. A skill's name becomes a short slug. No name is ever a path, an id or an address.
- Characters that don't show, such as direction marks and tags, are removed from the texts, so the preview shows what the agent will be told. More than two empty lines in a row become two, and 80 blanks in a row become one space, so that nothing hides after them. A line with only signs that draw nothing, such as a joiner, an empty Braille cell or a place Unicode gives to no character, counts as empty.

## The format

A JSON object with `format` `"popos-agents"`, `version` `1`, and these lists:

```json
{
  "agents": [
    {
      "effort": "low",
      "handle": "faro",
      "instructions": "Answer in two sentences.",
      "look": { "color": "teal" },
      "name": "Faro",
      "role": "Support"
    }
  ],
  "format": "popos-agents",
  "skills": [
    {
      "agents": ["faro"],
      "body": "1. Read the numbers.",
      "description": "When asked for the week.",
      "name": "weekly-report"
    }
  ],
  "version": 1
}
```

`look`, `role` and `effort` can be left out: an agent without a look gets a color. Each skill names one agent of the file at least. A change that an older version couldn't read takes a new `version`.

The team file that Tucano exports, Markdown with a `tucano-team` block, is accepted too. Its agents and skills come in by the same rules. Its connectors, models, routines, channels and structure stay out, and the page lists them. Tucano writes a skill that every agent uses, and one whose agents stayed out of the file, the same way: with no agents. Here both come in for all the agents of the file, and for no other.

## Not here yet

Routines and channels in the file, choosing which agents of a file come in, a template applied to a new installation, and files of other apps.

## Verification

```sh
npx vitest run test/agent-transfer-format.test.ts test/agent-transfer-ui.test.tsx
NODE_OPTIONS=--no-experimental-sqlite POSTGRES_PROOF=1 npx vitest run test/postgres-agent-transfer.test.ts
```
