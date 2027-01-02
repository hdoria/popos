import { L } from '../../../shared/lang'
import { usedShare } from '../../../shared/limits'
import { headsOf, sectorName, sectorOf } from '../../../shared/org'
import { isWaiting, mineIn, notWentUp, waitingIn, waitingTitle, type Waiting } from './waiting'
import { memo, useCallback, useMemo, useState, type HTMLAttributes, type ReactNode } from 'react'
import {
  agentById,
  archiveAgent,
  isWorking,
  messagesIn,
  makeAgent,
  openTuca,
  isTeam,
  conversationRevision,
  deleteConversation,
  getState,
  openPair,
  personName,
  toast,
  restoreChannel,
  markRead,
  navigate,
  openDialog,
  openDm,
  pinMiniApp,
  shortcut,
  pauseAgents,
  updateSettings,
  useStore,
  amAdmin,
  amOwner,
  canEditChannel,
  initials,
  personById,
  roleLabel,
  teamMode,
  youPerson,
  windowless,
  canInvite,
  inviteFor,
  pendingInvites,
  useInvites,
  type Agent,
  type Conversation,
  type Invite,
  type Message,
  type Person,
  type State
} from '../store'
import { saidAt } from '../../../shared/types'
import { stillWaits } from '../../../shared/run-progress'
import { addGroup, arrange, moveChannel, nudgeChannel, removeGroup, renameGroup, type ChannelLayout } from '../../../shared/channel-layout'
import { moveBefore, nudge, ordered } from '../../../shared/list-order'
import { channelHandle } from '../channel-handle'
import { firstLetters } from '../initials'
import { sortClass, useHoldReorder, type HoldReorder } from '../reorder'
import { call } from '../rpc'
import { SurveyLine } from './Feedback'
import { ContextMenu, confirmDialog, type MenuItem, type MenuState } from './Dialogs'
import { FoldToggle, useFold } from './Fold'
import { MissionsCard, useSidebarParts } from './Missions'
import { UpdateNote } from './Update'
import { message as errorText } from './Invite'
import { SidebarFoot, WorkspaceMenu } from './Workspaces'
import { useDesktopLayout } from './DesktopBar'
import { pressOnce } from '../held-key'
import { Rail } from './Rail'
import { Landscape } from './Landscape'
import { useSkin } from '../skin'
import { chatDrop } from './Conversation'
import { Glyph } from './Hubs'
import { AgentAvatar, Icon, MeAvatar, TucaMark, useJustEnded } from './ui'
import { setChannelHidden, setHidden, useAvailable, useHidden, useHiddenChannels } from './sidebar-top'
import { TourOffer } from './Coach'
import { MiniAppMark } from './MiniApp'
import { canRevoke } from './People'
import { cancelInvite, inviteDates, inviteSummary, renewAndShow } from './InviteFlow'
import { onPostgres, serves } from '../served'
import { managesAgents, useAgentAccess, useAgentBusy } from '../postgres-agents'
import { openAgentSettings, useCanDeleteAgents } from './AgentArchive'
import { talkTo } from './PostgresAgents'

// Every face in the sidebar, the Tuca's and the people's too: who is on the team stands out from the menu,
// whose rows keep their small icons (styles.css).
const FACE_SIZE = 34

// The Tuca is a screen, not one of the agents, but he sits first in their list: the one who passes
// a request to whoever does it. Its role shows on hover, like theirs.
function TucaItem(): ReactNode {
  return (
    <button className="nav-item" data-coach="tuca" onClick={openTuca} title={L('ui.sidebar.askTucaHePassesItToWhoever')}>
      <TucaMark size={FACE_SIZE} />
      <span className="nav-item__label">Tuca</span>
      <span className="nav-item__meta nav-item__role">{L('ui.sidebar.routesYourRequests')}</span>
    </button>
  )
}

// The org chart, on the agents' heading: a way to see them all, not one of them.
function OrgButton(): ReactNode {
  const active = useStore((s) => s.view?.kind === 'org')
  return (
    <button data-use="org_chart" className={`icon-btn icon-btn--sm agents-org ${active ? 'is-active' : ''}`} title={L('ui.sidebar.orgChartWhoAnswersToWhom')} aria-label={L('ui.sidebar.orgChart')} onClick={() => navigate({ kind: 'org' })}>
      <Glyph name="org" size={15} />
    </button>
  )
}

function Section({ id, label, unread = 0, waiting, action, children }: { id: string; label: string; unread?: number; waiting?: boolean; action?: ReactNode; children: ReactNode }): ReactNode {
  const { open, toggle } = useFold(`section:${id}`)
  return (
    <div className={`section ${open ? '' : 'is-folded'}`}>
      <div className="section__head">
        <FoldToggle open={open} onToggle={toggle}>
          {label}
        </FoldToggle>
        {/* A closed section still says when something in it is waiting. */}
        {!open && waiting && <WaitingMark title={L('ui.sidebar.agentIsWaitingForYouInHere')} />}
        {!open && unread > 0 && (
          <span key={unread} className="badge badge--soft">
            {unread}
          </span>
        )}
        {action}
      </div>
      {children}
    </div>
  )
}

// A group folds like the sections, in the same list (Fold.tsx), and keeps showing the channel you're in.
function GroupFold({ id, label, unread, waiting, head, naming, children }: { id: string; label: string; unread: number; waiting?: boolean; head: HTMLAttributes<HTMLDivElement>; naming?: ReactNode; children: ReactNode }): ReactNode {
  const { open, toggle } = useFold(`group:${id}`)
  return (
    <div className={`channel-group ${open ? '' : 'is-folded'}`}>
      {naming || (
        <div className="channel-group__head" {...head}>
          <FoldToggle open={open} onToggle={toggle}>
            {label}
          </FoldToggle>
          {!open && waiting && <WaitingMark title={L('ui.sidebar.agentIsWaitingForYouInHere')} />}
          {!open && unread > 0 && <span className="badge badge--soft">{unread}</span>}
        </div>
      )}
      {children}
    </div>
  )
}

const unreadIn = (conversations: { unread?: number }[]): number => conversations.reduce((sum, c) => sum + (c.unread ?? 0), 0)

// A still dot in the look's bright color, the one that means "you" all over the bar.
const WaitingMark = ({ title }: { title: string }): ReactNode => <span className="waiting-mark" role="img" title={title} aria-label={title} />

