# Allowed destinations on PostgreSQL

The owner and administrators decide which addresses outside the server agents may reach. The server checks the list itself, before each request leaves. A model can't change the list, skip it or approve anything past it.

The screen is **People and roles**, in **Allowed destinations**, under the connectors. The rule is in `src/shared/destinations.ts`, and what the server does with it in `src/core/postgres/destinations.ts`. Migration `0083_allowed_destinations.sql` creates the table.

## The list

Until someone sets it, agents reach any address, as before. **Only the domains in the list** turns it on. With nothing in the list, nothing goes out. Taking the last domain out therefore closes everything and never opens it.

| In the list | Lets through |
| --- | --- |
| `example.com` | That name alone, on the usual port of the address (443 for `https`) |
| `*.example.com` | Every name below it, at any depth, and not `example.com` itself |
| `example.com:8443` | That name on that port only |
| `93.184.216.34`, `[2606:4700::1111]` | That address as written in a link. A name that leads to it is another destination |

Upper case and a final dot make no difference. An international name is kept in its ASCII form, so `münchen.example` shows as `xn--mnchen-3ya.example`, and a letter that only looks the same is another name. A whole address pasted leaves only its domain. `*.com`, a user name, a space or an escape is refused, with the line that has it. The list takes 200 domains.

Two people who change the list at the same time don't undo each other: the second is told to look at it again.

## What it covers

| Way out | Checked |
| --- | --- |
| A [connector](postgres-connectors.md): opening it, listing its tools, calling one, ending the session | Every request |
| A connector's sign-in: finding it, trading the code, renewing it | Every request. It is often at another domain, which has to be in the list too |
| A page imported into the [wiki](postgres-wiki-sources.md) | The address asked for and every redirect |
| A page an [agent opens](postgres-agents.md#reading-a-web-page) for an answer | The address the person wrote and every redirect |
| A [web search](postgres-agents.md#searching-the-web) of an agent, and its key when it is put or checked | `api.exa.ai`, before the connection and as the search is handed over. A result at a place left out never reaches the agent, though nobody visits it |
| What an agent runs in [its computer](agent-computers.md#the-network), when the computer has a network. None has one yet | Every connection. Without a list, only on ports 80 and 443 |

Agents on this server have no other way out: none opens a page nobody pointed to, and none sends an email or a message to an outside service on its own. There is no list of recipients because nothing here would use it. A new way out has to ask `blockedPlace` first, and has its line in this table.

These are the installation's own, set by whoever runs it, and the list doesn't change them: the AI provider and its program, the company's sign-in, the email of invites and codes, the notices to people's own phones and computers, and WhatsApp, which only brings messages in. The page where a person signs in to a service opens in their own browser.

The list says which names may be asked for. It doesn't replace [the check of the server's network](postgres-connectors.md#the-servers-network): an allowed name that leads inside is still refused.

## When it is checked

Every request asks before its name is looked up. Connecting a service also asks about the address that trades and renews its sign-in before the server registers there, so a refusal leaves no unused app at the service. A call to a service's tool asks again in the transaction that hands it to the open connection. A change to the list waits for that transaction and the next one waits for the change. Once a change is saved, no call it leaves out is handed over, even one approved before. A call handed over just before may still be on its way.

Other requests under way when the list changes, such as listing a service's tools, end as they were. A connection that code in an agent's computer already has open goes on until its script ends, for up to 2 minutes.

A page read for the wiki or for an answer may wait for its turn, so its reader gets the list of the moment its download starts, and follows that one at each redirect. When the page came, the server looks at the list of now again: before the page is opened, for the address asked for, and before its text is saved or given to the agent, for that address and for every place it was led through. With any of them taken out meanwhile, nothing is saved or given, and the refusal is in the history. A change made in the middle of a download therefore doesn't stop a redirect the earlier list allowed: its site may still get that one request. A page an answer already has stays in that answer.

If the list can't be read, nothing goes out.

## When something is refused

| Who | What they see |
| --- | --- |
| The agent | `destination_not_allowed`, where it would have gone (not where a web page led it, which is the site's word), and whether anything was sent: a service may get a reading, ask for a new sign-in and only then be stopped. It can answer the person with that. When it asked for a change and only words follow, the person [reads who can allow it](postgres-agents.md#when-nothing-is-proposed) |
| Who approved a request | The card says that nothing was sent and who can change it. The request ends as `blocked` and is not sent later |
| Who connects a service or imports a page | The address that was refused, and where the list is |
| The owner and administrators | **Blocked** beside a connector the list stops, with the missing domains. **Renewal blocked** when the only one missing renews its sign-in: agents use it until then |

A refusal in the middle of renewing a sign-in doesn't end the sign-in. With the domain back in the list, the connector works again.

The [team history](postgres-team-history.md) records `destination.changed`, with who changed the list, whether it is on, and up to 20 of the domains put in and taken out. It records `destination.refused` with who asked, the agent, the connector and the domain. For code in an agent's computer it has each place once, and up to 10 for each computer opened. Neither keeps the path of an address, what would have been sent or the conversation.

A [restored copy](backup.md) comes back with the list it had. Check it before you check the connectors.

## Verification

```bash
npx vitest run test/destinations.test.ts test/agent-web.test.ts test/read-document.test.ts test/safe-fetch.test.ts test/allowed-destinations-ui.test.tsx
POSTGRES_PROOF=1 npx vitest run test/postgres-connectors.test.ts test/postgres-connector-use.test.ts test/postgres-wiki-sources.test.ts test/postgres-wiki-link-access.test.ts test/postgres-agent-web.test.ts
```
