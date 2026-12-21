# Scheduled routines on PostgreSQL

Open Operations and choose Routines. Pick an active agent, a destination and a time. The server uses its own time zone, shown in the editor. Keep that zone stable across restarts. You can choose a date, a single run, weekdays with one or more times, or a day of the month. External triggers still require a connector.

## Who can run one

A personal routine belongs to one person. Even an administrator cannot inspect someone else's personal schedule. The person chooses the agent's DM or a channel they read with that agent pinned. **In a channel, the name, request and answer become part of the channel history**, even for a personal routine. Deleting the schedule leaves those messages in place.

An owner or administrator can create a shared routine for a channel. People who see both the channel and the agent can see the schedule and subscribe. The server returns only the caller's own subscription. Moving the schedule to another channel clears subscriptions. The agent replies in a thread. Only subscribers who can still read the channel get an unread marker for the answer. A personal routine can mark the answer unread for its owner.

The last administrator to save a shared routine is the person whose permissions the clock checks. A manual run uses the person who clicks Run now. A person leaving the team pauses their schedules. Another administrator can review and save a shared one. Purging private data removes personal schedules, including those that posted in channels. The [restore proof](postgres-restore.md) pauses all schedules.

## Dispatch and recovery

The server starts the clock only when an agent service is configured. It checks for due work at startup and every 15 seconds, up to 32 rows at a time. The clock advances through batches even if a busy queue keeps some rows due. It drains a dispatch already in progress at shutdown. The server's [instance lock](server.md) keeps another server off the database during normal operation.

The conversation turn checks the stored owner, destination, permissions and exact due time under lock. Saving the message, queuing the agent and advancing the deadline use one transaction. A second attempt for that same deadline has no effect. Manual runs leave the next deadline in place. Each manual click can start a separate request.

After downtime only the latest missed time is eligible. A delay over two minutes marks the run late. A slot over 12 hours old passes without posting. A failed permission check pauses the routine. After access returns, review and enable the schedule to resume it. Older records without a schedule also appear paused until someone saves them. A queue failure rolls back the message and deadline together. A provider failure after commit follows the [usual reply rules](postgres-agents.md).

The scheduled agent alone receives the request, including when the prompt mentions someone else. A DM routine sends its prompt without previous messages, personal notes or the DM summary. A channel routine can use the channel context available to the caller. Routines have no file access, knowledge tools, follow-up questions or action tools. The server checks access again before dispatch and before posting. Taking the agent out of the channel, deleting the routine or changing its destination can prevent an answer. A provider can still charge for work already sent.