// Who waits on me in a conversation, as the hint says it: a string, so the sidebar redraws only when it changes.
// With a team, only what waits on me (my inbox), not a question to someone else or an approval for them.
// Alone, everything but a question on handed work that went up to whoever asked for it: that one answers
// it, or brings it to me in its own conversation, which is where it waits on me (once, not twice).
const mineOf = (s: State): { key: unknown; test: (m: Message) => boolean } => (teamMode(s) ? { key: s.inbox, test: mineIn(s.inbox) } : { key: s.delegations, test: notWentUp(s.delegations) })
const waitsIn = (s: State, conversationId: string): Waiting => waitingIn(messagesIn(s, conversationId), conversationId, mineOf(s))
const anyWaiting = (s: State, ids: string[]): boolean => ids.some((id) => isWaiting(waitsIn(s, id)))
const useWaitingTitle = (conversationId: string | undefined): string =>
  useStore((s) => (conversationId ? waitingTitle(waitsIn(s, conversationId), (agentId) => agentById(s, agentId)?.name ?? L('ui.sidebar.agent')) : ''))

// How many things wait on me in a conversation (questions and approvals), read once per change of its messages.
const counted = new WeakMap<Message[], { mine: unknown; n: number }>()
function waitingCount(s: State, conversationId: string): number {
  const list = messagesIn(s, conversationId)
  const { key, test } = mineOf(s)
  const had = counted.get(list)
  if (had && had.mine === key) return had.n
  const n = list.filter((m) => m.author.kind === 'agent' && (m.run?.status === 'waiting_input' || m.run?.status === 'waiting_approval') && test(m)).length
  counted.set(list, { mine: key, n })
  return n
}
const waitingTotal = (s: State, ids: string[]): number => ids.reduce((n, id) => n + (id ? waitingCount(s, id) : 0), 0)

// The Tuca's row, with what it can do besides opening: a right click or its "•••" opens a menu that
// takes it out of the sidebar (sidebar-top.ts).
function TucaRow({ onMenu }: { onMenu: (at: { x: number; y: number }, items: MenuItem[]) => void }): ReactNode {
  const more = L('ui.sidebar.moreOptionsToplabel', { topLabel: 'Tuca' })
  if (!serves('updateSettings')) return <div className="top-row tuca-row"><TucaItem /></div>
  const items = (): MenuItem[] => [
    { label: L('ui.sidebar.open'), icon: 'expand', onClick: openTuca },
    { label: L('ui.sidebar.takeOutOfTheSidebar'), icon: 'hide', onClick: () => setHidden('tuca', true) }
  ]
  return (
    <div
      className="top-row tuca-row"
      onContextMenu={(e) => {
        e.preventDefault()
        onMenu({ x: e.clientX, y: e.clientY }, items())
      }}
    >
      <TucaItem />
      <button
        type="button"
        className="icon-btn icon-btn--sm top-row__more"
        title={more}
        aria-label={more}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect()
          onMenu({ x: r.left, y: r.bottom + 4 }, items())
        }}
      >
        <Icon name="more" size={14} />
      </button>
    </div>
  )
}

// A place that only takes a drop (a list's end): no room at rest, awake while a row of its list is carried.
function DropZone({ sort, id, group, className }: { sort: HoldReorder; id: string; group?: string; className: string }): ReactNode {
  const live = sort.carrying(group)
  return <div className={`${className} drop-zone${live ? ' is-live' : ''}${live && sort.over === id ? ' is-over' : ''}`} {...sort.zoneProps(id, group)} />
}

// The agents grouped by sector (src/shared/org.ts), each head first; those in no sector last. No sectors: no groups.
// Within a sector, and the sectors themselves, in the person's order (agentOrder, sectorOrder).
interface AgentGroup {
  id: string
  name: string
  agents: Agent[]
}
function groupAgents(agents: Agent[], agentOrder?: string[], sectorOrder?: string[]): AgentGroup[] | null {
  const heads = headsOf(agents)
  if (!heads.length) return null
  const team = agents.filter(isTeam)
  const of = new Map(team.map((a) => [a.id, sectorOf(agents, a.id)?.id]))
  const groups: AgentGroup[] = heads.map((h) => ({ id: h.id, name: sectorName(h, L('ui.sidebar.sectorOf')), agents: ordered([h, ...team.filter((a) => a.id !== h.id && of.get(a.id) === h.id)], agentOrder) }))
  const loose = ordered(team.filter((a) => !of.get(a.id)), agentOrder)
  if (loose.length) groups.push({ id: 'none', name: L('ui.sidebar.noSector'), agents: loose })
  return ordered(groups, sectorOrder)
}

// The name of a channel, or of the agent of a DM, as it is now. An open menu keeps its items from when it opened, and the
// name may have changed since: what it asks reads it again. None: it is gone, and there is nothing to ask.
const nameNow = (c: Conversation): string | undefined => {
  const s = getState()
  return c.kind === 'dm' ? agentById(s, c.name)?.name : s.conversations.find((now) => now.id === c.id)?.name
}

