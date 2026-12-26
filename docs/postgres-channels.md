# Channels and conversations between two people on PostgreSQL

On an installation whose data lives in PostgreSQL, a signed-in person can create a channel, change its name and topic, fix its agents, leave a closed channel or hand it to someone else in it, bring back a channel they set aside, and start a conversation with one colleague. `PostgresChannels` in `src/core/postgres/channels.ts` holds the rules, with the decisions about leaving, handing on and bringing back in `src/core/postgres/channel-keeping.ts`. `serveChannels` in `src/server/postgres-channels.ts` registers `createChannel`, `renameChannel`, `setTopic`, `setThreads`, `setChannelMembers`, `leaveChannel`, `passChannel`, `restoreChannel` and `openPair` on the chat's pages, so the opening lists them and the app shows the new-channel button, the channel settings, who reads a channel and lets people click a name.

## Making a channel

`createChannel({ name, label?, topic?, threads?, people?, agentIds? })` makes a channel and returns its id.

- Without `people` the channel is open: everyone who sees channels reads it. With `people` it is closed to them and its maker. Ids of people who were removed or never joined are dropped.
- The name follows the SQLite rules: lowercase and hyphens. A name taken by a channel the caller reads is refused with "There's already a #name channel." A name taken only by a closed channel the caller doesn't read gets a number, with no message. The suffix can reveal that a name was taken. The caller gets no details of the other channel.
- Making a channel requires `create_channels`. The server reads it from the database in the same transaction, from the signed-in person's id. A page that calls the method anyway gets the refusal in words it can show.
- Someone who sees only picked channels gets every channel they make added to their picked channels, open or closed, as on SQLite. A closed one they open later stays theirs. Channels made at the same time by the same person all stay. An administrator sees every open channel, but may have [a selection from before](postgres-member-access.md), which applies again if they become a member. The channels they make are added to it too.
- A channel can also have a display label of up to 200 characters. The server trims its outer whitespace and keeps the original spelling. The sidebar and header show the label alongside the unique `#name`. Quick search accepts either. Message search shows the current label, falling back to the name. With an [agent service](postgres-agents.md) configured, people can call an agent by handle in a channel.
- `agentIds` fixes agents in the channel (see [Fixed agents](#fixed-agents)). Ids of agents the maker doesn't see, agents set aside and unknown ids are dropped.

In the browser, the new-channel dialog on PostgreSQL asks who reads the channel: the whole team, or only the people picked. A closed channel is closed from its first commit, so its name never reaches anyone outside it.

## Editing a channel

`renameChannel({ id, name, label?, topic?, threads? })` changes the name. The server commits changes to the name, display label, topic and reply preference together and sends one event per reader. A refused name leaves all four fields unchanged.

- Whoever made the channel renames it, and in an open channel the admins do too. This is the rule of `mayEditChannel` in `src/core/people.ts`, the one SQLite uses. The server reads the caller's role and the channel from the database in the same transaction, so an admin demoted a moment before is refused. Anyone else gets "Only whoever created the channel or an admin changes its name, topic, agents and settings."
- Only the current keeper can edit a closed channel. The owner and the admins outside it get "That channel isn't available to you.", the same answer as for an id that doesn't exist, and they hear nothing of the new name.
- A conversation between two people and a DM keep their names. One of the two people of a pair is told they can't change it. Anyone else, and anyone asking about a DM, gets the answer for a channel that isn't there.
- The name follows the rules for making a channel. A name taken by another channel the caller reads is refused. A name taken only by a closed channel they don't read gets a number, with no message. When the caller supplies only a label and leaves `name` empty, the server derives a name and adds a number if needed. An explicit name still follows the usual conflict rules, even with a label. Saving unchanged fields sends no event.
- Migration `0048_channel_labels.sql` starts existing channels without a display label. During edits an omitted label leaves the current one in place. Empty text clears it. Different channels can use the same label. A label cannot change who has access.
- `setTopic({ id, topic })` uses the same access rules. Topics accept up to 500 characters. Whitespace around the text is trimmed. Empty text clears the topic. Open the settings from the channel name or the sidebar.

## Who reads a channel

`setChannelPeople({ id, add, remove })` lets people into a closed channel and takes others out. `setChannelPeople({ id, people })` closes a channel to exactly those people, or opens it to everyone with `null`. `PostgresChat` in `src/core/postgres/chat.ts` holds the rules, and [Taking someone out of a closed channel](postgres-channel-revocation.md) says what the person taken out gets.

- **Whoever leaves while the window is open stays out.** The server applies `add` and `remove` to the people in the channel once its row is locked, and reads again who may change it and who is still here. Over the same person, the last one stands.
- **Opening and closing are asked by themselves.** `add` and `remove` never close an open channel. If the channel was opened meanwhile, the call is refused with "This channel is open to everyone now. To choose who reads it, close it first." A call that brings `people`, even `null`, together with `add` or `remove` is refused, and so is one that brings none of them.
- **Both ways allow the same.** Only whoever looks after a closed channel changes it, and only while in it. They always stay. Someone suspended keeps their place, and someone removed, suspended or unknown isn't let in.
- A closed channel opens only while no one else was in it and no one else wrote there.
- Letting in someone who is there, or taking out someone who isn't, sends no event and records no revocation.
- The channel's window and Leve's sheet of a group (`usePeopleChoice` in `src/renderer/src/channel-choice.ts`) send only what the person turned: `null` when they open it, the whole list when they close it, and otherwise `add` and `remove`. Turning nothing sends nothing. A page opened before this still sends the whole list, which puts back whoever left meanwhile.

## A conversation between two people

`openPair({ personId })` returns the conversation of the caller and that person, and makes it the first time.

- One conversation per two people. Pages opening it at once, from either side and from more than one server, get the same id. The conversation is a closed channel marked `pair`, with the two of them as its people.
- Only the two read it. The owner and the admins don't see its name, messages, search hits or events unless they are one of the two.
- Starting a new conversation requires `post`. Opening one that exists requires nothing more than being here, so someone who lost `post` still reads it.
- Someone removed, someone never here and the caller themself are refused alike: "That person isn't here any more."
- `setChannelPeople` leaves a pair as it is.
- No agent answers in a pair. An `@handle` written there is text, in the database and on screen, and an empty pair says so.
- In the browser, clicking a name waits for the server's answer. Meanwhile the field on screen is read-only and sends or attaches nothing, and its draft stays as it was. The pair opens only if the person is still on the same view and didn't click elsewhere. A refusal shows as a message. SQLite opens pairs as before.

## Leaving a closed channel

`leaveChannel({ id, to? })` takes the caller out of a closed channel they are in. The rules are the SQLite core's (`leaveChannel` in `src/core/index.ts`).

- Only a closed channel the caller is in can be left. An open channel, a conversation between two people, a DM, a closed channel the caller isn't in and an id that doesn't exist all get the same answer: "You can only leave a closed group you're in." The answer never tells whether a closed channel exists.
- Whoever looks after the channel (its maker, or the owner when no maker is recorded) names who looks after it next in `to`, one of the other people in it. Without it, or with someone outside the channel, the call is refused with "Before leaving, pick who looks after the group." and nothing changes.
- When the keeper leaves, the channel's keeper becomes `to`, `kept_at` records the time, and the channel gets a line written by the installation (author `system`): "Ana left the group. Bia looks after it now." Nobody counts that line as unread.
- Anyone else leaves without naming anyone.
- Leaving is a revocation, as when the keeper takes someone out with `setChannelPeople`. It goes through `PostgresChat.changeMembership`: it takes the conversation's turn, writes the revocation to `channel_revocations` and the registry before the commit, and drops the channel from the person's open pages at the commit (`onLeave`). A registry that refuses the revocation rolls everything back: the person stays, the keeper stays, no line is written and nobody hears anything.
- The person who left gets the line naming the next keeper (when there is one), then one `conversation_removed`. From the commit on, they read nothing there: the opening leaves the channel out, sends, pages back, threads and search are refused, and nothing written afterwards is counted unread for them. The others get the channel with its people now. The owner and the admins outside the channel hear nothing.
- Leaving removes only the membership row. A person let back in later gets a new join boundary, as anyone added does.

### Setting a channel aside

When the only person in a closed channel leaves, the channel is set aside instead (`conversations.archived`). They stay in it.

- Its opening keeps it, marked `archived`, so the app lists it apart in the sidebar to bring back. Nobody else learns of it.
- Nothing is written there while it is set aside: a person's message is refused with "This group is set aside. Bring it back to write here.", and an agent's answer is not written. Opening it to everyone (`setChannelPeople` with `null`) is refused with the same words, because an open channel that is set aside could never come back.
- Leaving it again changes nothing and sends nothing.
- Migration `0016_channel_archive.sql` allows `archived` only on a closed channel that isn't between two people.

### Bringing it back

`restoreChannel({ id })` brings back a channel set aside, by one of its people. Its readers get the channel again, no longer `archived`. Anyone else, a channel that isn't set aside and an id that doesn't exist change nothing and get no answer, as on SQLite.

## Handing a closed channel on

`passChannel({ id, to })` makes `to` the keeper of a closed channel. The caller stays in it. The [revocation registry](postgres-restore.md#the-revocation-registry) records it before the commit, so a restored copy doesn't give the channel back to the caller.

- Only the keeper hands it on, to someone else in the channel. Someone in it who isn't the keeper, admins included, gets "Only whoever created the channel or an admin changes its name, topic, agents and settings." Naming themselves or someone outside the channel gets "Pick someone who's in the group."
- A closed channel the caller doesn't read and an id that doesn't exist get "That channel isn't available to you." An open channel, a pair or the caller's DM change nothing and send nothing.
- The channel gets the line "Bia looks after this group now.", and `kept_at` records the time. Its people get the line and the channel with its new keeper. It takes the same turn as the channel's messages and edits (`PostgresChat.changeChannel`).

### When someone leaves the installation

A removal or voluntary departure updates every closed group that person belonged to. Its pages and openings show only active members. The server keeps the membership records for decisions about the group's past. A private pair still uses both names.

If the departing person looked after a group, its longest-standing active reader takes over. A tie in join time goes to the lowest person ID. The same transaction records a system message naming the successor. It adds no unread count. With no reader left, nobody takes over and the server writes no message. Restoring a copy never synthesizes a new message.

After commit the server reads the current audience again. A reader who joined or rejoined after the message gets the updated group without the live announcement. Opening the channel later follows the usual history rules.

## Deleting a conversation

A person can delete their DM with an agent. The agent remains available according to the person's access. Opening another DM starts a new history. A conversation between two people belongs to both and cannot be deleted.

Only the owner or an administrator can delete an open channel, even when a member created it. In a closed channel only the current keeper can delete it, including after setting it aside. A missing conversation and one the caller cannot read both produce an empty acknowledgment.

The server takes the exclusive administration lock before locking the conversation. In one transaction it preserves [board destinations](postgres-tasks.md), removes the conversation with its messages, attachments, summaries, routines, agent replies and pending decisions, and records who deleted it. The activity row omits the names of closed channels and DMs. Copies saved separately in Documents and the wiki remain. Content that already reached a service or a reader cannot be recalled.

The [revocation registry](postgres-restore.md#the-revocation-registry) records the deletion before commit. A failed write rolls back the deletion. After commit the server cancels outstanding calls and tells each current reader's pages to drop the conversation. A retry produces no second event. If the installation has no conversations at all on restart, the first channel setup creates a fresh empty channel with a new ID.

## Fixed agents

`setChannelMembers({ id, add, remove })` puts agents in a channel and takes others out (`conversations.agent_ids`, migration `0016_channel_archive.sql`). `setChannelMembers({ id, agentIds })` leaves only those instead, for a caller that knows the whole list, such as the phone apps. The opening and each `conversation` event list only the agents visible to the reader in `members`.

- The same people edit them as rename the channel (`mayEditChannel`). A pair and a DM have no fixed agents; the database refuses them too.
- Only agents not set aside and that the caller sees (`seesAgent`) are added. Agents the caller doesn't see stay as they were, so a person shown only some agents never removes one they don't know of. This is `membersFor` in `src/core/access-policy.ts`.
- **Two people at once both get what they asked.** The server applies `add` and `remove` to the list as it is once the channel's row is locked, and reads again who may edit the channel, which agents they see and who leads it. So a change to one agent never undoes a change to another. Over the same agent, the last one stands, and every page that reads the channel hears what is left. The channel's window, Leve's sheet of a group and an agent's page all send only what the person turned. Of two whole lists sent from the same start, the last one stands.
- A call brings the list or the change. Both together, or neither, are refused. An agent both in `add` and `remove` stays.
- Putting in an agent who is there, taking out one who isn't, or saving the same list sends no event.
- Taking an agent out ends at once what it was answering there without being mentioned, waiting or under way, and aborts its call, as archiving does (`src/core/postgres/agent-leaving.ts`). The run of a routine it does there ends too. What someone called it for with an @ goes on, since an @ calls an agent from outside the channel too, and so does what it is answering in other channels.
- What it proposed there and still waits for a decision ends in the same transaction, when the change is what takes the approval away: `revoked`, or `expired` past its time, as when the agent is archived. Whoever asked sees the card close, and nobody else hears of it. The rule is the one the approval checks (`stillProposed` in `src/core/postgres/proposal-standing.ts`), asked before and after the change. So what someone called the agent for with an @ still waits, and so does what a person can't approve only because their role may not call agents for now.
- Storing an agent here doesn't make it answer by itself. That is the next choice.

### Who answers when no one is mentioned

`setChannelAnswers({ id, answers, agentId? })` chooses who answers a message that mentions no one: `mention` for no agent, `lead` with the ID of one agent fixed in the channel, or `auto` for the one the AI chooses for each message among those fixed there. [What each one does](postgres-agents.md#when-no-one-is-mentioned) is in the agents' guide.

- The same people choose as fix the agents. A pair and a DM have no such choice; the database refuses it too.
- The lead must be fixed in the channel, seen by the caller, not set aside and released. Otherwise nothing changes and the page hears why.
- `setChannelMembers` without the lead sets the channel to `mention` in the same transaction.
- What an agent proposed there ends with the change too, by the same rule as [when one is taken out](#fixed-agents), when that agent no longer answers: the lead of before, or any of them once only who is mentioned does.
- Each `conversation` carries `answers`, and `lead` for readers who see that agent. The others know a lead exists, not which, until it answers: an answer names its author and says it came from the lead, or was chosen by the AI, for everyone who reads it.
- Saving the same choice sends no event.

The columns are `conversations.answers` and `conversations.lead_agent_id`, from migrations `0079_channel_answers.sql` and `0090_channel_choice.sql`. An empty `answers` is what every channel had before it.

## Permissions and locks

These methods take the shared administration lock first (`shareAdministration`). A change of roles or permissions waits for them. `leaveChannel`, `passChannel` and `restoreChannel` then lock the channel's row, as an edit does.

`createChannel` then locks channel names before reading the caller's access and permissions. If a restricted member requests the same open channel name twice at once, the second request sees the first grant and refuses the duplicate.

`openPair` looks up the two people and takes a lock keyed by the pair name. Requests from either side return the same conversation.

Channel edits, membership changes and messages share one queue per conversation. The server commits an edit and queues its events before the next change starts. Renaming locks the channel row before taking the name lock, in the same order as an approved channel proposal.

`sendMessage` keeps its own `post` check. Without `post` a page now hears "You can't send messages. Ask whoever runs this installation." instead of a generic failure.

## Where agents answer

Migration `0012_channel_threads.sql` adds a preference that defaults to off. A person working alone can choose between inline answers and a thread per call when creating or editing a channel. On a team, a call in a channel opens its own thread even when only one person reads that channel. The stored choice applies again if the installation goes back to one person.

`setThreads({ conversationId, on })` uses the same permissions as a rename in a channel. In a private conversation with an agent, only the participant can change this preference, even on a team. Open the agent card at the top of the conversation and select the gear. The choice has no effect on another person's private conversation with the same agent. A pair of people has no such setting.

The [reply rules](postgres-agents.md#where-the-answer-goes) use the setting at the time of the call. Changing it leaves queued replies and earlier messages in place.

## Events

The server queues the events after commit. Each current reader gets one `conversation` event. A pair is named after the other person, as in the opening. A transaction that fails sends nothing.

`PostgresChat.changeChannel` orders edits with the messages and membership changes of the same conversation. `PostgresChat.changeMembership` does the same for a change that takes someone out (`setChannelPeople`, `leaveChannel`, `deleteConversation`). Someone removed from a closed channel receives no further updates to its name, label or topic.

## Differences from SQLite

- The new keeper isn't sent an inbox notification ("You look after a group now"): the inbox currently lists questions, tool proposals, documents awaiting review and [messages to read](postgres-notices.md). The line in the channel and `keptAt` on the conversation tell them.
- [Routines](postgres-routines.md) check current access before posting. Deleting their destination removes the routines.
- A channel made by an administrator joins the selection they had as a member. On SQLite it doesn't, so back as a member they no longer see it.
- Opening a channel set aside to everyone is refused. On SQLite it opens, and then no one can bring it back.
- A [restore](postgres-restore.md) can hand a channel to the named successor only if that person still reads it in the copy. If the keeper is gone, the longest-standing active reader takes over. The same fallback applies when a keeper leaves the installation. Nobody gains access.

## Tests

With Node.js 24, Docker and disposable installations, from the repository root:

```sh
npx --no-install vitest run test/postgres-pair-mentions-ui.test.tsx test/postgres-channel-settings-ui.test.tsx test/channel-settings-store.test.ts test/channel-keeping.test.ts test/postgres-channel-leaving-ui.test.tsx
POSTGRES_PROOF=1 npx --no-install vitest run test/postgres-channels.test.ts test/postgres-channel-rename.test.ts test/postgres-channel-leaving.test.ts test/postgres-web-channels.test.ts
npm run build && POSTGRES_PROOF=1 npx --no-install vitest run test/postgres-web-channels-ui.test.ts test/postgres-web-agents-ui.test.ts
```

`postgres-channels.test.ts` covers the rules against two installations that share ids. `postgres-channel-rename.test.ts` covers renaming: who may, closed channels, numbered names, pairs and DMs, and renames held at the row with a change of people and a message. `postgres-channel-settings-ui.test.tsx` checks the settings window for editors, readers and private conversations. `channel-keeping.test.ts` checks the rules for leaving, handing on and bringing back without a database. `postgres-channel-leaving.test.ts` covers them on PostgreSQL: the revocation and its events, the keeper's line, setting aside and bringing back, a registry that refuses, leaving while sending or while being taken out, fixed agents and the methods served to pages. `postgres-channel-leaving-ui.test.tsx` checks that the browser offers leaving and handing on only where the server serves them. `postgres-web-channels.test.ts` runs the server and talks to it over `/events` and `/rpc`. `postgres-web-channels-ui.test.ts` drives the built app in Chromium at 1280 and 390 pixels wide.
