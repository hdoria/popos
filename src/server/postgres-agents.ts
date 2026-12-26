// Agents in the web chat on PostgreSQL (docs/postgres-agents.md, #35): the page's methods for them, what the
// opening says of them, and the news a person's pages hear of the replies they asked for. The rules are the
// domain's (src/core/postgres/agents.ts, agent-replies.ts), each read again from the database with the id the
// server's sign-in found: nothing here trusts what a page says of its person, role or permissions.
//
// - openDm: the person's own DM with an agent they see, the same one every time.
// - deleteAgent: remove an archived agent permanently, for the owner or an administrator.
// - archiveAgent: set an agent aside or restore it, leaving its history in place.
// - releaseAgent: give the team an agent made in test (createAgent's `testing`), which only those who manage agents see.
// - createAgent, updateAgent: name, @handle, role, look (null: the one made from its id), effort, instructions and whether it reads the team wiki (`wiki`: 'none' or
//   'read'; a new agent doesn't unless asked, an update without it keeps it), by whoever may manage agents. Every
//   page whose person sees the agent hears of it after the commit (an `agent` event), with its instructions only for
//   those who manage agents.
// - agentReplies: the replies this person asked for in a conversation they read. As one changes (queued, with the
//   service, answered, failed or cancelled) their pages hear it (`agent_replies`), after the change committed. With
//   them, for whoever chooses a channel's lead, what keeps it from answering there (channel-routing.ts).
// - cancelAgentReply: whoever asked stops their own reply while it waits or is with the service, in a conversation
//   they still read; anyone else's id is not found. Only their pages hear it, after the commit.
// - pauseAgents: the owner or an administrator stops every agent at once, or lets them work again
//   (src/core/postgres/agent-pause.ts). Every page hears it (`agents_paused`), and the opening's settings say it.
// - decideApproval: whoever asked approves or refuses what an agent's answer proposed (a closed channel with only
//   them in it, src/core/postgres/tool-approvals.ts), as it rides on their reply. Nothing is approved for good
//   (`always`, `askEach`): each proposal is decided once, by that person alone. Their pages hear it after the commit.
// - agentMemories, editAgentMemory, removeAgentMemory: what agents keep of the conversations this person reads
//   (src/core/postgres/agent-memories.ts). One deleted takes its words from the card of whoever approved it.
// - The opening's `postgres.agents` and the `agent_access` event: whether agents answer on this server, and whether
//   the person manages them. A page uses them to offer what the server would allow, never to decide.
//
// Talking to an agent is sendMessage: a message in an agent's DM, or one naming agents by @handle in a channel,
// queues their replies in its own transaction (src/core/postgres/chat.ts). Without an AI service the message
// stands and nothing is queued. The service is the agent's or the installation's choice (src/core/postgres/ai-services.ts): no page picks its address, model
// or key, and none of its errors reach a page.
import type { Pool } from 'pg'
import { permissionsIn } from '../core/postgres/administration'
import { AgentMemories } from '../core/postgres/agent-memories'
import type { AgentReplies } from '../core/postgres/agent-replies'
import { type PostgresAgents, presentPerson } from '../core/postgres/agents'
import type { PostgresChat } from '../core/postgres/chat'
import type { ToolApprovals } from '../core/postgres/tool-approvals'
import { visibleAgents } from '../core/postgres/agent-rows'
import { Refusal } from '../core/postgres/refusal'
import { transaction } from '../core/postgres/transaction'
import { AgentRefusal, type AgentRefusalCode, refuseAgent } from '../shared/agents'
import { L } from '../shared/lang'
import { limitError, paramsError } from '../shared/rpc-shapes'
import type { CoreEvent, Method, Params } from '../shared/rpc'
import type { Person } from '../shared/types'

export const AGENT_METHODS = ['openDm', 'createAgent', 'updateAgent', 'releaseAgent', 'archiveAgent', 'deleteAgent', 'agentReplies', 'cancelAgentReply', 'pauseAgents', 'retryAgentReply', 'continueAgentReply', 'decideApproval', 'answerQuestion', 'answerDecision', 'submitDecisions', 'cancelQuestion', 'agentMemories', 'editAgentMemory', 'removeAgentMemory'] as const satisfies readonly Method[]

type Answer = (call: { person: Person; params: unknown; now: number }) => Promise<unknown>

// The words a page shows for each refusal, in the server's language.
const REFUSAL_TEXT: Record<AgentRefusalCode, string> = {
  'not-allowed': 'server.postgresAgents.notAllowed',
  'not-found': 'server.postgresAgents.notFound',
  'archive-first': 'server.postgresAgents.archiveFirst',
  'no-search': 'server.postgresAgents.noSearch',
  invalid: 'server.postgresAgents.invalid',
  'name-taken': 'server.postgresAgents.nameTaken',
  'too-long': 'server.postgresAgents.tooLong',
  busy: 'server.postgresAgents.busy',
  limit: 'server.postgresAgents.limit'
}