export function Sidebar(): ReactNode {
  const desktop = useDesktopLayout()
  const skin = useSkin()
  // Only what it draws: the whole state changes with every step an agent takes.
  const conversations = useStore((s) => s.conversations)
  const agents = useStore((s) => s.agents)
  const settings = useStore((s) => s.settings)
  const platform = useStore((s) => s.platform)
  const people = useStore((s) => s.people)
  const you = useStore((s) => s.you)
  // With a team: what waits on me, and only what my role may change.
  const team = teamMode({ people })
  const admin = amAdmin({ people, you })
  const owner = amOwner({ people, you })
  // On PostgreSQL agents are made in a dialog of their own (NewAgent.tsx) and edited on their page, by whoever the server says manages them
  // (postgres-agents.ts); elsewhere, on their page, by an admin.
  const agentAccess = useAgentAccess()
  const makesAgents = agentAccess ? managesAgents(admin) : admin && serves('saveAgent')
  const newAgent = (): void => (agentAccess ? openDialog({ kind: 'new-agent' }) : makeAgent())
  const me = youPerson({ people, you })
  // A new install's sidebar starts short and grows with the missions (Missions.tsx).
  const parts = useSidebarParts()
  const agentOf = (id: string): Agent | undefined => agents.find((a) => a.id === id)
  // A conversation between two people isn't a channel to list, and one set aside is out of the way.
  const channels = conversations.filter((c) => c.kind === 'channel' && !c.pair && !c.archived)
  const pairs = conversations.filter((c) => c.pair)
  // Everyone else here, each with our conversation when there is one; who just came in with my invite.
  const otherIn = (c: Conversation): string => c.people?.find((p) => p.id !== you)?.id ?? ''
  // Looked up once per draw. The list is drawn again at every unread count, and searching the pairs for each
  // person, then the people for each pair, grew with both of them at once.
  const pairOf = new Map<string, Conversation>()
  for (const c of pairs) {
    const other = otherIn(c)
    if (!pairOf.has(other)) {
      pairOf.set(other, c)
    }
  }
  const pairWith = (personId: string): Conversation | undefined => pairOf.get(personId)
  const others = people.filter((p) => p.id !== you)
  const here = new Set(others.map((p) => p.id))
  const joined = useStore((s) => (s.inbox.joined ?? []).map((j) => j.personId).join(' ')).split(' ')
  // Whoever may invite here (an admin, on a server): the invites waiting, and a row to make one.
  const inviting = useStore(canInvite)
  const waitingInvites = pendingInvites(useInvites(inviting))
  const setAside = conversations.filter((c) => c.kind === 'channel' && !c.pair && c.archived)
  const dms = conversations.filter((c) => c.kind === 'dm' && agentOf(c.name)?.kind !== 'tuca')
  // Each agent's DM with me: what its row opens, and where its unread, working and waiting come from.
  const dmOf = new Map<string, Conversation>()
  for (const c of dms) if (!dmOf.has(c.name) || c.owner === you) dmOf.set(c.name, c)
  const teamAgents = agents.filter(isTeam)
  const teamShown = ordered(teamAgents, settings.agentOrder)
  // An archived agent leaves the list for a group at its end, folded until opened: its row opens the DM
  // with it, or its page when there's none.
  // A deleted one stays only while there's a DM with it to read (like Slack), its name struck out.
  const restoresAgents = makesAgents && serves('archiveAgent')
  const deletesAgents = useCanDeleteAgents()
  const archived = agents.filter((a) => a.archived && a.kind !== 'tuca' && (dmOf.has(a.id) || (!a.deleted && (!agentAccess || restoresAgents))))
  const groups = useMemo(() => groupAgents(agents, settings.agentOrder, settings.sectorOrder), [agents, settings.agentOrder, settings.sectorOrder])
  const [menu, setMenu] = useState<MenuState>(null)
  const pinnedApps = useStore((s) => s.miniApps.filter((a) => a.pinned))
  const anyApps = useStore((s) => s.miniApps.length > 0)
  const view = useStore((s) => s.view)
  const closeMenu = useCallback(() => setMenu(null), [])
  const menuAt = useCallback((at: { x: number; y: number }, items: MenuItem[]) => setMenu({ ...at, items }), [])
  // The Tuca heads the agents unless the person took him out; the other items are the rail's (Rail.tsx).
  const hidden = useHidden()
  const showsTuca = useAvailable().includes('tuca') && !hidden.includes('tuca')
  const open = (e: React.MouseEvent, items: MenuItem[]): void => {
    e.preventDefault()
    setMenu(items.length ? { x: e.clientX, y: e.clientY, items } : null)
  }
  // The order and groups are the person's: the core only keeps them.
  const layout = settings.channelLayout
  const arranged = arrange(channels, layout)
  // A channel taken out of the sidebar (sidebar-top.ts) is back while something waits on the person in
  // it, or while it's the one open: values, so only a change redraws.
  const hiddenChannels = useHiddenChannels()
  const channelsBack = useStore((s) => hiddenChannels.filter((id) => (s.view?.kind === 'conversation' && s.view.id === id) || anyWaiting(s, [id])).join(' ')).split(' ')
  const channelShows = (id: string): boolean => !hiddenChannels.includes(id) || channelsBack.includes(id)
  // Folded, a section or group still says an agent waits on me in it: values, so only a change redraws.
  const channelsWaiting = useStore((s) => anyWaiting(s, channels.map((c) => c.id)))
  const waitingGroups = useStore((s) => arranged.groups.filter((g) => anyWaiting(s, g.channels.map((c) => c.id))).map((g) => g.id).join(' ')).split(' ')
  const dmsWaiting = useStore((s) => anyWaiting(s, dms.map((c) => c.id)))
  const whole: ChannelLayout = { loose: arranged.loose.map((c) => c.id), groups: arranged.groups.map((g) => ({ ...g, channels: g.channels.map((c) => c.id) })) }
  const saveLayout = (next: ChannelLayout): void => updateSettings({ channelLayout: next })
  const [naming, setNaming] = useState<string | null>(null)
  const newGroup = (channelId: string): void => {
    const id = crypto.randomUUID()
    saveLayout(moveChannel(channels, addGroup(layout, { id, name: L('ui.sidebar.newGroup') }), channelId, { group: id }))
    setNaming(id)
  }
  // Hold a row to pick it up, let go over the one it should come before (reorder.ts); Alt+↑/↓ steps it.
  // A channel dropped on a group's name goes last in that group; on a list's end, last in that list.
  const groupOf = (channelId: string): string | undefined => arranged.groups.find((g) => g.channels.some((c) => c.id === channelId))?.id
  const dropChannel = (id: string, before: string): void => {
    if (before.startsWith('grp:')) return saveLayout(moveChannel(channels, layout, id, { group: before.slice(4) }))
    if (before.startsWith('end:')) return saveLayout(moveChannel(channels, layout, id, { group: before === 'end:loose' ? undefined : before.slice(4) }))
    saveLayout(moveChannel(channels, layout, id, { group: groupOf(before), before }))
  }
  const channelSort = useHoldReorder({ group: 'channels', onDrop: dropChannel, onNudge: (id, by) => saveLayout(nudgeChannel(channels, layout, id, by)) })
  // The agents keep one order, as the list shows them, and a drop or a step stays in the row's sector.
  const agentList = groups ? groups.flatMap((g) => g.agents).filter((a, i, all) => all.findIndex((b) => b.id === a.id) === i) : teamShown
  const sectorOfRow = (agentId: string): string | undefined => groups?.find((g) => g.agents.some((a) => a.id === agentId))?.id
  // Dropped at a sector's end: just after its last agent, before whatever follows that one.
  const afterSector = (sector: string): string | undefined => {
    const last = groups?.find((g) => g.id === sector)?.agents.at(-1)?.id
    return last ? agentList[agentList.findIndex((a) => a.id === last) + 1]?.id : undefined
  }
  const agentSort = useHoldReorder({
    group: 'agents',
    onDrop: (id, before) => updateSettings({ agentOrder: moveBefore(agentList, null, id, before === 'end:agents' ? undefined : before.startsWith('end:') ? afterSector(before.slice(4)) : before) }),
    onNudge: (id, by) => updateSettings({ agentOrder: nudge(agentList, null, id, by, (a) => sectorOfRow(a) === sectorOfRow(id)) })
  })
  const sectorSort = useHoldReorder({
    group: 'sectors',
    onDrop: (id, before) => updateSettings({ sectorOrder: moveBefore(groups ?? [], settings.sectorOrder, id, before === 'end:sectors' ? undefined : before) }),
    onNudge: (id, by) => updateSettings({ sectorOrder: nudge(groups ?? [], settings.sectorOrder, id, by) })
  })
  // The delete permission is independent of whether the server saves sidebar preferences.
  const canDelete = (c: Conversation): boolean => {
    if (!serves('deleteConversation') || c.pair || (onPostgres() && !me)) return false
    if (c.kind === 'dm') return !onPostgres() || (c.owner ? c.owner === you : owner)
    return c.people ? canEditChannel({ people, you }, c) : admin
  }
  // Its "•••", on hover: open it, or take it out of the sidebar (or put it back).
  const channelShort = (c: (typeof channels)[number]): MenuItem[] => [
    { label: L('ui.sidebar.open'), icon: 'expand', onClick: () => navigate({ kind: 'conversation', id: c.id }) },
    channelHide(c)
  ]
  const channelHide = (c: (typeof channels)[number]): MenuItem =>
    hiddenChannels.includes(c.id)
      ? { label: L('ui.sidebar.putItBackInTheSidebar'), icon: 'eye', onClick: () => setChannelHidden(c.id, false) }
      : { label: L('ui.sidebar.takeOutOfTheSidebar'), icon: 'hide', onClick: () => setChannelHidden(c.id, true) }
  const channelRow = (c: (typeof channels)[number]): ReactNode =>
    channelShows(c.id) && (
      <div key={c.id} className={`channel-row${sortClass(channelSort, c.id)}`} {...(serves('updateSettings') ? channelSort.rowProps(c.id) : {})} onContextMenu={(e) => open(e, channelMenu(c))}>
        <ChannelItem id={c.id} name={c.name} label={c.label} unread={c.unread} closed={!!c.people} />
        {(serves('updateSettings') || canDelete(c)) && <button
          type="button"
          className="icon-btn icon-btn--sm channel-row__more"
          title={L('ui.sidebar.moreOptionsName', { name: c.name })}
          aria-label={L('ui.sidebar.moreOptionsName', { name: c.name })}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            setMenu({ x: r.left, y: r.bottom + 4, items: onPostgres() ? channelMenu(c) : channelShort(c) })
          }}
        >
          <Icon name="more" size={14} />
        </button>}
      </div>
    )
  // The wiki's curator reads every conversation; one can be kept out (a personal DM, say).
  const wikiItem = (id: string, on: boolean): MenuItem => ({
    label: on ? L('ui.sidebar.dontKeepInTheWiki') : L('ui.sidebar.keepInTheWikiAgain'),
    icon: 'layers',
    onClick: () => void call('setWikiCapture', { conversationId: id, on: !on })
  })
  // In a channel, an agent may join on its own when something is its to do (the core says who and why).
  const proactiveItem = (id: string, on: boolean): MenuItem => ({
    label: L('ui.sidebar.agentsJoinOnTheirOwn'),
    icon: 'spark',
    checked: on,
    onClick: () => void call('setProactive', { conversationId: id, on: !on })
  })
  // Each item only where the server answers what it does (served.ts).
  const channelMenu = (c: (typeof channels)[number]): MenuItem[] => withDelete(c, [
    ...(teamAgents.length > 0 && canEditChannel({ people, you }, c) && serves('setChannelMembers') ? [{ label: L('ui.sidebar.addOrRemoveAgents'), icon: 'users' as const, onClick: () => openDialog({ kind: 'members', id: c.id }) }] : []),
    ...(serves('renameChannel') ? [{ label: L('ui.sidebar.channelSettings'), icon: 'gear' as const, onClick: () => openDialog({ kind: 'settings', id: c.id }) }] : []),
    ...(team && (canEditChannel({ people, you }, c) || c.people) && serves('setChannelPeople') ? [{ label: L('ui.sidebar.whoReadsThisChannel'), icon: 'lock' as const, onClick: () => openDialog({ kind: 'channel-people', id: c.id }) }] : []),
    ...(c.unread ? [{ label: L('ui.sidebar.markAsRead'), icon: 'check' as const, onClick: () => markRead(c.id) }] : []),
    ...(!onPostgres() && canEditChannel({ people, you }, c) && serves('setWikiCapture', 'setProactive') ? [wikiItem(c.id, c.wikiCapture !== false), proactiveItem(c.id, c.proactive !== false)] : []),
    ...(serves('updateSettings') ? [channelHide(c), ...channelMenuRest(c)] : [])
  ])
  const channelMenuRest = (c: (typeof channels)[number]): MenuItem[] => [
    'separator',
    // Both ways to move a channel say which way they go with an arrow: a label alone reads as two dead
    // rows in a menu where every other command carries a glyph. (Upstream 0.2.45 lost the two icons.)
    { label: L('ui.sidebar.moveUp'), icon: 'up', onClick: () => saveLayout(nudgeChannel(channels, layout, c.id, -1)) },
    { label: L('ui.sidebar.moveDown'), icon: 'down', onClick: () => saveLayout(nudgeChannel(channels, layout, c.id, 1)) },
    ...arranged.groups.filter((g) => !g.channels.includes(c)).map((g): MenuItem => ({ label: L('ui.sidebar.moveToName', { name: g.name }), onClick: () => saveLayout(moveChannel(channels, layout, c.id, { group: g.id })) })),
    ...(arranged.groups.some((g) => g.channels.includes(c)) ? [{ label: L('ui.sidebar.takeOutOfTheGroup'), onClick: () => saveLayout(moveChannel(channels, layout, c.id, {})) }] : []),
    { label: L('ui.sidebar.newGroupWithThisChannel'), icon: 'plus', onClick: () => newGroup(c.id) }
  ]
  // One menu for an agent's row: what the DM's menu had and what the agent's had.
  const agentMenu = (agent: Agent, dm: Conversation | undefined): MenuItem[] => agent.deleted ? (dm ? dmMenu(dm) : []) : agentAccess ? [
    ...(!agent.archived ? [{ label: L('ui.sidebar.sendAMessage'), icon: 'send' as const, onClick: () => talkTo(agent.id) }] : []),
    ...((agent.archived ? restoresAgents : makesAgents) ? [{ label: agent.archived ? (deletesAgents ? L('ui.sidebar.nameSSettings', { name: agent.name }) : L('ui.sidebar.reactivate')) : L('ui.sidebar.edit'), icon: 'edit' as const, onClick: () => openAgentSettings(agent) }] : []),
    ...(dm ? dmMenu(dm) : [])
  ] : [
    { label: L('ui.sidebar.sendAMessage'), icon: 'send', onClick: () => void openDm(agent.id) },
    admin && !agent.archived
      ? { label: L('ui.sidebar.edit'), icon: 'edit', onClick: () => navigate({ kind: 'agent', id: agent.id }) }
      : { label: L('ui.sidebar.seeName', { name: agent.name }), icon: 'eye', onClick: () => navigate({ kind: 'agent', id: agent.id }) },
    ...(dm ? dmMenu(dm) : []),
    ...(admin && !agent.archived ? agentArchive(agent.id) : [])
  ]
  const dmMenu = (dm: Conversation): MenuItem[] => withDelete(dm, [
    { label: L('ui.sidebar.markAsRead'), icon: 'check', onClick: () => markRead(dm.id) },
    ...(!onPostgres() && serves('setWikiCapture') ? [wikiItem(dm.id, dm.wikiCapture !== false)] : [])
  ])
  const withDelete = (c: Conversation, items: MenuItem[]): MenuItem[] => {
    if (!canDelete(c)) return items
    const revision = conversationRevision(c.id)
    if (items.length) items.push('separator')
    items.push({
      label: c.kind === 'dm' ? L('ui.sidebar.deleteTheConversation') : L('ui.sidebar.deleteChannel'),
      icon: 'trash',
      danger: true,
      onClick: async () => {
        const name = nameNow(c)
        if (name === undefined || revision !== conversationRevision(c.id)) return
        const ok = await confirmDialog(c.kind === 'dm' ? {
          title: L('ui.sidebar.deleteTheConversationWith', { agentName: name }),
          body: onPostgres() ? L('ui.sidebar.deleteDmBody', { agentName: name }) : L('ui.sidebar.messagesAndRoutinesOfThis', { agentName: name }),
          confirm: L('ui.sidebar.deleteTheConversation2'),
          danger: true
        } : {
          title: L('ui.sidebar.deleteName', { name }),
          body: onPostgres() ? L('ui.sidebar.deleteChannelBody') : L('ui.sidebar.itsMessagesAndTheRoutines'),
          confirm: L('ui.sidebar.deleteName2', { name }),
          danger: true
        })
        // A removal or a new session while the dialog was open cancels the request.
        if (ok && revision === conversationRevision(c.id)) await deleteConversation(c.id)
      }
    })
    return items
  }
  const agentArchive = (agentId: string): MenuItem[] => [
    'separator',
    {
      label: L('ui.sidebar.archive'),
      icon: 'archive',
      onClick: () => {
        const agent = agentById(getState(), agentId)
        // Gone since the menu opened, or archived already (one deleted for good is too).
        if (!agent || agent.archived) {
          return
        }
        void confirmDialog({
          title: L('ui.sidebar.archiveAgentname', { agentName: agent.name }),
          body: L('ui.sidebar.itLeavesTheSidebarAndStops'),
          confirm: L('ui.sidebar.archiveAgentname2', { agentName: agent.name })
        }).then((ok) => {
          if (ok) void archiveAgent(agentId, true)
        })
      }
    }
  ]
  // `list`: the sector it moves within, for a row that can be picked up (not an archived one).
  const agentRow = (a: Agent, list?: string): ReactNode => {
    const dm = dmOf.get(a.id)
    return (
      <div
        key={a.id}
        className={`agent-row ${a.archived ? 'is-archived' : ''} ${a.deleted ? 'is-deleted' : ''}${list ? sortClass(agentSort, a.id) : ''}`}
        {...(list && serves('updateSettings') ? agentSort.rowProps(a.id, list) : {})}
        onContextMenu={(e) => open(e, agentMenu(a, dm))}
      >
        <AgentRow id={a.id} dm={dm?.id} unread={dm?.unread} owner={team && a.owner !== you ? personById({ people }, a.owner)?.name : undefined} />
      </div>
    )
  }

  const sidebarToggleLabel = desktop && (desktop.peek || (!desktop.collapsed && !desktop.focus)) ? L('ui.desktop.collapse') : L('ui.desktop.expand')

  return (
    <aside className="sidebar">
      {/* The top of the bar, over the rail and the list: the look's place (Landscape.tsx), and in it whose this is.
          It moves the window. Back and forward are the keyboard's (⌘[ and ⌘], Alt+arrows) and the mouse's side buttons (App.tsx). */}
      <div className={`bar-head ${skin && skin !== 'papel' ? 'has-landscape' : ''}`}>
        <div className="bar-head__art">
          <Landscape skin={skin} />
        </div>
        <div className="workspace">
          <WorkspaceMenu />
          {desktop && (
            <div className="workspace__actions">
              <button
                className="icon-btn icon-btn--sm"
                aria-label={sidebarToggleLabel}
                title={`${sidebarToggleLabel} · ${shortcut(platform, 'Shift+B')}`}
                onClick={desktop.toggle}
                onKeyDown={pressOnce}
              >
                <Icon name="panel" size={15} />
              </button>
            </div>
          )}
        </div>
      </div>
      <Rail />
      <div className="sidebar__list">
      {settings.paused && (
        <button className="paused-banner" disabled={!admin} onClick={() => pauseAgents(false)}>
          <Icon name="pause" size={13} /> {L('ui.sidebar.agentsPaused')}{admin && <> · <u>{L('ui.sidebar.resume')}</u></>}
        </button>
      )}
      <nav className="sidebar__scroll">
        {/* Mini-apps I kept (components/MiniApp.tsx): one click opens each, with its data fetched again. */}
        {anyApps && (
          <Section
            id="apps"
            label={L('ui.sidebar.apps')}
            action={
              <button className={`mapp-seeall ${view?.kind === 'apps' ? 'is-active' : ''}`} onClick={() => navigate({ kind: 'apps' })}>
                {L('ui.miniApp.seeAll')}
              </button>
            }
          >
            {pinnedApps.map((a) => (
              <button
                key={a.id}
                className={`nav-item ${view?.kind === 'app' && view.id === a.id ? 'is-active' : ''}`}
                onClick={() => navigate({ kind: 'app', id: a.id })}
                onContextMenu={(e) => open(e, [{ label: L('ui.miniApp.unpin'), icon: 'x', onClick: () => pinMiniApp(a.id, false) }])}
              >
                <MiniAppMark size={18} />
                <span className="nav-item__label">{a.title}</span>
              </button>
            ))}
          </Section>
        )}

        <Section
          id="channels"
          label={L('ui.sidebar.channels')}
          unread={unreadIn(channels)}
          waiting={channelsWaiting}
          action={
            parts.shows('channels') && serves('createChannel') ? (
              <button className="icon-btn icon-btn--sm" title={L('ui.sidebar.newChannelShortcut', { shortcut: shortcut(platform, 'N') })} onClick={() => (parts.seen('channels'), openDialog({ kind: 'new-channel' }))}>
                <Icon name="plus" size={14} />
              </button>
            ) : undefined
          }
        >
          {arranged.loose.map((c) => channelRow(c))}
          {/* Dropped here, a channel goes last among those in no group. */}
          <div className={`channel-drop${channelSort.carrying() && channelSort.over === 'end:loose' ? ' is-over' : ''}`} {...channelSort.zoneProps('end:loose')} />
          {arranged.groups.map((g) => (
            <GroupFold
              key={g.id}
              id={g.id}
              label={g.name}
              unread={g.channels.reduce((n, c) => n + (c.unread ?? 0), 0)}
              waiting={waitingGroups.includes(g.id)}
              head={{
                ...channelSort.zoneProps(`grp:${g.id}`),
                className: `channel-group__head${channelSort.carrying() && channelSort.over === `grp:${g.id}` ? ' is-over' : ''}`,
                onContextMenu: (e) =>
                  open(e, [
                    { label: L('ui.sidebar.rename'), icon: 'edit', onClick: () => setNaming(g.id) },
                    { label: L('ui.sidebar.ungroup'), icon: 'trash', onClick: () => saveLayout(removeGroup(whole, g.id)) }
                  ])
              }}
              naming={
                naming === g.id && (
                  <input
                    className="channel-group__name"
                    autoFocus
                    defaultValue={g.name}
                    aria-label={L('ui.sidebar.groupName')}
                    onFocus={(e) => e.target.select()}
                    onBlur={(e) => {
                      saveLayout(renameGroup(whole, g.id, e.target.value.trim() || g.name))
                      setNaming(null)
                    }}
                    onKeyDown={(e) => {
                      // The keyboard's: it may only end a character, or give up on an accent.
                      if (e.nativeEvent.isComposing) {
                        return
                      }
                      if (e.key === 'Escape') e.currentTarget.value = g.name
                      if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur()
                    }}
                  />
                )
              }
            >
              {g.channels.map((c) => channelRow(c))}
              <DropZone sort={channelSort} id={`end:${g.id}`} className="channel-group__drop" />
            </GroupFold>
          ))}
        </Section>

        {/* Everyone else here (a row opens our conversation), the invites still waiting, a way to invite
            someone, and the channels I set aside. */}
        {team && (
          <Section
            id="people-talks"
            label={L('ui.sidebar.people')}
            unread={unreadIn(pairs)}
            waiting={false}
            action={
              inviting ? (
                <button className="icon-btn icon-btn--sm" title={L('ui.invite.inviteSomeone')} aria-label={L('ui.invite.inviteSomeone')} onClick={() => openDialog({ kind: 'invite' })}>
                  <Icon name="plus" size={14} />
                </button>
              ) : undefined
            }
          >
            {others.map((p) => (
              <PersonItem key={p.id} person={p} pair={pairWith(p.id)} fresh={joined.includes(p.id)} />
            ))}
            {/* Conversations with someone no longer here, to read. */}
            {pairs
              .filter((c) => !(here.has(otherIn(c)) && pairWith(otherIn(c)) === c))
              .map((c) => (
                <div key={c.id} className="channel-row">
                  <ChannelItem id={c.id} name={personName({ you, people, me: { name: me?.name ?? '', initials: '' } }, otherIn(c))} unread={c.unread} person />
                </div>
              ))}
            {waitingInvites.map((i) => (
              <InviteItem key={i.id} invite={i} mine={!!me && canRevoke(i, me)} onMenu={(e, items, head) => (e.preventDefault(), setMenu({ x: e.clientX, y: e.clientY, items, head }))} />
            ))}
            {inviting && (
              <button className="nav-item nav-item--quiet invite-someone" onClick={() => openDialog({ kind: 'invite' })}>
                <Icon name="plus" />
                <span className="nav-item__label">{L('ui.invite.inviteSomeone')}</span>
              </button>
            )}
            {/* Only where the server brings one back (served.ts); a refusal says why rather than nothing. */}
            {serves('restoreChannel') && setAside.map((c) => (
              <button key={c.id} className="nav-item nav-item--quiet" title={L('ui.sidebar.setAsideClickToBringItBack')} onClick={() => void restoreChannel(c.id).then(() => navigate({ kind: 'conversation', id: c.id }), (e: unknown) => toast(errorText(e)))}>
                <Icon name="archive" />
                <ChannelName name={c.name} label={c.label} />
              </button>
            ))}
          </Section>
        )}

        {/* One list: an agent's row opens its DM; its page is behind the gear (or the right click). Not there
            while there are no agents and no way to make one here (served.ts). */}
        {(teamAgents.length > 0 || archived.length > 0 || serves('saveAgent') || makesAgents) && <Section
          id="agents"
          label={L('ui.sidebar.agents')}
          unread={unreadIn([...dmOf.values()])}
          waiting={dmsWaiting}
          action={
            <span className="section__actions">
              {teamAgents.length > 0 && !agentAccess && <OrgButton />}
              {makesAgents && (
                <button className="icon-btn icon-btn--sm" title={L('ui.sidebar.newAgent')} aria-label={L('ui.sidebar.newAgent')} onClick={newAgent}>
                  <Icon name="plus" size={14} />
                </button>
              )}
            </span>
          }
        >
          {/* The Tuca heads the list, always there unless the person took him out (sidebar-top.ts). */}
          {showsTuca && (
            <TucaRow onMenu={menuAt} />
          )}
          <TourOffer />
          {groups ? (
            <>
              {groups.map((g) => (
                <SectorGroup key={g.id} id={g.id} label={g.name} count={g.agents.length} unread={unreadIn(g.agents.map((a) => dmOf.get(a.id) ?? {}))} dms={g.agents.map((a) => dmOf.get(a.id)?.id ?? '').join(' ')} sort={serves('updateSettings') ? sectorSort : undefined}>
                  {g.agents.map((a) => agentRow(a, `sector:${g.id}`))}
                  <DropZone sort={agentSort} id={`end:${g.id}`} group={`sector:${g.id}`} className="agent-sector__drop" />
                </SectorGroup>
              ))}
              <DropZone sort={sectorSort} id="end:sectors" className="agent-sector__drop" />
            </>
          ) : (
            <>
              {teamShown.map((a) => agentRow(a, 'agents'))}
              <DropZone sort={agentSort} id="end:agents" className="agent-sector__drop" />
            </>
          )}
          {archived.length > 0 && (
            <SectorGroup id="archived" label={L('ui.sidebar.archived')} startFolded count={archived.length} unread={unreadIn(archived.map((a) => dmOf.get(a.id) ?? {}))} dms={archived.map((a) => dmOf.get(a.id)?.id ?? '').join(' ')}>
              {archived.map((a) => agentRow(a))}
              {!agentAccess && (
                <button className="nav-item nav-item--quiet agent-sector__more" onClick={() => openDialog({ kind: 'archived' })}>
                  <Icon name="layers" />
                  <span className="nav-item__label">{L('ui.sidebar.reactivate')}</span>
                </button>
              )}
            </SectorGroup>
          )}
        </Section>}
      </nav>

      {/* The missions set the Tucano up and walk through it: the owner's. */}
      {owner && settings.onboarding?.done && !settings.onboarding.checklistHidden && serves('updateSettings', 'saveAgent') && <MissionsCard />}
      <ContextMenu menu={menu} onClose={closeMenu} />
      <SurveyLine />
      <div className="sidebar__foot">
        <UpdateNote />
        <SidebarFoot />
      </div>
      </div>
    </aside>
  )
}

