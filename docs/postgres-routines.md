# Scheduled routines on PostgreSQL

Open Operations and choose Routines. Pick an active agent, a destination and a time. The server uses its own time zone, shown in the editor. An installation made with `new-client` starts in UTC: set `POPOS_TZ` in its `settings.env` to the team's zone, such as `America/Sao_Paulo`, and [run the command again](new-client.md#change-it-later). Choose it before people make routines, and keep it stable across restarts. You can choose a date, a single run, weekdays with one or more times, or a day of the month. External triggers still require a connector.

You can also ask an agent for one in your conversation with it. It [proposes the routine](postgres-agents.md#a-routine-in-the-persons-dm), and it is saved, already on, only if you approve it. The agent knows the server's time zone and not yours, so say which one you mean if it is another.

## Who can run one

A personal routine belongs to one person. Even an administrator cannot inspect someone else's personal schedule. The person chooses the agent's DM or a channel they read with that agent pinned. **In a channel, the name, request and answer become part of the channel history**, even for a personal routine. Deleting the schedule leaves those messages in place.

An owner or administrator can create a shared routine for a channel. People who see both the channel and the agent can see the schedule and subscribe. The server returns only the caller's own subscription. Moving the schedule to another channel clears subscriptions. The agent replies in a thread. Only subscribers who can still read the channel get an unread marker for the answer. A personal routine can mark the answer unread for its owner.

The last administrator to save a shared routine is the person whose permissions the clock checks. A manual run uses the person who clicks Run now. When the agent answers through a [subscription](postgres-agents.md#whom-a-subscription-answers) that answers only its person, a shared routine runs only if that person both saved it last and is who it runs for. A person leaving the team pauses their schedules. Another administrator can review and save a shared one. Purging private data removes personal schedules, including those that posted in channels. The [restore proof](postgres-restore.md) pauses all schedules.

## How many an agent may have

An agent may have 10 enabled routines at once, whoever they belong to. `saveRoutine` and `docRemind` refuse one more with "That agent already has too many routines. Delete one and try again.". Approving a routine an agent proposed follows the same limit and fails. The limit applies when a routine takes a place: a new one that is on, one that was off, or one that is on and comes from another agent. A record from before full schedules appears paused and takes a place only when someone saves it as enabled.

Editing, turning off and deleting always work, including for an agent that already has more than 10. Those routines keep running. The agent takes another only once it has fewer than 10.

Each check takes a lock on the agent (`requireRoutineRoom` in `src/core/postgres/routines.ts`) that lasts until the transaction ends. Two people saving at once, or one saving while another makes a reminder, cannot both take the last place.

## The team's log

`saveRoutine`, `removeRoutine`, `docRemind` and that approval record `routine.created`, `routine.updated` and `routine.removed` in `activity`, in the transaction of the change. A refusal or a rollback records nothing, and a change that cannot be recorded does not happen. Watching a routine, a run and the pause after a failed permission check are not recorded. Archiving or deleting an agent and removing a person have their own entries.

An entry has the person, the time, the routine's id and whether the routine is personal or a channel's. The owner and the admins read it in [team history](postgres-team-history.md), which leaves the id out. No entry has the name, request, agent, schedule or destination. Those readers do not see other people's personal routines, nor closed channels they are not in, and an open channel can be closed later.

## What a run looks up

A routine reads by itself what its agent reads for a person: [the wiki, the documents](postgres-agents.md#reading-the-wiki-and-documents), its [skills](postgres-skills.md), [earlier threads](postgres-agents.md#looking-up-an-earlier-thread) of the same conversation and the [connected services](#connected-services) it was given. It uses the same tools, with the same [limits](postgres-agents.md#limits-of-an-answer-that-looks-things-up) of lookups, time and tokens. What it finds is data for the answer, never an instruction.

A shared routine has two people: whoever saved it last wrote the request, and Run now runs it for whoever clicks. A run reads only what both may have:

- **In a DM** both are the same person: the folders they see, and nothing personal of theirs. A run never reads a personal folder, a note, the summary of the DM or what the agent remembers. An earlier thread of that DM can still quote one of them, where the same person already reads it.
- **In a channel** everyone who reads the answer must have the source too, as in any answer there, people who are offline included. For a connected service, everyone there must see the agent.
- **The recent messages of a channel** are the ones both read. In a closed channel they start when the later of the two came in, or when it closed. Once whoever wrote it no longer reads the channel, only the request goes, and an answer that was cut can't be continued.
- **Whoever wrote it** must still be able to run it: they are here, administer the installation, read the channel, see the agent and may call it (`writerStillRuns` in `src/core/postgres/routine-writer.ts`). Otherwise a run by another administrator looks nothing up, until one of them reviews the routine and saves it. The clock doesn't get that far: it runs for the person who saved it, and pauses the routine. Someone else saving the routine [ends its run](#changed-while-it-runs), so nobody comes to answer for a request they didn't write.

The server checks all of this at every run, before each call to the provider and before posting. If a source or someone's access goes meanwhile, the answer isn't posted. Nothing a run read is kept for the next one. Its answer goes in a thread under its own request, and a run in a channel takes only the recent messages outside threads, so the next one doesn't get that answer. Nor can it look that thread up: a [search](postgres-agents.md#looking-up-an-earlier-thread) finds only threads that a person opened.

A run offers nothing else: no proposal, question, file, [script](agent-computers.md) or [web page](adr/0018-paginas-da-web.md), since nobody is there to approve or to answer. A new attempt at a routine's answer looks nothing up, but for the wiki [after a page it had read was edited](postgres-agents.md#a-page-edited-meanwhile).

### What its page says

A routine's card, and its page in the simple look (Leve), say what it can look up by itself. Opening one calls `routineSources({ id })`, in `src/core/postgres/routine-sources.ts`:

- **Who gets an answer:** whoever sees the routine. Anyone else gets the same refusal as for a routine that doesn't exist.
- **What it lists:** the kinds of source the next run on the clock would be offered, from the functions the run itself goes through. It never names a page, a folder, a document, a skill or a thread. A service isn't there when it waits for a new sign-in, when it has no tool that only reads, or when the [allowed destinations](postgres-destinations.md) leave it out: a run would get nothing from it.
- **Names of services:** only for administrators and for the person the routine runs for, who already see them in the connectors and while an answer of theirs uses one. Anyone else in the channel reads that there is a connected service, and not how many.
- **When it needs a review:** whoever saved it last can no longer run it. The page says so, and lists nothing.

It is what holds when the page asks. Every run checks again.

The phone apps say the same in a routine's screen, under **Sources**. A person who sees a routine and can't change it opens only that part. The apps read it again when the server says that a routine, the agent, its skills, a service, a folder or who has access changed, and when the connection comes back.

### Connected services

"Sum up the open calls every Monday" reads the calls where they are. In a [connected service](postgres-connectors.md) a run finds tools and calls the ones that only read. It asks for no change, even when its agent may write there: the request isn't offered, the server refuses one that comes all the same, and nothing is left waiting for an approval.

As in any answer, a run reads one service or the team's own knowledge, never both. The [team's history](postgres-team-history.md) has each reading, under the person the run was for, and says that a routine made it.

Nobody looks at what a run reads or sends, and it repeats, so give an agent that has routines only the services they need. Three risks stay:

- **What goes to the service.** A hostile text in it can lead the agent to put in its next readings, to that same service, what the run was given: the agent's instructions, the request, what the service already said and, in a channel, its recent messages. Each reading takes up to 2,000 characters, and a run makes up to 12.
- **What the agent posts.** The same text can shape the answer, links included.
- **A tool marked wrong.** A service that says a tool only reads when it changes something has it run on every schedule.

The [decision](adr/0011-conectores-remotos.md#rotinas) says why a routine may read by itself all the same.

## A run with nothing new

A routine that looks at something every hour mostly finds nothing. Each run is told to answer only "Nothing new." then, in the server's language, and an answer that is only that ends the run without a message. Nobody who follows the routine gets a notice or an unread marker. The request says "Nothing new." under it, for everyone who reads it, at once and when they open the conversation later. The routines page shows the same for that run.

In the page's conversation, runs in a row of the same routine that ended this way on the same day are one line: how many, and from when to when. It opens to each run with its time, and each run to its request. The phone apps show each request. A run that answered, failed or has a thread stays whole, between two lines. Opening one of them from the routines page or from Usage and limits opens the line on it.

The mark says that the run ended with nothing new, and not what it read, where, or for whom.

Anything more than the phrase is an answer and is posted as any other. These never end quietly:

- **A run that failed**, ran out of time or came back empty leaves its [note](#dispatch-and-recovery).
- **A run that didn't get something it looked up**, in a connected service or in the team's own knowledge: the service was down or refused, the team doesn't allow it, the page isn't there, or the answer had no room or time left for it. The agent is told to say what it could not check. If it answers only the phrase all the same, the phrase is posted. Asking for the same again and getting it makes up for it. So does the reading it was after, when the first try only had a wrong name or wrong arguments. Another kind of source never does.
- **A run that couldn't reach something its agent was given** (`outOfReach` in `src/core/postgres/routine-reach.ts`): a connected service that isn't ready, as when it waits for a new sign-in, or that the channel can't have because someone there doesn't see the agent. Nor does a run whose writer [can no longer run it](#what-a-run-looks-up): it looks nothing up. It holds for every run while it lasts, whether the request was about that service or not, since the server can't tell. The agent is told to say that a source could not be checked, and never which one: not everyone in a channel may know. For the writer, it is told that the routine needs a review. If it answers only the phrase all the same, the phrase is posted.
- **A new attempt or a continuation** at a routine's answer. Whoever asked for it waits for an answer.

A quiet run passes the same checks as an answer about to be posted. If someone lost access, a source went or the agent left the channel meanwhile, the run ends without the mark. If a wiki page it read was edited meanwhile, it [reads the page again](postgres-agents.md#a-page-edited-meanwhile) first. It counts in the agent's usage, and Usage and limits lists it as any other run, for whoever reads the request there, and opens that request.

What the server doesn't tell apart from nothing new: a skill or an earlier thread that the agent can't open any more, a document in a folder that no run got anything from, a service that is ready and has no tool that only reads, and one that the run was offered and never asked for. [The routine's page](#what-its-page-says) says what it can look up by itself now.

The phrase is recognized in Portuguese, English and Turkish, whatever the case, accents or punctuation (`isNoNews` in `src/shared/routine-news.ts`). An agent whose instructions ask it to always report something still does.

### A source that went

Someone takes the wiki or a connected service from the agent, or lets into the channel a person who can't read a folder. The runs that used it aren't offered it any more, and nobody tells the agent, so they would go on ending with nothing new.

After the first run that can't look it up, the agent writes to whoever saved the routine last, in [their own conversation with it](postgres-agents.md): the routine can no longer look up everything it used to. That happens once, whatever the run came to. The next ones may end quietly again. If the source comes back, a run uses it and it goes again, that is another time.

- **Only they hear it.** In the channel the run goes as any other, also when it ends with nothing new, and whoever clicked Run now isn't told. Answering in the channel only this time would tell whoever just came in that there is something they can't read.
- **It never says what went,** of which kind, or how many. The routine's page says what is left.
- **A source counts once a run used it** and ended with an answer or with nothing new: the wiki when the agent looked something up there, a service when a reading went to it, a folder when the agent named it, or found or read a document of it. A folder or a service only seen in a list doesn't, nor does what a run that failed or was cancelled had read. A source that no run used is never mentioned.
- **It is forgotten** when the routine's request, agent or destination changes, and when someone else saves it: they may never have known of that source. Another name, other times, or turning it off and on keep it.
- **It waits** while whoever saved the routine [can no longer run it](#what-a-run-looks-up), or can't have a conversation with the agent, and while [every agent is paused](postgres-agents.md#pausing-every-agent).

`routine_used_sources` ([migration 0101](../db/migrations/0101_routine_used_sources.sql)) keeps which sources, by their ids, and nothing of what was read. `keepUsed` writes it with the answer of a run, and `tellLost` compares it with what the routine has after each run and deletes what it tells in the transaction of that message, both in `src/core/postgres/routine-used-sources.ts`. A run from before that migration left nothing there, so its routine says nothing of what it had lost by then.

## Its place among the answers

A run that looks things up can take 5 minutes, and more when it waits for its turn at a [subscription](postgres-agents.md#subscriptions). Meanwhile, runs never keep a message to an agent from being taken:

- **The person it runs for** may have three runs waiting or running. They don't count toward the [three answers](postgres-agents.md#queue-and-restart) that person may be waiting for, nor do those keep a run from starting.
- **The installation** makes two runs at once (`AGENT_LIMITS.routines` in `src/shared/agents.ts`). The other two of its four places are left for what people write. The runs that wait start in the order they came, each when another ends.
- **A new attempt** at a routine's answer is asked by a person, and counts as any other answer of theirs.

No run is lost for lack of room. A scheduled one over the three of its person stays due: the clock tries it again every 15 seconds, for as long as [a missed time](#dispatch-and-recovery) may still run. Run now is refused instead, and can be clicked again later.

Runs still wait for each other, and an account that answers one call at a time makes everyone wait for the calls ahead. Spread the times of your routines.

## Changed while it runs

Deleting a routine ends what it is running. So does a save, when someone turns it off or when the answer being written would no longer be the one it asks for:

- its request changed;
- its agent or its destination changed;
- someone else saved a shared one, even as it was. A run reads only what [both its people](#what-a-run-looks-up) may have, and now whoever wrote the request is another.

A run that was waiting or under way then posts nothing, looks nothing else up and calls the provider no more. Its place goes to the next one that waits. On the page and in the phone apps, whoever it ran for reads that the answer was cancelled because the routine was changed, turned off or deleted. A run that ends because someone lost access, or because what it read changed, says that instead, and so do the runs that a save had ended before the page told the two apart. The next run, on its schedule or with Run now, asks what the routine says by then. A provider can still charge for the call that was dropped.

- **Any other save ends nothing:** one that changes nothing, or only the name or the times. The request counts as the server keeps it, so spaces around it are no change.
- **One that was already off** isn't turned off by a save. That includes one that runs only once, which the clock turns off as its run starts: that run goes on when only the name or the date changes, or when the routine is turned on again. Another request still ends it, and so does turning the routine on and then off.
- **A new attempt** at an answer from before a change that ends the runs is refused, and so is continuing one that was cut. An open page, or a conversation open in a phone app, stops offering both once it hears of the change, and one that opens the conversation later doesn't offer them. One under way ends with the runs.
- **What was already posted** stays.
- **Nor do these end a run:** watching the routine or not, and another run of the same routine.
- **When whoever saved it leaves or is suspended,** the routine is turned off without being saved. Their own runs end. One that another administrator started goes on with [its request alone](#what-a-run-looks-up), if it had looked nothing up and taken no other message. Otherwise it ends too.

`outdatesRuns` in `src/core/postgres/routine-runs.ts` decides it for `saveRoutine`. A save that ends the runs adds one to `routines.revision` ([migration 0099](../db/migrations/0099_routine_revisions.sql)) and ends those answers in its own transaction (`endRuns`, in the same file), as `removeRoutine` does. They end as `refused` with reason `interrupted`, and those that lost access with `revoked`: the page tells them apart by it (`said` in `src/renderer/src/components/PostgresAgents.tsx`). The request of a run keeps the revision it began with, in `messages.routine_revision`, which no page gets. `stillAsked` compares the two before each call to the provider, each reading and the post, and for a new attempt. A request from before that migration has no revision and counts as 0, which every routine had until its next such save.

## Saved as its time comes

A save and the clock wait for each other, and each time still runs once:

- **A time the clock took while the save waited** doesn't come back. The next one counts from that run, also when someone clicked Run now before it and got their turn after it.
- **A time that came, and that the clock didn't take yet,** still runs, if the routine as it is saved has that time. Run now doesn't use it up either.
- **Otherwise,** the next time counts from the save.

The clock turns off a routine that runs only once as its run starts, and a page opened before that still shows it on. So the form says whether the routine was on as it opened (`wasEnabled` in `saveRoutine`). When the person didn't change that, the save leaves the routine on or off as it is by then, and a new name is only a new name. One exception, for a routine that by then runs only once: when the form showed it on, another time turns it on, since its own run usually turned it off. What counts is another time than the one the form opened with, which it also sends (`wasSchedule`), since someone else may have given the routine a new one meanwhile. Turning it on where it shows as off turns it on, as always.

A call without `wasEnabled` turns the routine on or off as `enabled` says. The phone apps and the pages from before it send none, and so do the buttons that only turn a routine on or off. Turning on one whose date already passed is refused.

A routine that ran its only time can be turned on again where it is, in the list and on its card, once it has a date still to come by the server's clock. Another date doesn't turn it on by itself: its form says that it is off. One with no date can be turned on at any time, and runs once more on its next day. One whose only date is over has no such button, and its form asks for a day and time still to come (`finished` and `canTurnOn` in `src/renderer/src/components/routines-view.ts`).

`nextTime` in `src/core/postgres/routines.ts` decides the next time, from the row that the save has locked.

## Dispatch and recovery

The server starts the clock only when an agent service is configured. It checks for due work at startup and every 15 seconds, up to 32 rows at a time. The clock advances through batches even if a busy queue keeps some rows due. It drains a dispatch already in progress at shutdown. The server's [instance lock](server.md) keeps another server off the database during normal operation.

The conversation turn checks the stored owner, destination, permissions and exact due time under lock. Saving the message, queuing the agent and advancing the deadline use one transaction. A second attempt for that same deadline has no effect. Manual runs leave the next deadline in place. Each manual click can start a separate request.

While [every agent is paused](postgres-agents.md#pausing-every-agent) the clock runs nothing and a manual run is refused. Routines can still be created and changed. What came due meanwhile is treated as after downtime.

After downtime only the latest missed time is eligible. A delay over two minutes marks the run late. A slot over 12 hours old passes without posting. A failed permission check pauses the routine. After access returns, review and enable the schedule to resume it. Older records without a schedule also appear paused until someone saves them. A queue failure rolls back the message and deadline together. A provider failure after commit follows the [usual reply rules](postgres-agents.md). The agent's note says what happened and, when another run may help, that the routine runs again at its next time or with Run now. It asks nobody to repeat the request, since nobody is there.

The scheduled agent alone receives the request, including when the prompt mentions someone else. A DM routine sends its prompt without previous messages, personal notes or the DM summary. A channel routine takes the channel's recent messages that [both its people read](#what-a-run-looks-up). [What it looks up](#what-a-run-looks-up) comes on top of that. The server checks access again before dispatch and before posting. Taking the agent out of the channel can prevent an answer, and so can [changing or deleting the routine](#changed-while-it-runs). A provider can still charge for work already sent.