export const agentRefusalText = (error: AgentRefusal): string => L(REFUSAL_TEXT[error.code])

// A call's params in the shape its method takes, or a Refusal the page shows.
function checked<M extends (typeof AGENT_METHODS)[number]>(method: M, params: unknown): Params<M> {
  const wrong = paramsError(method, params) ?? limitError(method, params)
  if (wrong) throw new Refusal(wrong)
  // A phone sends no params at all rather than empty ones.
  const given: unknown = params ?? {}
  return given as Params<M>
}

export class PostgresAgentPages {
  // One read of a person's replies in a conversation at a time, so their pages hear them in the order they changed.
  private readonly reading = new Map<string, Promise<void>>()
  private pauseRevision = 0

  constructor(
    private readonly pool: Pool,
    private readonly o: { chat: PostgresChat; agents: PostgresAgents; replies: AgentReplies; tools: ToolApprovals; reopen?: (personId: string) => void; manages?: (personId: string) => void; tell?: (event: CoreEvent) => void; log: (what: string, error: unknown) => void }
  ) {}

  // The methods a page calls, each checked for its shape before the domain checks who may.
  methods(): [Method, Answer][] {
    const { agents, replies, tools } = this.o
    const memories = new AgentMemories(this.pool)
    return [
      ['agentMemories', async ({ person, params }) => await memories.list(person.id, checked('agentMemories', params).agentId)],
      ['editAgentMemory', async ({ person, params, now }) => {
        const p = checked('editAgentMemory', params)
        const { conversationId, keptBy } = await memories.edit(person.id, p.id, p.text, now)
        this.changed(keptBy, conversationId)
      }],
      ['removeAgentMemory', async ({ person, params, now }) => {
        const { conversationId, keptBy } = await memories.remove(person.id, checked('removeAgentMemory', params).id, now)
        this.changed(keptBy, conversationId)
      }],
      ['openDm', async ({ person, params, now }) => (await agents.openDm(person.id, checked('openDm', params).agentId, now)).id],
      [
        'createAgent',
        async ({ person, params, now }) => {
          const p = checked('createAgent', params)
          return agents.create(person.id, { ...(p.testing === undefined ? {} : { testing: p.testing }), name: p.name, ...(p.handle != null ? { handle: p.handle } : {}), ...(typeof p.role === 'string' ? { role: p.role } : {}), ...(p.look === undefined ? {} : { look: p.look }), ...(p.effort === undefined ? {} : { effort: p.effort }), ...(p.instructions != null ? { instructions: p.instructions } : {}), ...(p.wiki !== undefined ? { wiki: p.wiki } : {}), ...(p.ai === undefined ? {} : { ai: p.ai }), ...(p.first === undefined ? {} : { first: p.first }) }, now)
        }
      ],
      [
        'updateAgent',
        async ({ person, params, now }) => {
          const p = checked('updateAgent', params)
          return agents.update(person.id, p.id, { ...(p.name != null ? { name: p.name } : {}), ...(p.handle != null ? { handle: p.handle } : {}), ...(typeof p.role === 'string' ? { role: p.role } : {}), ...(p.look === undefined ? {} : { look: p.look }), ...(p.effort === undefined ? {} : { effort: p.effort }), ...(p.instructions != null ? { instructions: p.instructions } : {}), ...(p.wiki !== undefined ? { wiki: p.wiki } : {}), ...(p.web === undefined ? {} : { web: p.web }), ...(p.webSearch === undefined ? {} : { webSearch: p.webSearch }), ...(p.ai === undefined ? {} : { ai: p.ai }) }, now)
        }
      ],
      ['archiveAgent', async ({ person, params, now }) => {
        const p = checked('archiveAgent', params)
        for (const id of await agents.archive(person.id, p.id, p.archived, now)) this.o.reopen?.(id)
      }],
      ['releaseAgent', async ({ person, params, now }) => {
        for (const id of await agents.release(person.id, checked('releaseAgent', params).id, now)) {
          this.o.reopen?.(id)
        }
      }],
      ['deleteAgent', async ({ person, params, now }) => agents.delete(person.id, checked('deleteAgent', params).id, now)],
      ['agentReplies', async ({ person, params }) => replies.replies(person.id, checked('agentReplies', params).conversationId)],
      ['answerQuestion', async ({ person, params, now }) => {
        const p = checked('answerQuestion', params)
        await this.o.chat.answerQuestion(person.id, p.id, p.text, now)
      }],
      ['answerDecision', async ({ person, params, now }) => {
        const p = checked('answerDecision', params)
        await replies.changeQuestion(person.id, p.messageId, p, now)
      }],
      ['submitDecisions', async ({ person, params, now }) => {
        const p = checked('submitDecisions', params)
        await this.o.chat.answerQuestion(person.id, p.messageId, p.answers, now)
      }],
      ['cancelQuestion', async ({ person, params, now }) => replies.changeQuestion(person.id, checked('cancelQuestion', params).messageId, null, now)],
      ['cancelAgentReply', async ({ person, params, now }) => replies.cancel(person.id, checked('cancelAgentReply', params).id, now)],
      ['pauseAgents', async ({ person, params, now }) => {
        const { paused } = checked('pauseAgents', params)
        const revision = await replies.pause(person.id, paused, now)
        // Two changes can answer out of the order they committed in: pages keep the last one committed. One that
        // committed with its confirmation lost told no one: asking again does.
        if (revision <= this.pauseRevision) {
          return
        }
        this.pauseRevision = revision
        this.o.tell?.({ type: 'agents_paused', paused })
      }],
      ['retryAgentReply', async ({ person, params, now }) => {
        const p = checked('retryAgentReply', params)
        await replies.retry(person.id, p.id, p.note, now)
      }],
      ['continueAgentReply', async ({ person, params, now }) => replies.continue(person.id, checked('continueAgentReply', params).id, now)],
      [
        'decideApproval',
        async ({ person, params, now }) => {
          const p = checked('decideApproval', params)
          if (p.always || p.askEach) throw new Refusal(L('server.toolApprovals.onceOnly'))
          await tools.decide(person.id, p.id, p.decision, now, p.texts ?? undefined)
        }
      ]
    ]
  }