// A sector folds like a channel group (Fold.tsx). Folded, it still says how many agents it has, how
// many messages are new in it and how many things wait on me there. `dms`: its DMs' ids, as a string.
// The archived agents are one too, folded until opened (`startFolded`). `sort`: its head, held, moves
// the whole sector among the others (the archived stay last).
function SectorGroup({ id, label, count, unread, dms, startFolded, sort, children }: { id: string; label: string; count: number; unread: number; dms: string; startFolded?: boolean; sort?: HoldReorder; children: ReactNode }): ReactNode {
  const { open, toggle } = useFold(`sector:${id}`, startFolded)
  const waiting = useStore((s) => waitingTotal(s, dms.split(' ')))
  return (
    <div className={`agent-sector ${open ? '' : 'is-folded'}`}>
      <div className={`agent-sector__head${sort ? sortClass(sort, id) : ''}`} {...sort?.rowProps(id)}>
        <FoldToggle open={open} onToggle={toggle}>
          {label}
        </FoldToggle>
        {!open && <span className="agent-sector__count">{count}</span>}
        {!open && waiting > 0 && <WaitingPill count={waiting} title={L('ui.sidebar.agentIsWaitingForYouInHere')} />}
        {!open && unread > 0 && (
          <span key={unread} className="badge badge--soft">
            {unread}
          </span>
        )}
      </div>
      {children}
    </div>
  )
}

