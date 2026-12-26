import { describe, expect, test } from 'vitest'
import { InviteDraft, InviteRights, InviteTeam, NewInvite, OpenInvite, inviteLink, pickable } from '../Invites'
import { Agent, Conversation, Person, type JSON } from '../Models'
import { Pairing } from '../Pairing'
import { Incoming } from '../Wire'

const code = 'AbCdEfGhIjKlMnOpQrStUv'
const invite = (extra: Record<string, JSON> = {}) =>
  OpenInvite.decode({ id: 'h1', role: 'member', about: '', createdBy: 'p1', createdAt: 1, expiresAt: 2, expired: false, ...extra })

const scoping = new InviteRights({ role: 'owner', permissions: ['invite_members'] })
const open = new InviteRights({ role: 'member', permissions: ['invite_members'] })

/** Inviting someone (src/server/postgres-people.ts), as the page does it (PeopleRoles.tsx). */
describe('InvitesTests', () => {
  test('only the owner invites an administrator, and handles an invite made for one', () => {
    const owner = InviteRights.decode({ id: 'p1', role: 'owner', roles: [], permissions: ['invite_members'] })
    const admin = InviteRights.decode({ id: 'p2', role: 'admin', roles: [], permissions: ['invite_members'] })
    expect(owner.roles).toEqual(['member', 'admin'])
    expect(admin.roles).toEqual(['member'])
    const forAdmin = invite({ role: 'admin' })
    expect(owner.handles(forAdmin) && owner.renews(forAdmin)).toBe(true)
    expect(admin.handles(forAdmin) || admin.renews(forAdmin)).toBe(false)
    expect(admin.handles(invite()) && admin.renews(invite())).toBe(true)
  })

  test('a member invites only with the permission, and never while what they see is cut down', () => {
    const plain = new InviteRights({ role: 'member', permissions: ['post'] })
    const inviter = new InviteRights({ role: 'member', permissions: ['invite_members'] })
    const limited = inviter.within(true)
    expect(plain.reads || plain.issues).toBe(false)
    expect(inviter.reads && inviter.issues && !inviter.scopes).toBe(true)
    expect(limited.reads && !limited.issues && !limited.renews(invite()) && limited.handles(invite())).toBe(true)
  })

  test("an invite the reader can't renew says so", () => {
    expect(new InviteRights({ role: 'owner', permissions: ['invite_members'] }).renews(invite({ canRenew: false }))).toBe(false)
  })

  test("the open invites come as the server lists them, and one it can't read is refused", () => {
    const i = invite({ name: 'Júlia', email: 'julia@example.com', mail: 'failed', teams: ['Vendas'], expired: true })
    expect([i.name, i.email, i.mail, i.teams, i.expired, i.canRenew]).toEqual(['Júlia', 'julia@example.com', 'failed', ['Vendas'], true, true])
    expect([invite().name, invite().email, invite().mail, invite().teams]).toEqual([null, null, null, []])
    expect(invite({ mail: 'other' }).mail).toBeNull()
    expect(() => OpenInvite.list([{ role: 'member' }])).toThrow()
  })

  test("what goes up is only what was filled in, and a member's access always goes with whoever may set it", () => {
    const none = { mode: 'picked', sectors: [], agents: [], channels: [] }
    expect(new InviteDraft().params(scoping)).toEqual({ role: 'member', access: none })
    expect(new InviteDraft({ name: ' Júlia ', about: ' financeiro ', email: ' j@example.com ', seesAll: true, agents: ['a1'], teams: ['t1'] }).params(scoping)).toEqual({
      role: 'member',
      name: 'Júlia',
      about: 'financeiro',
      email: 'j@example.com',
      access: { mode: 'all', sectors: [], agents: [], channels: [] },
      teams: ['t1'],
    })
    expect(new InviteDraft({ agents: ['a1'], channels: ['c1'] }).params(scoping).access).toEqual({ ...none, agents: ['a1'], channels: ['c1'] })
    expect(new InviteDraft({ agents: ['a1'] }).params(open)).toEqual({ role: 'member' })
  })

  test("an administrator's invite carries no access and no team: they see everything", () => {
    expect(new InviteDraft({ role: 'admin', agents: ['a1'], teams: ['t1'] }).params(scoping)).toEqual({ role: 'admin' })
  })

  test('a choice that is gone holds the invite instead of being dropped', () => {
    const d = new InviteDraft().flip('agents', 'a1').flip('channels', 'c1')
    expect(d.agents.length === 1 && d.flip('agents', 'a1').agents.length === 0).toBe(true)
    const here = { agents: [new Agent({ id: 'a1', name: 'Ana' })], channels: [new Conversation({ id: 'c1' })], teams: [] }
    expect(d.stale(here)).toBe(false)
    expect(d.stale({ ...here, channels: [] })).toBe(true)
    expect(d.copy({ seesAll: true }).stale({ agents: [], channels: [], teams: [] })).toBe(false)
    expect(d.copy({ role: 'admin' }).stale({ agents: [], channels: [], teams: [] })).toBe(false)
  })

  test('only released agents and open channels can be given', () => {
    const agents = Agent.list([{ id: 'a1' }, { id: 'a2', testing: true }, { id: 'a3', archived: true }, { id: 'a4', kind: 'tuca' }])
    const channels = Conversation.list([
      { id: 'c1', kind: 'channel' },
      { id: 'c2', kind: 'channel', people: ['p1'] },
      { id: 'c3', kind: 'channel', pair: true },
      { id: 'c4', kind: 'channel', archived: true },
      { id: 'c5', kind: 'dm' },
    ])
    const p = pickable(agents, channels, [])
    expect(p.agents.map((a) => a.id)).toEqual(['a1'])
    expect(p.channels.map((c) => c.id)).toEqual(['c1'])
  })

  test('only the teams this person may add people to are offered', () => {
    const teams = InviteTeam.list([
      { id: 't1', name: 'Vendas', right: 'edit', agents: ['a1'], channels: [] },
      { id: 't2', name: 'Suporte', right: 'people', agents: [], channels: [] },
      { id: 't3', name: 'RH', right: 'read' },
    ])
    expect(InviteTeam.offered(teams).map((x) => x.id)).toEqual(['t1', 't2'])
    expect(teams.map((x) => x.gives)).toEqual([true, false, false])
  })

  test('an invite is called by its name, or else by what tells it from the others', () => {
    const all = { name: ' Júlia ', about: ' financeiro ', email: 'j@example.com' }
    expect(invite(all).whom).toBe('Júlia')
    expect(invite({ ...all, name: ' ' }).whom).toBe('financeiro')
    expect(invite({ email: 'j@example.com' }).whom).toBe('j@example.com')
    expect(invite().whom).toBeNull()
  })

  test("the summary says the access that was asked, and only a member's teams", () => {
    const teams = InviteTeam.list([{ id: 't1', name: 'Vendas', right: 'edit' }, { id: 't2', name: 'Suporte', right: 'edit' }])
    const d = new InviteDraft({ about: ' financeiro ', teams: ['t2'] })
    expect(d.summary(scoping, teams)).toEqual({ role: 'member', about: 'financeiro', sees: 'picked', teams: ['Suporte'] })
    expect(d.copy({ seesAll: true }).summary(scoping, teams).sees).toBe('all')
    expect(d.summary(open, teams).sees).toBeNull()
    expect(d.copy({ role: 'admin' }).summary(scoping, teams)).toEqual({ role: 'admin', about: 'financeiro', sees: null, teams: [] })
  })

  test("the link is the page's, and opens the join", () => {
    const link = inviteLink('https://ana.example.com', code)
    expect(link).toBe(`https://ana.example.com/?invite=${code}`)
    expect(Pairing.parse(`Entre por aqui\n${link}`)).toEqual(new Pairing({ origin: 'https://ana.example.com', invite: code }))
    expect(inviteLink('https://ana.example.com', 'short')).toBeNull()
  })

  test('a new invite never shows its code in a log', () => {
    const made = NewInvite.decode({ id: 'h2', code, expiresAt: 9, mail: 'waiting' })
    expect([made.code, made.mail]).toEqual([code, 'waiting'])
    expect(`${made}`).not.toContain(code)
    expect(JSON.stringify(made)).not.toContain(code)
    expect(() => NewInvite.decode({ id: 'h2' })).toThrow()
  })

  test('news of the invites come down the stream', () => {
    const i = Incoming.parse('message', '{"event":{"type":"invites"}}')
    expect(i?.kind === 'event' && i.event.kind).toBe('invites')
  })

  test('a person whose view is cut down reads so, an admin never', () => {
    const access = { mode: 'picked', sectors: [], agents: [], channels: [] }
    expect(Person.decode({ id: 'p', role: 'member', access }).limited).toBe(true)
    expect(Person.decode({ id: 'p', role: 'admin', access }).limited).toBe(false)
    expect(Person.decode({ id: 'p', role: 'member' }).limited).toBe(false)
  })

  test('anything written or chosen is something to lose', () => {
    expect(new InviteDraft().dirty).toBe(false)
    expect(new InviteDraft({ name: '  ' }).dirty).toBe(false)
    for (const f of [{ name: 'J' }, { about: 'x' }, { email: 'j' }, { agents: ['a1'] }, { channels: ['c1'] }, { teams: ['t1'] }, { seesAll: true }, { role: 'admin' as const }]) {
      expect(new InviteDraft(f).dirty, JSON.stringify(f)).toBe(true)
    }
  })

  test('the form asks what a member sees of whoever may say it, and of no one else', () => {
    const [owner, admin, member] = ['owner', 'admin', 'member'].map((role) => new InviteRights({ role, permissions: ['invite_members'] }))
    const asks = [owner, admin, member].map((r) => new InviteDraft().asksAccess(r))
    expect(asks).toEqual([true, true, false])
    expect(new InviteDraft({ role: 'admin' }).asksAccess(owner)).toBe(false)
  })
})