  // After a change of who may do what (PostgresChatPages.peopleChanged): each of these people hears whether they
  // manage agents now and the agents they see, their instructions only if they do, read together. The news goes
  // through the chat's queue, after any agent change committed before it was read, and a round read before another
  // never follows it to a person: a slow read from before a permission was taken away can't bring it back. Each
  // person is read apart and at once, so no one waits for another's read.
  async refresh(people: readonly Person[], current: () => boolean): Promise<void> {
    await Promise.all(
      people.map(async (person) => {
        let events: CoreEvent[]
        let tested = false
        try {
          let revision: number
          do {
            revision = this.o.agents.revision
            ;({ events, tested } = await this.news(person))
          } while (current() && revision !== this.o.agents.revision)
        } catch (error) {
          if (!(error instanceof AgentRefusal)) this.o.log('agents', error)
          events = [{ type: 'agent_access', access: { service: this.o.replies.service(), manage: false } }]
        }
        // A newer permission change can already have committed while its reads are still pending.
        if (!current()) return
        if (tested) {
          this.o.manages?.(person.id)
        }
        this.o.chat.announce(events.map((event) => ({ to: person.id, event })))
      })
    )
  }

  // What this person may do with agents and the agents they see, in one read. `tested`: they manage agents, and talked to
  // one that is in test.
  private news(person: Pick<Person, 'id'>): Promise<{ events: CoreEvent[]; tested: boolean }> {
    return transaction(
      this.pool,
      async (c) => {
        const actor = (await presentPerson(c, person.id)) ?? refuseAgent('not-allowed')
        const manage = (await permissionsIn(c, actor.id)).includes('manage_agents')
        const agents = await visibleAgents(c, actor, manage)
        const dms = manage ? await c.query("SELECT 1 FROM conversations d JOIN agents a ON a.id = d.name AND a.testing WHERE d.kind = 'dm' AND d.owner = $1 LIMIT 1", [actor.id]) : undefined
        return {
          events: [{ type: 'agent_access', access: { service: this.o.replies.service(), manage } }, ...agents.map((agent): CoreEvent => ({ type: 'agent', agent }))],
          tested: dms?.rowCount === 1
        }
      },
      'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'
    )
  }

  forget(personId: string, conversationId: string): void {
    this.reading.delete(`${personId} ${conversationId}`)
  }

  // A reply of this person's changed there: their pages hear their replies in that conversation, after what was
  // queued before for it. Someone who no longer reads it hears nothing.
  changed(personId: string, conversationId: string): void {
    const key = `${personId} ${conversationId}`
    const next: Promise<void> = (this.reading.get(key) ?? Promise.resolve()).then(async () => {
      try {
        const replies = await this.o.replies.replies(personId, conversationId)
        if (this.reading.get(key) !== next) return
        this.o.chat.announce([{ to: personId, event: { type: 'agent_replies', conversationId, replies } }], conversationId)
      } catch (error) {
        if (!(error instanceof AgentRefusal)) this.o.log('agentReplies', error)
      }
    })
    this.reading.set(key, next)
    void next.then(() => {
      if (this.reading.get(key) === next) this.reading.delete(key)
    })
  }
}