// What waits on me (an approval, an answer): a shield and how many.
function WaitingPill({ count, title }: { count: number; title: string }): ReactNode {
  return (
    <span className="waiting-pill" title={title} aria-label={title}>
      <Icon name="shield" size={11} />
      {count}
    </span>
  )
}

// A person here: our conversation (made the first time), with its unread; "novo" while the
// notice that they came in with my invite stands.
// The owner and the admins say so in grey after the name; a member says nothing.
function PersonItem({ person, pair, fresh }: { person: { id: string; name: string; picture?: string; role: Person['role'] }; pair?: Conversation; fresh: boolean }): ReactNode {
  const active = useStore((s) => !!pair && s.view?.kind === 'conversation' && s.view.id === pair.id)
  const unread = pair?.unread ?? 0
  return (
    <button className={`nav-item person-item ${active ? 'is-active' : ''} ${unread ? 'is-unread' : ''}`} disabled={!pair && !serves('openPair')} onClick={() => (pair ? navigate({ kind: 'conversation', id: pair.id }) : void openPair(person.id).catch((e: unknown) => toast(errorText(e))))}>
      <MeAvatar initials={initials(person.name)} picture={person.picture} size={FACE_SIZE} />
      <span className="nav-item__who">
        <span className="nav-item__label">{person.name}</span>
        {fresh ? <span className="person-item__new" title={L('ui.sidebar.justJoined')}>{L('ui.sidebar.newHere')}</span> : person.role !== 'member' && <span className="nav-item__meta person-item__role">{roleLabel(person.role)}</span>}
      </span>
      {unread ? (
        <span key={unread} className="badge badge--soft">
          {unread}
        </span>
      ) : null}
    </button>
  )
}

// An invite no one used yet: whom for (or what they do), "convite enviado". Its menu says when it was
// sent and until when it works; whoever may take it back makes another link or cancels it.
function InviteItem({ invite, mine, onMenu }: { invite: Invite; mine: boolean; onMenu: (e: React.MouseEvent, items: MenuItem[], head: { title: string; lines: string[] }) => void }): ReactNode {
  const who = inviteFor(invite)
  const menu = (e: React.MouseEvent): void =>
    onMenu(
      e,
      mine
        ? [
            { label: L('ui.invite.makeAnotherLink'), icon: 'link', onClick: () => void renewAndShow(invite) },
            { label: L('ui.invite.cancelInvite'), icon: 'x', danger: true, onClick: () => void cancelInvite(invite) }
          ]
        : [],
      { title: L('ui.invite.inviteFor', { name: who, hasName: !!who }), lines: [inviteSummary(invite.role, invite.about, invite.access?.mode === 'picked'), inviteDates(invite)] }
    )
  return (
    <button className="nav-item invite-item" onClick={menu} onContextMenu={menu}>
      <span className="avatar avatar--me invite-face" style={{ width: FACE_SIZE, height: FACE_SIZE, fontSize: FACE_SIZE * 0.36 }} aria-hidden>
        {firstLetters(who).toUpperCase() || '?'}
      </span>
      <span className="nav-item__who">
        <span className="nav-item__label">{who || L('ui.invite.invite')}</span>
        <span className="nav-item__meta invite-item__sent">{L('ui.invite.inviteSent')}</span>
      </span>
    </button>
  )
}

function ChannelName({ name, label }: { name: string; label?: string }): ReactNode {
  if (!label || !onPostgres()) return <span className="nav-item__label">{name}</span>
  const handle = channelHandle(name, label)
  return (
    <>
      <span className="nav-item__label" title={handle === undefined ? `${label} · #${name}` : label}>{label}</span>
      {handle !== undefined && <small className="channel-handle" title={handle}>{handle}</small>}
    </>
  )
}

const ChannelItem = memo(function ChannelItem({ id, name, label, unread, closed, person }: { id: string; name: string; label?: string; unread?: number; closed?: boolean; person?: boolean }): ReactNode {
  const active = useStore((s) => s.view?.kind === 'conversation' && s.view.id === id)
  const working = useStore((s) => isWorking(s, id))
  const waiting = useWaitingTitle(id)
  // A question or approval waits on the person here: the row stays in place while its folder is folded.
  const attention = !!waiting
  return (
    <button {...chatDrop(id)} className={`nav-item ${active ? 'is-active' : ''} ${unread ? 'is-unread' : ''} ${attention ? 'is-attention' : ''}`} onClick={() => navigate({ kind: 'conversation', id })}>
      <Icon name={person ? 'user' : closed ? 'lock' : 'hash'} />
      <ChannelName name={name} label={label} />
      {waiting ? <WaitingMark title={waiting} /> : <LiveDot working={working} />}
      {unread ? <span key={unread} className="badge badge--soft">{unread}</span> : null}
    </button>
  )
})

// Working: the dot pulses. Just finished: it turns green for a moment and fades out, instead of vanishing.
function LiveDot({ working }: { working: boolean }): ReactNode {
  const done = useJustEnded(working, 1500)
  if (!working && !done) return null
  return <span className={`pulse ${done ? 'is-done' : ''}`} title={working ? L('ui.sidebar.working') : undefined} />
}

// The same on an agent's row, as three dots: the agent is writing in its DM.
function WorkingDots({ working }: { working: boolean }): ReactNode {
  const done = useJustEnded(working, 1500)
  if (!working && !done) return null
  return (
    <span className={`working-dots ${done ? 'is-done' : ''}`} title={working ? L('ui.sidebar.working') : undefined}>
      <i />
      <i />
      <i />
    </span>
  )
}

// The agent's role, in grey after its name (cut with an ellipsis, in full on hover). With a team and
// someone else's agent, the hover says whose it is. The ellipsis is of the element inside (styles.css).
function RoleMeta({ role, owner }: { role: string; owner?: string }): ReactNode {
  return <span className="nav-item__meta nav-item__role" title={owner ? L('ui.sidebar.ownerS', { hasRole: !!role, role, owner }) : role}><span>{role}</span></span>
}

// How the work the person hasn't seen yet ended there: the agent's last reply in a conversation with something
// unread. One that failed has its own words in the conversation, and here only the count.
export function endedUnseen(s: State, conversationId: string): 'done' | 'stopped' | undefined {
  const messages = messagesIn(s, conversationId)
  const postgres = onPostgres()
  const last = messages.reduce<Message | undefined>((best, m) => (m.author.kind === 'agent' && (postgres || m.run) && (!best || saidAt(m) >= saidAt(best)) ? m : best), undefined)
  if (!last || messages.some((m) => stillWaits(m.run))) {
    return undefined
  }
  if (postgres) {
    if (!last.result) {
      return undefined
    }
    return last.result.status === 'stopped' ? 'stopped' : 'done'
  }
  if (last.run?.status !== 'done') {
    return undefined
  }
  return last.run.result?.state === 'stopped' ? 'stopped' : 'done'
}

// An agent's row: it opens its DM (made the first time), and is lit there and on the agent's page.
// Unread makes the name bold with a count; working shows three dots; waiting on me, a shield with how
// many; the laptop (it runs on this computer) stays last, in one place. The role is always there, and
// the gear (the agent's page) shows on hover or focus. `owner`: with a team, whose agent it is (its approvals go to
// them), when it isn't mine.
const AgentRow = memo(function AgentRow({ id, dm, unread, owner }: { id: string; dm?: string; unread?: number; owner?: string }): ReactNode {
  const agent = useStore((s) => agentById(s, id))
  const active = useStore((s) => (s.view?.kind === 'conversation' && !!dm && s.view.id === dm) || (s.view?.kind === 'agent' && s.view.id === id))
  // On PostgreSQL a reply has no message until it's written: the person's own replies waiting there say it.
  const pgBusy = useAgentBusy(dm ?? '')
  const working = useStore((s) => !!dm && isWorking(s, dm)) || pgBusy
  const waiting = useWaitingTitle(dm)
  const waits = useStore((s) => (dm ? waitingCount(s, dm) : 0))
  const attention = !!dm && waits > 0
  const pgAccess = useAgentAccess()
  const pgManages = !!pgAccess && managesAgents(false)
  const deletesAgents = useCanDeleteAgents()
  const ended = useStore((s) => (dm && unread && !working && !waits ? endedUnseen(s, dm) : undefined))
  if (!agent) return null
  // No monthly limit, no dot: undefined share, so nothing here can read as spent.
  const pct = usedShare(agent.used, agent.limit)
  const settingsLabel = pgAccess && agent.archived && !deletesAgents ? L('ui.postgresAgents.restoreTitle', { name: agent.name }) : L('ui.sidebar.nameSSettings', { name: agent.name })
  const open = (): void => {
    if (dm) navigate({ kind: 'conversation', id: dm })
    else if (!agent.archived) talkTo(id)
    else if (!pgAccess) navigate({ kind: 'agent', id })
    else if (!agent.deleted && pgManages && serves('archiveAgent')) openAgentSettings(agent)
  }
  return (
    <>
      <button {...(dm && !(pgAccess && agent.archived) && chatDrop(dm))} className={`nav-item ${active ? 'is-active' : ''} ${unread && !working ? 'is-unread' : ''} ${attention ? 'is-attention' : ''}`} onClick={open}>
        <AgentAvatar agent={agent} size={FACE_SIZE} busy={working} asks={attention} />
        <span className="agent-row__words">
          <span className="nav-item__label">{agent.name}</span>
          {ended ? <span className="nav-item__meta nav-item__ended">{ended === 'stopped' ? L('ui.sidebar.stoppedHalfway') : L('ui.sidebar.finished')}</span> : <RoleMeta role={agent.role} owner={owner} />}
        </span>
        {agent.specialty?.state === 'studying' && <span className="nav-item__studying">{L('ui.specialty.studying')}</span>}
        {agent.testing && !agent.archived && <span className="nav-item__studying">{L('ui.agentTest.badge')}</span>}
        {pct !== undefined && pct >= 0.8 && <span className={`dot ${pct >= 1 ? 'dot--danger' : 'dot--warn'}`} title={pct >= 1 ? L('ui.sidebar.hitTheMonthlyLimit') : L('ui.sidebar.over80OfTheLimitUsed')} />}
        {waits > 0 ? <WaitingPill count={waits} title={waiting} /> : <WorkingDots working={working} />}
        {/* What it is writing now counts as unread from its first word: the dots say that, and the mark comes when it ends. */}
        {unread && !working ? (
          ended && unread === 1 ? (
            <span className="nav-item__news" />
          ) : (
            <span key={unread} className="badge badge--soft">
              {unread}
            </span>
          )
        ) : null}
        {/* On a server, "this computer" is the server's own: said as that, not as the person's laptop. Revealed on hover with the gear. */}
        {agent.computer && agent.computerKind === 'mac' && (
          <span className="nav-item__mac" title={windowless() ? L('ui.sidebar.runsRightOnTheServer') : L('ui.sidebar.runsOnYourComputer')}>
            <Icon name={windowless() ? 'globe' : 'laptop'} size={12} />
          </span>
        )}
      </button>
      {!agent.deleted && (!pgAccess || (pgManages && (!agent.archived || serves('archiveAgent')))) && (
        <button className="icon-btn icon-btn--sm agent-row__gear" title={settingsLabel} aria-label={settingsLabel} onClick={() => (pgAccess ? openAgentSettings(agent) : navigate({ kind: 'agent', id }))}>
          <Glyph name="sliders" size={14} />
        </button>
      )}
    </>
  )
})
