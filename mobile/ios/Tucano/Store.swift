import Foundation
import Observation
import TucanoCore
import UIKit
import UserNotifications

/// What the server answered when it said no, in its own words, for a form to show.
struct Refusal: LocalizedError {
    let why: String
    var offline = false // the server wasn't reached: nothing was refused
    var code: String? // which refusal it is, when the app does something about it
    init(_ why: String, offline: Bool = false, code: String? = nil) { self.why = why; self.offline = offline; self.code = code }
    var errorDescription: String? { why }
}

/// The refusal of an agent's name or handle: the form says it next to them.
struct NameTaken: LocalizedError {
    let why: String
    var errorDescription: String? { why }
}

/// One Tucano, live: the snapshot it sends when the line opens, kept current by its events.
/// Everything the screens show comes from here, and every action goes through here.
@MainActor @Observable
final class Store: PreferenceKeeper {
    enum Phase: Equatable { case connecting, live, offline, signedOut }

    let offline: Offline
    @ObservationIgnored var flushingQueue = false
    @ObservationIgnored var stopped = false
    let server: Server
    private let link: Link
    private var task: Task<Void, Never>?

    var phase: Phase = .connecting {
        didSet {
            if phase == .signedOut {
                Offline.erase(server.id)
                offline.reset()
                chatPins = []
                favorites = []
                muted = []
                pushTask?.cancel()
                pushReady = false
                preferences.left()
                firstSetup = nil
                arrival = nil
                needsName = false
                former = []
                inboxBook.left()
                showInbox()
                agentAccess = AgentAccess()
                lostCreation = nil
                agentReleases.forget()
                approvals = []
                memories = []
                people = []
                routines = []
                artifacts = []
                connectors = []
                forgetConnections(left: true)
                forgetAi()
                skillBook.left()
                computers.left()
                drafts.removeAll()
                openDrafts.removeAll()
                history.clear()
                replyBook.left()
                toldWell = Told()
                toldBadly = Told()
                for shelf in shelves.allObjects { shelf.forget() }
                for shelf in sources.allObjects { shelf.forget() }
                ownWords = [:]
                typedWords = [:]
                visit += 1
                lives.removeAll()
                replyNews += 1
                conversations = []
                agents = []
                revision += 1
                loaded = false
            }
        }
    }
    var preferences = Preferences() // what the server said, and over it what was picked here
    var settings: Settings { preferences.settings }
    private(set) var served = Served() // the methods this Tucano answers
    private(set) var agentAccess = AgentAccess() // what this person may do with agents
    private(set) var firstSetup: FirstSetup? // what the installation still lacks, for its owner
    private(set) var arrival: Arrival? // what receives who an invite just brought
    var agents: [Agent] = []
    var conversations: [Conversation] = []
    var approvals: [Approval] = []
    var routines: [Routine] = []
    var memories: [Memory] = []
    var connectors: [Connector] = []
    private(set) var connections: Connections? // the services connected here, for who manages them; nil until read
    private(set) var connectionsUnread = false // the last read of them failed
    private var connectionWork = ConnectionWork() // what is under way with them now
    private(set) var refusedSignIn: RefusedSignIn? // the last one the server refused to finish, for the form that waits for it
    private(set) var ai: AiHere? // the accounts agents answer through that this person reaches; nil until read
    private(set) var aiUnread = false // the last read of them failed
    private var aiWork = ConnectionWork() // the same, for them: it starts over when what this person reaches changes
    var artifacts: [Artifact] = []
    // People: who has access, who this phone is, and what waits on them. An older server (before
    // people, 0.2.14) sends none of this: it has one person, and everything is theirs.
    var people: [Person] = []
    var former: [Person] = [] // those who left, for what they wrote before
    var you: String?
    var needsName = false // the owner hasn't said their name yet
    // The replies this person asked for, by conversation: read when it opens, then kept by the server's news. Read only
    // through `replyNews`: the words of one being written change its own LiveText (live(_:)), and nothing else redraws.
    @ObservationIgnored private var replyBook = ReplyBook()
    private var replyNews = 0 // goes up with every change to the replies but their words
    private let deciding = Turns() // proposals with a decision on its way
    @ObservationIgnored private let shelves = NSHashTable<MemoryShelf>.weakObjects() // on the screens that show memories
    @ObservationIgnored private let sources = NSHashTable<SourcesShelf>.weakObjects() // on the screen of a routine
    @ObservationIgnored private var lives: [String: (conversationId: String, words: LiveText)] = [:] // by reply
    @ObservationIgnored private var inboxBook = InboxBook()
    @ObservationIgnored private var inboxTimer: Task<Void, Never>?
    @ObservationIgnored private let started = ContinuousClock.now
    @ObservationIgnored private var aiFor: AiReach?
    @ObservationIgnored private var routineReads = Reread()
    private enum Listed { case routines }
    /// What an access that changed may have taken from this person, until it is read again.
    private var unsure: Set<Listed> = []
    /// What an access took since the last snapshot was asked for.
    @ObservationIgnored private var withdrawn: Set<Listed> = []
    /// The server said something changed while a snapshot was on its way, which may be from before it.
    @ObservationIgnored private var newsMeanwhile = false
    /// What an access took while a snapshot was on its way, which may be from before it.
    @ObservationIgnored private var accessMeanwhile: AgentAccess?
    private(set) var inbox: Inbox? // nil: an older server
    /// What's in the inbox is what this person may see now. False: an access changed, and it is empty until it is read again.
    private(set) var inboxKnown = true
    var route: Route? // a screen to open from anywhere (a card that created an agent); the open tab takes it
    // The messages, read only through `revision`: their changes come together at most ten times
    // a second (bump). The screens stay still while agents write.
    @ObservationIgnored private var history = History()
    private var index: MessageIndex { history.index }
    private var stored: [String: Message] { history.messages }
    var messages: [String: Message] { _ = revision; return stored }
    private(set) var revision = 0 // goes up with every change to the messages, for the lists that read them
    @ObservationIgnored private var bumping = false
    @ObservationIgnored private var lastBump = Date.distantPast
    private var lostCreation: LostCreation?
    @ObservationIgnored private lazy var agentReleases = AgentReleases(self)
    var wikiRevision = 0 // goes up when the wiki changed
    var peopleRevision = 0 // goes up when the server tells of the people, the same ones too (a permission changed)
    var invitesRevision = 0 // goes up when the open invites changed, or may have (a new snapshot)
    private(set) var aiRevision = 0 // goes up when what agents may answer through changed
    /// The conversations on screen, the top one last (a thread's sheet over its channel): their
    /// notifications stay quiet, and the server keeps the top one read.
    private(set) var onScreen: [String] = []
    var openConversation: String? { onScreen.last }
    /// What's typed and not sent yet, per conversation (and thread): kept when the person leaves,
    /// and while the app is away.
    @ObservationIgnored private(set) var drafts: [String: String] = [:]
    /// Conversations whose whole history is here (the snapshot brings only the latest).
    var wholeHistory: Set<String> { _ = revision; return history.whole }
    @ObservationIgnored private var reloading: Task<Bool, Never>? // the snapshot on its way, for whoever asks meanwhile
    var problem: String? // an action that didn't go through, for a banner
    var notice: String? // something that went well, for a moment
    private(set) var loaded = false // a snapshot came, at least once: what is here isn't from the cache

    init(server: Server, token: String) {
        let local = Offline(server.id)
        offline = local
        chatPins = local.chatPins()
        favorites = local.favorites()
        muted = local.muted()
        self.server = server
        link = Link(origin: server.origin, token: token, pin: server.pin)
        drafts = UserDefaults.standard.dictionary(forKey: draftsKey) as? [String: String] ?? [:]
        if let cached = offline.recent() {
            agents = cached.agents
            conversations = cached.conversations
            people = cached.people
            you = cached.you
            served = cached.served
            history.restore(cached.messages)
        }
    }

    private var draftsKey: String { "drafts-\(server.id.uuidString)" }

    @ObservationIgnored private var openDrafts: [String: ChatDraft] = [:]

    func draft(_ conversationId: String, thread: String?) -> ChatDraft {
        let key = conversationId + "|" + (thread ?? "")
        if let draft = openDrafts[key] { return draft }
        let draft = ChatDraft(text: drafts[key] ?? "") { [weak self] value in
            self?.keepDraft(value, conversationId, thread: thread)
        }
        offline.restore(draft, key: key)
        draft.mediaChanged = { [weak self, weak draft] in
            guard let self, let draft, !self.stopped, self.phase != .signedOut, !self.history.gone(conversationId) else { return }
            do { try self.offline.save(draft, key: key) }
            catch { self.problem = String(localized: "Estes anexos só estão salvos nesta sessão.") }
        }
        openDrafts[key] = draft
        return draft
    }

    private func keepDraft(_ text: String, _ conversationId: String, thread: String?) {
        let key = conversationId + "|" + (thread ?? "")
        guard !stopped && phase != .signedOut && !history.gone(conversationId) else { return }
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : text
        guard drafts[key] != value else { return }
        drafts[key] = value
        UserDefaults.standard.set(drafts, forKey: draftsKey)
    }

    /// A conversation came on screen, or went: its notifications quiet, read on the server.
    func opened(_ conversationId: String) {
        onScreen.append(conversationId) // counted: a thread over its channel is the same one twice
        tellViewing()
        Task { await loadReplies(conversationId) }
    }
    func closed(_ conversationId: String) {
        guard let i = onScreen.lastIndex(of: conversationId) else { return }
        onScreen.remove(at: i)
        tellViewing()
    }
    private func tellViewing() {
        let top = openConversation
        if let top, UIApplication.shared.applicationState != .background { markRead(top) }
        Task { await link.viewing(UIApplication.shared.applicationState == .background ? nil : top) }
    }
    func markRead(_ conversationId: String) {
        guard conversation(conversationId)?.unread ?? 0 > 0 else { return }
        if let i = conversations.firstIndex(where: { $0.id == conversationId }) { conversations[i].unread = 0 }
        Task { try? await link.call(.markRead(conversationId)) }
    }

    /// The app came back: after more than a moment away the line is likely dead (iOS froze it, and
    /// a quiet line says nothing either way for up to 25 s), so a new one now. After a moment only,
    /// the open conversation counts as seen again, and a server that doesn't take that has lost the
    /// line too.
    func resume() {
        let away = pausedAt.map { Date().timeIntervalSince($0) } ?? 0
        pausedAt = nil
        if Link.stale(away: away, quiet: 0) { return startOver() }
        Task {
            if Link.stale(away: away, quiet: await link.quiet()) { return startOver() }
            let top = openConversation
            if let top { markRead(top) }
            if await !link.viewing(top, timeout: 5) { startOver() }
        }
    }
    /// A new line. What is here may be old until its state comes: nothing waiting goes before that.
    private func startOver() {
        if phase == .live { phase = .connecting }
        Task { await link.reconnect() }
    }
    /// The app went away: nothing is on screen for the server.
    func pause() {
        pausedAt = Date()
        Task { await link.viewing(nil) }
    }
    @ObservationIgnored private var pausedAt: Date?

    func start() {
        stopped = false
        guard task == nil else { return }
        task = Task { [weak self] in
            guard let self else { return }
            for await incoming in await link.incoming() { await self.handle(incoming) }
        }
    }

    func stop() {
        stopped = true
        pushTask?.cancel()
        pushTask = nil
        if PushCenter.shared.liveServer == server.id.uuidString { PushCenter.shared.liveServer = nil }
        inboxTimer?.cancel()
        inboxTimer = nil
        task?.cancel()
        task = nil
        Task { await link.stop() }
    }

    private func handle(_ incoming: Incoming) async {
        switch incoming {
        case .hello:
            phase = .connecting
            // One asked while there was no line may have given up as this one came: then one of its own.
            _ = await reloading?.value
            if phase == .connecting || phase == .offline { await catchUp() }
            tellViewing()
        // The line is there and the snapshot failed: once more, also with one from before. Without it
        // the app would go on with what it had, and miss what came meanwhile.
        case .ping: if phase == .offline { await catchUp() }
        case .down: if phase != .signedOut { phase = .offline }
        case .event(let e): apply(e)
        case .notify(let title, let body, let conversationId):
            if body == "signed-out" { phase = .signedOut; return }
            notify(title: title, body: body, conversationId: conversationId)
        case .response: break
        // What comes behind the snapshot is newer than it: it waits for the snapshot to be in place.
        case .synced: _ = await reloading?.value
        }
    }

    /// The whole state again, as it is from now on, and whether it came: one already on its way may be from before.
    @discardableResult func reload() async -> Bool {
        await reread()
        return await catchUp()
    }

    /// Waits for the whole state, when it is on its way.
    func reread() async { _ = await reloading?.value }

    /// The whole state, for a line that opens or comes back: the one on its way serves. One at a
    /// time: with two, the failure of one would undo what the other brought.
    @discardableResult func catchUp() async -> Bool {
        if let reloading { return await reloading.value }
        let task = Task {
            let came = await takeSnapshot()
            reloading = nil
            return came
        }
        reloading = task
        return await task.value
    }

    private func takeSnapshot() async -> Bool {
        newsMeanwhile = false
        accessMeanwhile = nil
        withdrawn = []
        inboxBook.asking()
        let asked = history.asking()
        do {
            let snap = try await link.call("snapshot", as: Snapshot.self)
            guard !stopped, phase != .signedOut else { return false }
            preferences.opened(snap.settings)
            firstSetup = snap.firstSetup
            arrival = snap.arrival
            served = snap.served
            let before = (conversations: conversations, messages: stored)
            history.open(snap, asked: asked, keep: loaded)
            agentAccess = accessMeanwhile ?? snap.agentAccess
            agents = snap.agents
            conversations = snap.conversations.filter { !history.gone($0.id) }
            approvals = snap.approvals
            memories = snap.memories
            connectors = snap.connectors
            skillBook.opened(snap.skills)
            artifacts = snap.artifacts.filter { !history.gone($0.conversationId) }
            people = snap.people
            former = snap.former
            you = snap.you
            needsName = snap.needsName
            computers.doubt()
            inboxBook.opened(snap.you == nil ? nil : (snap.inbox ?? Inbox()), now: sinceStart)
            showInbox()
            serverZone = snap.serverZone
            routineReads.told()
            // What an access took while this was on its way stays out: this may be from before it.
            if !withdrawn.contains(.routines) {
                routines = snap.routines
                unsure.remove(.routines)
            }
            replyBook.open(ReplyAccess(available: agentAccess.answers, paused: snap.replies.paused), snap.atWork.filter { !history.gone($0.conversationId) })
            lives.removeAll()
            // What an access took goes from the phone too: while this was on its way, while there was no line, or with the
            // app closed, when all that says so is what was left here.
            let here = Set(conversations.map(\.id))
            let kept = Set(before.conversations.map(\.id)).union((Array(drafts.keys) + openDrafts.keys).map(Access.conversation(ofDraft:)))
                .union(offline.pending.map(\.conversation))
            for id in kept.subtracting(here) {
                history.leave(id)
                clearPhone(id, Set(before.messages.values.filter { $0.conversationId == id }.map(\.id)))
            }
            offline.keepDrafts(of: here)
            let tag = server.id.uuidString
            Task { await PushCenter.leave(server: tag) { !here.contains($0) } }
            if accessMeanwhile != nil, !agentAccess.manage { stopManaging() }
            replyNews += 1
            revision += 1
            invitesRevision += 1
            loaded = true
            phase = .live
            loadOpenReplies(snap.proposedIn)
            if managesConnections { Task { await readConnections() } } else { forgetConnections() }
            followAi(again: true)
            for shelf in sources.allObjects { Task { await shelf.load() } }
            if newsMeanwhile {
                Task { await readInbox() }
                Task { await readRoutines() }
            }
            keepCopy()
            flushQueue()
            registerPush()
            return true
        } catch Link.Failure.signedOut {
            phase = .signedOut
        } catch {
            // A key taken off stays said: the snapshot can't come without one (only a hello clears it).
            if phase != .signedOut { phase = .offline }
        }
        return false
    }

    private func apply(_ e: Event) {
        // Late news: neither an agent deleted for good nor what is in a conversation this person lost comes back.
        if history.gone(e.content) { return }
        if case .agent(let a) = e, onPostgres, Access.revives(agent(a.id), a) { return }
        skillBook.heard(e, before: agents)
        for shelf in sources.allObjects { if case .conversation(let c) = e { shelf.heard(e, before: conversation(c.id)) } else { shelf.heard(e, before: nil) } }
        switch e {
        case .message(let m):
            take(m)
            if replyBook.answered(m) {
                // The message shows as its reply goes: waiting for the burst would leave neither for a moment.
                revision += 1
                repliesChanged(m.conversationId)
                Task { await loadReplies(m.conversationId) }
            }
        case .messageChanged(let m):
            // What an agent asked for on a message taken back is nobody's to decide any more.
            if m.deleted {
                artifacts.removeAll { $0.messageId == m.id }
                readInboxAgain()
            }
            if history.changed(m) { bump() }
        case .threadSummary(let id, let text, let at):
            if history.summed(id, text, at: at) { bump() }
        case .agent(let a):
            let before = agent(a.id)
            upsert(&agents, a)
            // Deleted, it leaves its channels, and nothing else says so.
            if a.deleted { for i in conversations.indices where conversations[i].isChannel { conversations[i].members.removeAll { $0 == a.id } } }
            if before == nil || before?.archived != a.archived || before?.deleted != a.deleted {
                if a.archived || a.deleted { withdrawRoutines { $0.agentId == a.id } } else { readRoutinesAgain() }
            }
            if let before, before.archived != a.archived { loadOpenReplies() }
            // How many agents chose each account is in the list too.
            if chosenAi(before) != chosenAi(a) { Task { await readAi() } }
        case .conversation(let c):
            let before = conversation(c.id)
            history.told(c)
            upsert(&conversations, c)
            if Access.comesBack(before, c) {
                readInboxAgain()
                Task { await loadOlder(c.id) } // its messages went with it, and only the conversation comes back
            }
            // This comes with every message and every read: only a change in who answers is worth another read.
            if before?.answersLike(c) != true, onScreen.contains(c.id) { Task { await loadReplies(c.id) } }
            if before?.audienceLike(c) != true { withdrawRoutines { $0.conversationId == c.id } }
        case .conversationRemoved(let id):
            lose(id)
            keepCopy()
            withdrawRoutines { $0.conversationId == id }
            withdrawInbox()
        case .messagesRemoved(let ids):
            history.removed(ids)
            bump()
        case .approval(let a): upsert(&approvals, a)
        case .routine(let r): upsert(&routines, r)
        case .routineRemoved(let id): routines.removeAll { $0.id == id }
        case .routinesChanged:
            readRoutinesAgain()
            loadOpenReplies() // a run can't be tried again once its routine is another one, and nothing else says so
        case .memory(let m): upsert(&memories, m)
        case .memoryRemoved(let id): memories.removeAll { $0.id == id }
        case .connector(let c): upsert(&connectors, c)
        case .connectorRemoved(let id): connectors.removeAll { $0.id == id }
        case .artifact(let a): upsert(&artifacts, a)
        case .agentComputers: computers.news()
        case .settings(let s): preferences.heard(s)
        case .workspacePicture(let picture): preferences.heard(workspacePicture: picture)
        case .docs: readInboxAgain()
        case .wiki: wikiRevision += 1
        case .invites(let floor):
            if let floor {
                history.invited(floor)
                bump()
            }
            invitesRevision += 1
        case .people(let list, let gone):
            people = list
            peopleRevision += 1
            if !gone.isEmpty { former = gone }
            if let me, !me.name.isEmpty { needsName = false }
            withdrawRoutines { _ in true }
            withdrawInbox()
            // A role that changed says so only here.
            if !managesConnections { forgetConnections() } else if connections == nil { Task { await readConnections() } }
            followAi(again: false)
            computers.doubt()
        case .personPicture(let id, let picture):
            if let i = people.firstIndex(where: { $0.id == id }) { people[i].picture = picture }
        case .inbox(let i?):
            inboxBook.told(i, now: sinceStart)
            showInbox()
        case .inbox(nil): readInboxAgain()
        case .ai:
            aiRevision += 1
            Task { await readAi() }
        case .connections: Task { await readConnections() } // the open routine's sources heard it too
        case .agentReplies(let id, let list):
            // A question asked, answered or closed says so only here: the server sends no inbox with it.
            if replyBook.heard(id, list) { readInboxAgain() }
            repliesChanged(id)
        // Only the row that shows the words redraws.
        case .agentDraft(let id, let replyId, let draft): if replyBook.wrote(id, replyId, draft) { showWords(id) }
        case .agentAccess(let access):
            accessMeanwhile = access
            agentAccess = access
            if !access.manage {
                stopManaging()
                keepCopy()
            }
            replyBook.access.available = access.answers
            replyNews += 1
            loadOpenReplies()
            withdrawRoutines { _ in true }
            withdrawInbox()
        case .agentsPaused(let paused):
            preferences.heard(paused: paused)
            pauseReplies()
            computers.doubt()
        case .skillsChanged: break // the SkillBook heard it
        case .other: break
        }
    }

    private func take(_ m: Message) {
        history.heard(m)
        bump()
    }

    /// This person no longer reads a conversation: nothing of it stays on the screens.
    private func lose(_ id: String) {
        let messages = history.leave(id)
        conversations.removeAll { $0.id == id }
        let files = Access.files(artifacts, without: id, messages)
        for a in artifacts where !files.contains(a) { fetched[a.path] = nil }
        artifacts = files
        clearPhone(id, messages)
        let tag = server.id.uuidString
        Task { await PushCenter.leave(server: tag) { $0 == id } }
        repliesChanged(id)
        lives = lives.filter { $0.value.conversationId != id }
        revision += 1
    }

    /// …nor anything else of it: its replies and proposals, what a screen read of its memories, what was being written there and what waited to go.
    private func clearPhone(_ id: String, _ messages: Set<String>) {
        for proposal in replyBook.forget(id) {
            ownWords[proposal] = nil
            typedWords[proposal] = nil
        }
        if serves("agentMemories") { for shelf in shelves.allObjects { Task { await shelf.left(id) } } }
        let typed = Access.drafts(drafts.keys, of: id)
        for key in Access.drafts(openDrafts.keys, of: id) {
            openDrafts[key]?.clear()
            openDrafts[key] = nil
        }
        for key in typed { drafts[key] = nil }
        if !typed.isEmpty { UserDefaults.standard.set(drafts, forKey: draftsKey) }
        offline.leave(id, drafts: typed + [id + "|"] + messages.map { id + "|" + $0 })
    }

    /// This person lost it, and it hasn't come back.
    func lost(_ conversationId: String) -> Bool { history.gone(conversationId) }

    /// Without managing agents: the ones in test go, and of the others what only a manager reads.
    private func stopManaging() {
        guard onPostgres else { return }
        let left = Access.withoutManaging(agents, conversations)
        agents = left.agents
        for id in left.lost { lose(id) }
    }

    /// What is here now, for the next time the app opens without a line.
    private func keepCopy() {
        offline.cache(you: you, people: people, agents: agents, conversations: conversations, messages: Array(stored.values), served: served)
    }

    private func upsert<T: Identifiable>(_ list: inout [T], _ item: T) where T.ID == String {
        if let i = list.firstIndex(where: { $0.id == item.id }) { list[i] = item } else { list.append(item) }
    }

    // MARK: what the screens read

    /// The person this phone is, on a server with people.
    var me: Person? { person(you) }
    func person(_ id: String?) -> Person? { id.flatMap { id in people.first { $0.id == id } ?? former.first { $0.id == id } } }
    /// Several people share this Tucano: names start to matter (who wrote, who's asked).
    var isShared: Bool { people.count > 1 }
    /// May change the Tucano itself (agents, connectors, skills, its settings, the wiki's decisions):
    /// an admin, or anyone on an older server, where the one person is the owner.
    var isAdmin: Bool { you == nil || me?.isAdmin == true }
    /// The installation's first agent is still to be made, by this person.
    var lacksFirstAgent: Bool { firstSetup?.lacksAgent(agents: !team.isEmpty) == true }
    var isOwner: Bool { you == nil || me?.role == "owner" }

    /// This Tucano answers every one of these methods: an entry that leads to another isn't shown.
    func serves(_ need: String...) -> Bool { served.all(need) }
    func silenced(_ conversationId: String) -> Bool { served.silences(conversationId, muted: muted) }
    /// The wiki, the memory, the skills or the routines are on this Tucano: without them, nothing leads there.
    func has(_ area: Served.Area) -> Bool { served.has(area) }
    /// May create agents and change them: the server says who, whatever their role.
    var managesAgents: Bool { agentAccess.manage && serves("createAgent", "updateAgent") }
    /// An AI service can write what a new agent does, from a few words.
    var draftsAgents: Bool { managesAgents && agentAccess.answers && serves("draftAgent") }
    /// The pause is why no agent answers now: said to everyone, where the page says it.
    var saysPaused: Bool { agentAccess.saysPaused(paused) }
    /// What may be done to this agent: its form, bringing it back, or nothing.
    func offers(_ a: Agent) -> AgentAccess.Change? { managesAgents ? agentAccess.offers(a) : nil }
    /// A new agent may start in test, seen only by who manages agents. `first`: the first of all, which never does.
    func testsAgents(first: Bool = false) -> Bool { managesAgents && serves("releaseAgent") && agentAccess.testsFirst(me, among: people, first: first) }
    /// May give this agent in test to the team.
    func releases(_ a: Agent) -> Bool { serves("releaseAgent") && agentAccess.releases(a) }
    func releasing(_ id: String) -> Bool { agentReleases.going(id) }
    func editsChannel(_ c: Conversation) -> Bool { c.edited(by: you, among: people) }

    /// On PostgreSQL: it lists what it answers, and says that some things changed without sending them.
    private var onPostgres: Bool { served.methods != nil }

    /// It says what a routine can look up. An older server lists nothing, and refuses to say.
    var servesSources: Bool { onPostgres && serves("routineSources") }

    /// Written by this phone's person.
    func isMine(_ a: Author) -> Bool {
        switch a {
        case .me: true
        case .person(let id): id == you
        default: false
        }
    }

    /// A person's name as a chat shows it: "Você" for me, the first name otherwise.
    func name(ofPerson id: String?) -> String {
        guard let id else { return String(localized: "Alguém") }
        if id == you { return String(localized: "Você") }
        return person(id)?.firstName.ifEmpty(String(localized: "Alguém")) ?? String(localized: "Alguém que saiu")
    }

    var team: [Agent] { agents.filter(\.isTeam) }
    func agent(_ id: String?) -> Agent? { id.flatMap { id in agents.first { $0.id == id } } }
    func conversation(_ id: String) -> Conversation? { conversations.first { $0.id == id } }
    func messageById(_ id: String) -> Message? { messages[id] }

    /// The lists, told that messages changed: at once when it's been a while, else once the burst settles.
    private func bump() {
        if !bumping && Date().timeIntervalSince(lastBump) > 0.1 {
            lastBump = Date()
            revision += 1
            return
        }
        guard !bumping else { return }
        bumping = true
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 100_000_000)
            guard let self else { return }
            self.bumping = false
            self.lastBump = Date()
            self.revision += 1
        }
    }

    /// A channel's name, or the agent's for a DM.
    func title(of c: Conversation) -> String { c.isChannel ? c.name : (agent(c.name)?.name ?? String(localized: "Conversa")) }

    /// A conversation, as it reads. A direct conversation is one line, as any chat: the replies the
    /// server keeps in threads come right under what they answer. A channel shows its threads folded.
    func timeline(_ conversationId: String) -> [Message] {
        _ = revision
        let flat = conversation(conversationId)?.isChannel == false
        return index.timeline(conversationId, flat: flat)
    }

    /// The latest reply in a thread, for the chip that opens it.
    func lastReply(to rootId: String) -> Message? {
        _ = revision
        return index.lastReply(to: rootId)
    }

    func thread(_ rootId: String) -> [Message] {
        _ = revision
        return index.thread(rootId)
    }

    func replies(to rootId: String) -> Int {
        _ = revision
        return index.replies(to: rootId)
    }

    func last(in conversationId: String) -> Message? {
        _ = revision
        return index.last(in: conversationId)
    }

    /// Conversations, the most recent first.
    var recentConversations: [Conversation] {
        _ = revision
        return conversations.sorted { index.lastAt($0.id) > index.lastAt($1.id) }
    }

    /// The approvals this person can decide now: on a server with people, the ones in their inbox
    /// (an agent's go to its person, whoever covers for them, and the admins).
    var pendingApprovals: [Approval] { (inbox?.approvals ?? approvals).filter(\.isPending).sorted { $0.createdAt > $1.createdAt } }

    /// Questions agents asked this person.
    var asked: [Question] { (inbox?.questions ?? []).filter { $0.state == "open" }.sorted { $0.createdAt > $1.createdAt } }

    /// Everything that waits on this person.
    var waitingDocuments: [WaitingDocument] { (inbox?.documents ?? []).sorted { $0.updatedAt < $1.updatedAt } }
    var waitingCount: Int { pendingApprovals.count + asked.count + waitingDocuments.count + proposals().count }

    /// Who is at work on what this person asked. Without the line, nobody knows.
    var working: [AtWork] {
        _ = replyNews
        return phase == .live ? replyBook.working : []
    }

    /// The agents at work in a conversation, each one once.
    func workingIn(_ conversationId: String) -> [String] {
        working.reduce(into: []) { ids, w in if w.conversationId == conversationId, !ids.contains(w.agentId) { ids.append(w.agentId) } }
    }

    var upcomingRoutines: [Routine] {
        guard has(.routines) else { return [] }
        return routines.filter { $0.enabled && $0.nextAt != nil }.sorted { ($0.nextAt ?? 0) < ($1.nextAt ?? 0) }
    }

    func isWorking(_ agentId: String) -> Bool { working.contains { $0.agentId == agentId } }

    // MARK: actions

    /// True once the server has it. A line that broke mid-way may have delivered it anyway: then
    /// it shows up in the conversation in a few seconds, and that counts as sent (no double).
    @discardableResult
    func send(_ text: String, to conversationId: String, thread: String? = nil) async -> Bool {
        await send(.sendMessage(text, to: conversationId, thread: thread), Outgoing(conversation: conversationId, thread: thread, text: text, existing: stored.values)) ?? false
    }

    /// The same for one that was waiting, with its files. nil: the line went before it did, and nothing was written. Who
    /// it calls has to be checked again.
    func send(_ item: PendingSend) async -> Bool? {
        await send(.sendMessage(item), Outgoing(conversation: item.conversation, thread: item.thread, text: item.text, existing: stored.values))
    }

    private func send(_ message: ServerCall, _ outgoing: Outgoing) async -> Bool? {
        do {
            try await link.call(message)
            return true
        } catch Link.Failure.refused(let why, _) {
            problem = String(localized: "Não consegui enviar a mensagem.") + " " + why
            return false
        } catch Link.Failure.gone {
            return nil
        } catch {
            for _ in 0..<20 {
                if stored.values.contains(where: { outgoing.matches($0) && isMine($0.author) }) { return true }
                try? await Task.sleep(nanoseconds: 500_000_000)
            }
            problem = String(localized: "Envio sem confirmação. Confira a conversa antes de repetir.")
            return false
        }
    }

    func called(by text: String, in conversationId: String) -> [Agent] {
        Mentions.called(by: text, in: conversation(conversationId), agents: agents, shared: isShared)
    }

    /// The option to send a message's files to the agents it calls: only once the server said that they answer.
    func fileOffer(_ draft: ChatDraft, in conversationId: String) -> FileOffer? {
        _ = replyNews
        return FileOffer(draft, in: conversation(conversationId), agents: agents, people: people,
                         replies: loaded ? replyBook.access : nil, computers: computers)
    }

    /// Earlier messages of a conversation, from the server, before what's here. False when there are none.
    @discardableResult
    func loadOlder(_ conversationId: String, through: String? = nil) async -> Bool {
        guard let asked = history.older(conversationId) else { return false }
        do {
            let answer = try await link.call(.olderMessages(conversationId, before: asked.before, through: through))
            guard history.counts(asked) else { return false }
            guard case .object(let o)? = answer, let page = try o["messages"]?.decode([Message].self) else { throw URLError(.cannotParseResponse) }
            let since: Double? = if case .number(let at)? = o["since"] { at } else { nil }
            try history.join(asked, page, since: since)
            revision += 1
            return !page.isEmpty
        } catch {
            if history.counts(asked) { problem = String(localized: "Não consegui trazer as mensagens anteriores.") }
            return false
        }
    }

    /// Waiting or being written.
    func goingReplies(_ conversationId: String, thread: String?) -> [AgentReply] {
        _ = replyNews
        return phase == .live ? replyBook.going(conversationId, thread: thread) : []
    }

    /// Ended without a whole answer, with another go.
    func replyAttempts(_ conversationId: String, thread: String?) -> [AgentReply] {
        _ = replyNews
        guard phase == .live else { return [] }
        return replyBook.attempts(conversationId, thread: thread) { agent($0)?.archived == true }
            .filter { $0.attempt == .goOn ? serves("continueAgentReply") : serves("retryAgentReply") }
    }

    /// Ended badly, with nothing to try.
    func replyOver(_ conversationId: String, thread: String?) -> AgentReply? {
        _ = replyNews
        return phase == .live ? replyBook.over(conversationId, thread: thread) { agent($0)?.archived == true } : nil
    }

    /// Agents are paused, and this conversation says so over its field.
    func pausedOver(_ conversationId: String, thread: String?) -> Bool {
        _ = replyNews
        let c = conversation(conversationId)
        return replyBook.pausedOver(conversationId, thread: thread, alone: c?.isChannel == false && agent(c?.name) != nil)
    }

    /// Another go at it would be refused: it was repeated already, here or on another device.
    func attemptGone(_ reply: AgentReply) -> Bool {
        _ = replyNews
        return phase == .live && replyBook.gone(reply)
    }

    /// The words of a reply being written: only the views that show them follow them.
    func live(_ reply: AgentReply) -> LiveText {
        if let l = lives[reply.id] { return l.words }
        let words = LiveText(replyBook.words(reply.conversationId, reply.id))
        lives[reply.id] = (reply.conversationId, words)
        return words
    }

    private func showWords(_ conversationId: String) {
        for (id, l) in lives where l.conversationId == conversationId { l.words.text = replyBook.words(conversationId, id) }
    }

    private func repliesChanged(_ conversationId: String) {
        showWords(conversationId)
        tellCleared()
        replyNews += 1
    }

    /// Decisions whose answer was lost: how they ended, now that it is here.
    private func tellCleared() {
        let ended = replyBook.cleared()
        guard !ended.isEmpty else { return }
        for p in ended { ownWords[p.id] = nil }
        var endings: [Ending] = []
        for p in ended { let e = p.ending ?? .unseen; if !endings.contains(e) { endings.append(e) } }
        let well = endings.filter(\.well).map(\.words).joined(separator: " ")
        let badly = endings.filter { !$0.well }.map(\.words).joined(separator: " ")
        if !well.isEmpty { tell(well, well: true, lost: true) }
        if !badly.isEmpty { tell(badly, well: false, lost: true) }
    }

    @ObservationIgnored private var toldWell = Told()
    @ObservationIgnored private var toldBadly = Told()
    /// Says how a decision ended, over what was said of another unless that one's answer was `lost`.
    func tell(_ words: String, well: Bool, lost: Bool = false) {
        guard well else { problem = toldBadly.next(problem, words, lost: lost); return } // said by the bar that shows it
        let said = toldWell.next(notice, words, lost: lost)
        notice = said
        UIAccessibility.post(notification: .announcement, argument: said)
    }

    /// With the AI service out too: what waits for this person can still be decided.
    @discardableResult
    private func loadReplies(_ conversationId: String) async -> Reading {
        guard phase == .live, serves("agentReplies"), !lost(conversationId) else { return .failed }
        let since = replyBook.reading()
        // Without it, the news of each reply still comes down the stream.
        guard let list = try? await link.call("agentReplies", ["conversationId": .string(conversationId)], as: [AgentReply].self), !stopped else { return .failed }
        guard replyBook.read(conversationId, since: since, list) else { return .overtaken }
        repliesChanged(conversationId)
        return .taken
    }

    private func loadOpenReplies(_ others: [String] = []) {
        for id in Set(onScreen + others + replyBook.doubtful) { Task { await loadReplies(id) } }
    }

    /// The inbox again, when the server only says it changed.
    private func readInboxAgain() { Task { await readInbox() } }
    private func readInbox() async {
        newsMeanwhile = true
        guard phase == .live, serves("inbox"), let asked = inboxBook.ask() else { return }
        // Without an answer, what's here stays, and the book says when to try again.
        let came = try? await link.call("inbox", as: Inbox.self)
        let next = inboxBook.ended(asked, came, now: sinceStart, live: !stopped && phase == .live)
        showInbox()
        switch next {
        case .over: break
        case .again: await readInbox()
        case .whole: await reload()
        }
    }

    /// Milliseconds on a clock that goes on while the phone sleeps, and that nobody sets.
    private var sinceStart: Double { started.duration(to: .now) / .milliseconds(1) }

    /// What the book says goes on screen, and its timer runs for what comes next.
    private func showInbox() {
        if inbox != inboxBook.shown { inbox = inboxBook.shown }
        if inboxKnown != inboxBook.known { inboxKnown = inboxBook.known }
        inboxTimer?.cancel()
        inboxTimer = nil
        guard !stopped, let wait = inboxBook.wait(sinceStart) else { return }
        inboxTimer = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(wait), clock: .continuous)
            if !Task.isCancelled { self?.lookAtInbox() }
        }
    }

    /// A question's time may be over, or a read that failed may be due again.
    private func lookAtInbox() {
        let due = inboxBook.tick(sinceStart)
        showInbox()
        if due { readInboxAgain() }
    }

    /// An access changed: the inbox empties now, as on the page, and is read again.
    private func withdrawInbox() {
        guard onPostgres, serves("inbox") else { return }
        inboxBook.withdraw()
        showInbox()
        readInboxAgain()
    }

    /// The routines again: the server only says they changed.
    private func readRoutinesAgain() { Task { await readRoutines() } }
    private func readRoutines() async {
        newsMeanwhile = true
        guard phase == .live, onPostgres, serves("listRoutines"), routineReads.ask() else { return }
        // Without an answer, what's here stays: the next news, or the next snapshot, brings them.
        let read = try? await link.call(.listRoutines, as: [Routine].self)
        let (keep, again) = routineReads.ended()
        guard !stopped, phase == .live else { return }
        if let read, keep {
            routines = read
            unsure.remove(.routines)
        }
        if again { await readRoutines() } else if unsure.contains(.routines) { await reload() }
    }

    /// An access changed: the routines it may have taken leave now, as on the page, and all are read again.
    private func withdrawRoutines(_ lost: (Routine) -> Bool) {
        guard onPostgres, serves("listRoutines") else { return }
        routines.removeAll(where: lost)
        unsure.insert(.routines)
        withdrawn.insert(.routines)
        routineReads.told()
        readRoutinesAgain()
    }

    func stop(_ reply: AgentReply) async {
        await act("cancelAgentReply", reply.named, failed: String(localized: "Não consegui parar."))
        await loadReplies(reply.conversationId)
    }

    /// Another go at a reply, from the start (with a direction, if any) or from where it was cut. Throws what the server refused.
    func attempt(_ reply: AgentReply, direction: String) async throws {
        defer { Task { await loadReplies(reply.conversationId) } }
        if reply.attempt == .goOn {
            try await request("continueAgentReply", reply.named)
        } else {
            try await request("retryAgentReply", reply.again(direction))
        }
    }

    /// The time zone a proposed routine's times are in.
    private(set) var serverZone: String?

    private var showsProposals: Bool { phase == .live && serves("decideApproval") }

    /// What agents propose, waiting for this person: in a conversation, in a thread, or everywhere.
    func proposals(_ conversationId: String? = nil, thread: String? = nil) -> [AgentReply] {
        _ = replyNews
        return showsProposals ? replyBook.proposed(conversationId, thread: thread) : []
    }

    func waitsOver(_ messageId: String) -> Bool {
        _ = replyNews
        return showsProposals && replyBook.waitsOver(messageId)
    }

    /// The latest one in a conversation that ended while this phone had it waiting, until it is closed.
    func endedProposal(_ conversationId: String, thread: String?) -> AgentReply? {
        _ = replyNews
        return showsProposals ? replyBook.ended(conversationId, thread: thread) : nil
    }

    func closeProposal(_ id: String) {
        replyBook.close(id)
        replyNews += 1
    }

    /// How the ones of the conversations read so far ended, the newest first.
    var endedProposals: [AgentReply] {
        _ = replyNews
        return showsProposals ? replyBook.allEnded : []
    }

    /// What this person wrote over a proposal and hasn't approved, by proposal: every card of it shows the same.
    var ownWords: [String: [String: String]] = [:]
    /// What is still in the editor of each: the card, and the editor with it, go while the line is down.
    var typedWords: [String: [String: String]] = [:]

    @ObservationIgnored private var visit = 0 // goes up when this phone is signed out

    /// The memories a screen shows, of every agent or of one: what it read goes when this person may no longer read it.
    func memoryShelf(agentId: String?) -> MemoryShelf {
        let shelf = MemoryShelf(self, agentId: agentId)
        shelves.add(shelf)
        return shelf
    }

    /// What a routine on screen can look up: read now, or as soon as the line opens.
    func sourcesShelf(_ routine: Routine) -> SourcesShelf {
        let shelf = SourcesShelf(self, routine)
        sources.add(shelf)
        if phase == .live { Task { await shelf.load() } }
        return shelf
    }

    func isDeciding(_ reply: AgentReply) -> Bool { deciding.has(reply.proposal?.id ?? "") }

    enum Decided { case ended(ToolProposal), unconfirmed }

    /// Approves or refuses what an agent proposed; `texts` are the words approved in place of the agent's, as the card
    /// showed them. Returns the proposal as it ended, unconfirmed when the server took it, or may have, but this phone
    /// couldn't read how it ended (it is told once it is read: tellCleared), or nil when there is nothing to say: it was
    /// already deciding it, or was signed out or lost the conversation meanwhile. Throws what the server refused.
    func decide(_ reply: AgentReply, approve: Bool, texts: [String: String] = [:]) async throws -> Decided? {
        guard let p = reply.proposal, let decision = p.decision(approve: approve, texts: texts) else { return nil }
        let visit = visit
        let ended = try await deciding.run(p.id) { () async throws -> Decided? in
            let doubted = replyBook.trust(p.id)
            var refused: Error?
            do { try await request("decideApproval", decision) } catch { refused = error }
            guard visit == self.visit, !self.lost(reply.conversationId) else { return nil }
            replyBook.decided(reply.conversationId, reply: refused == nil ? reply.id : nil)
            repliesChanged(reply.conversationId)
            let (known, now) = await readBack(accepted: refused == nil) {
                visit == self.visit ? await loadReplies(reply.conversationId) : .failed // which reads nothing of a lost conversation
            } now: {
                replyBook.proposal(reply.conversationId, p.id)
            }
            guard visit == self.visit, !self.lost(reply.conversationId) else { return nil }
            let lost = (refused as? Refusal)?.offline == true
            // The answer to this one was lost, or to one before it: it may have been decided, and how it is now says so.
            if let now, !now.waits, refused == nil || lost || doubted {
                ownWords[p.id] = nil
                return .ended(now)
            }
            if refused == nil || lost || doubted { replyBook.doubt(reply.conversationId, p.id) }
            if let refused, !lost || (known && now?.waits == true) { throw refused }
            if refused == nil { ownWords[p.id] = nil }
            return .unconfirmed
        }
        return ended ?? nil
    }

    /// Throws the server's refusal (or no connection), for the sheet to show and keep what was typed.
    func decide(_ a: Approval, approve: Bool, reason: String? = nil, always: Bool = false) async throws {
        var p: [String: JSON] = ["id": .string(a.id), "decision": .string(approve ? "approved" : "refused")]
        if always { p["always"] = .bool(true) }
        if let reason, !reason.isEmpty { p["reason"] = .string(reason) }
        try await request("decideApproval", p)
    }

    func setEnabled(_ r: Routine, _ on: Bool) async {
        await perform(.saveRoutine(r.turned(on)), failed: on ? String(localized: "Não consegui ligar a rotina.") : String(localized: "Não consegui desligar a rotina."))
    }

    func run(_ r: Routine) async { await perform(.runRoutine(r.id), failed: String(localized: "Não consegui rodar a rotina.")) }

    // people
    func answer(_ q: Question, _ text: String) async throws { try await request(.answerQuestion(q, text)) }
    /// Closes the question without an answer: the agent isn't woken.
    func dismiss(_ q: Question) async throws {
        try await request(.cancelQuestion(q))
        inboxBook.dismissed(q.id)
        showInbox()
    }
    /// One of a question's decisions answered on its card (nil clears it): kept on the question until it's sent.
    func answerDecision(_ messageId: String, _ index: Int, _ answer: Answer?) async throws {
        try await request(.answerDecision(messageId, index, answer))
    }
    /// Sends the decisions answered on the card, as this person's message.
    func submitDecisions(_ messageId: String) async throws { try await request(.submitDecisions(messageId)) }
    /// The open question of the inbox a reply asked, when it's this person's to answer (or waits for their yes).
    func asked(by messageId: String) -> Question? { asked.first { $0.id == messageId } }
    /// Without `about`, what they said they do stays as it is.
    func setMyName(_ name: String, about: String? = nil) async throws {
        try await save(ProfileChange(name: name, about: about)) { try await self.link.call(.setMyName(name, about: about)) }
        needsName = false
    }
    /// What someone said they do when they joined, saved behind the screens: a banner when it fails.
    func tellAbout(_ name: String, _ about: String) async {
        let access = preferences.access
        do {
            try await save(ProfileChange(name: name, about: about)) { try await self.link.call(.setMyName(name, about: about)) }
        } catch {
            guard access == preferences.access, let no = error as? Refusal else { return }
            problem = no.offline ? no.why : String(localized: "Não consegui salvar o que você faz.") + " " + no.why
        }
    }
    /// Nil takes it off.
    func setMyPicture(_ picture: String?) async throws {
        try await save(ProfileChange(picture: picture)) { try await self.link.call("setMyPicture", ["picture": picture.map(JSON.string) ?? .null]) }
    }
    private func save(_ sent: ProfileChange, write: @MainActor () async throws -> Void) async throws {
        switch await change(write, has: { sent.saved(in: self.me) }) {
        case .saved: return
        case .refused(let why): throw Refusal(why)
        case .left: throw Refusal(String(localized: "Sem conexão com o seu Tucano."), offline: true)
        case .unsure: throw Refusal(String(localized: "A resposta do servidor não chegou, e não deu para saber se o perfil foi salvo. Confira quando a conexão voltar."), offline: true)
        }
    }
    /// Leaving this Tucano for good: access ends, and what was mine alone (DMs, memories, my routines) goes now.
    func leave() async throws { try await request(.leave) }
    func watch(_ r: Routine, _ on: Bool) async { await perform(.watchRoutine(r.id, on), failed: String(localized: "Não consegui mudar o aviso.")) }
    /// May change this routine: admins any; a member their own.
    func canEdit(_ r: Routine) -> Bool { isAdmin || (!r.isTeams && (r.owner == nil || r.owner == you)) }
    func forget(_ m: Memory) async { await act("forgetMemory", ["id": .string(m.id)], failed: String(localized: "Não consegui esquecer.")) }

    func dm(with agent: Agent) async -> String? {
        if let c = conversations.first(where: { !$0.isChannel && $0.name == agent.id }) { return c.id }
        if let id = try? await link.call(.openDm(agent.id))?.plain { return id }
        problem = String(localized: "Não consegui abrir a conversa com \(agent.name).")
        return nil
    }

    private let keeping = Turns()
    /// The wiki takes this message: elsewhere the server always says no.
    func keepsInWiki(_ m: Message) -> Bool { serves("wikiKeepMessage") && m.wikiTakes(in: conversation(m.conversationId)) }
    /// Copies a message's text to the wiki, for everyone. False when it is on its way already. Throws what the server refused.
    func keepInWiki(_ m: Message) async throws -> Bool {
        let visit = visit
        return try await keeping.run(m.id) {
            // The answer counts the pages it changed: always none, for the text alone is kept.
            try await request("wikiKeepMessage", ["messageId": .string(m.id)])
            if visit == self.visit { notice = String(localized: "Mensagem guardada na wiki") }
            return true
        } ?? false
    }
    func wiki() async throws -> WikiIndex { try await link.call(.wiki, as: WikiIndex.self) }
    func wikiPage(_ title: String) async throws -> WikiPage { try await link.call(.wikiPage(title), as: WikiPage.self) }
    func wikiSearch(_ q: String) async throws -> [WikiHit] {
        guard has(.wiki) else { return [] }
        return try await link.call(.wikiSearch(q), as: [WikiHit].self)
    }

    var focusMessage: String?
    func openResult(_ m: Message) {
        focusMessage = m.id
        go(m.threadId.map { Route.thread(m.conversationId, $0) } ?? .chat(m.conversationId))
    }
    func openHit(_ hit: MessageHit) async {
        if messageById(hit.messageId) == nil {
            await loadOlder(hit.conversationId, through: hit.messageId)
        }
        if let m = messageById(hit.messageId) { openResult(m) }
        else { problem = String(localized: "Mensagem indisponível. Atualize a conversa.") }
    }
    func go(_ r: Route) { route = r }

    /// What an agent showed with a message.
    func artifacts(of messageId: String) -> [Artifact] { artifacts.filter { $0.messageId == messageId } }

    /// A file of the server's, signed in; pictures are kept while the app runs.
    @ObservationIgnored private var fetched: [String: Data] = [:]
    func fetch(_ path: String) async throws -> Data {
        if let d = fetched[path] { return d }
        let d = try await link.fetch(path)
        if d.count < 8_000_000 { fetched[path] = d }
        return d
    }

    func upload(_ file: URL) async throws -> String {
        do { return try await link.upload(file: file, forMessage: true) } catch Link.Failure.refused(let why, _) { throw Refusal(why) } catch { throw Refusal(String(localized: "Não consegui enviar o arquivo.")) }
    }

    /// The page of the server's to open in the app (an artifact, a preview), or nil.
    var page: URL?

    // MARK: what the "Tucano completo" did, now here: the same calls its page makes

    /// A call whose refusal the form shows: it throws the server's own words. `late`: what to say when
    /// the answer takes too long, for a call that may.
    @discardableResult
    func request(_ method: String, _ params: [String: JSON] = [:], late: String? = nil) async throws -> JSON? {
        do { return try await link.call(method, params) } catch Link.Failure.refused(let why, let code) { throw Refusal(why, code: code) } catch Link.Failure.timeout where late != nil { throw Refusal(late ?? "") } catch { throw Refusal(String(localized: "Sem conexão com o seu Tucano."), offline: true) }
    }

    /// As the invites ask (InviteLine): a protocol takes no default.
    @discardableResult
    func request(_ method: String, _ params: [String: JSON]) async throws -> JSON? { try await request(method, params, late: nil) }

    func request<T: Decodable>(_ method: String, _ params: [String: JSON] = [:], as type: T.Type, late: String? = nil) async throws -> T {
        guard let json = try await request(method, params, late: late) else { throw Refusal(String(localized: "Resposta vazia do servidor.")) }
        return try json.decode(T.self)
    }

    /// Fire and forget, with a banner when it fails.
    func perform(_ method: String, _ params: [String: JSON] = [:], failed: String) async { await act(method, params, failed: failed) }

    // The same for the calls the core writes.
    @discardableResult
    func request(_ call: ServerCall) async throws -> JSON? { try await request(call.method, call.params) }
    func request<T: Decodable>(_ call: ServerCall, as type: T.Type) async throws -> T { try await request(call.method, call.params, as: type) }
    func perform(_ call: ServerCall, failed: String) async { await act(call.method, call.params, failed: failed) }

    /// Deletes pages and brings versions back, over what the person saw.
    @ObservationIgnored private(set) lazy var wikiDesk = WikiDesk(self)

    // the wiki's pending changes
    func wikiChanges(state: String = "pending") async throws -> [WikiChange] { try await request(.wikiChanges(state), as: [WikiChange].self) }
    func applyWikiChange(_ id: String) async throws -> WikiChange { try await request(.wikiApplyChange(id), as: WikiChange.self) }
    func refuseWikiChange(_ id: String) async throws { try await request(.wikiRefuseChange(id)) }
    func saveWikiPage(title: String, body: String, kind: String?, expectedHash: String?) async throws -> WikiPage {
        try await request(.wikiSave(title, body: body, kind: kind, expectedHash: expectedHash), as: WikiPage.self)
    }

    // agents
    /// Makes the agent and puts it in its channels: its id, or nil when this person doesn't see it.
    /// Made, it stays, even when a channel doesn't take it.
    func createAgent(_ form: AgentFields, handleTyped: Bool, first: Bool = false) async throws -> String? {
        let visit = visit
        var f = form
        f.testing = form.testing && testsAgents(first: first)
        guard let id = try await makeAgent(f, handleTyped: handleTyped, first: first), visit == self.visit else { return nil }
        if first { firstSetup = FirstSetup(agentId: id, later: false) }
        let name = f.name.trimmingCharacters(in: .whitespacesAndNewlines)
        var read = true
        if agent(id) == nil { read = await reload() }
        guard visit == self.visit else { return nil }
        guard let made = agent(id) else {
            // The server would leave it out of the channels too, and say nothing.
            let unread = String(localized: "\(name) foi criado, mas o app perdeu contato com o servidor e ainda não mostra esse agente. Confira a lista quando a conexão voltar.")
            problem = switch f.unseen(read: read) {
            case .noAccess: String(localized: "\(name) foi criado, mas você ainda não vê esse agente. Peça acesso ao dono ou a um administrador.")
            case .notRead: unread
            case .notReadNorPlaced: "\(unread) \(String(localized: "Ele ainda não entrou nos canais que você escolheu."))"
            }
            return nil
        }
        if made.inTest { return id }
        if f.testing { problem = String(localized: "\(name) já está disponível para a equipe.") }
        var left: [String] = []
        for c in f.channelChanges(id, since: AgentFields(), in: conversations) {
            do { try await setMembers(c.id, c.agentIds) } catch { left.append("#\(conversation(c.id)?.name ?? "")") }
            guard visit == self.visit else { return nil }
        }
        if !left.isEmpty { problem = String(localized: "\(name) foi criado, mas não entrou em \(left.joined(separator: ", ")).") }
        return id
    }
    /// The agent with this name that a creation made though its answer never came.
    func madeBefore(_ name: String) -> Agent? { lostCreation?.made(named: name, among: agents) }
    /// Makes the agent; asked again after an answer that never came, goes on with the one it made. Nil when this phone was
    /// signed out meanwhile: nothing more is sent, since it would go as whoever comes next.
    private func makeAgent(_ f: AgentFields, handleTyped: Bool, first: Bool) async throws -> String? {
        let visit = visit
        var read = true
        if let lost = lostCreation {
            if madeBefore(f.name) == nil { read = await reload() }
            guard visit == self.visit else { return nil }
            if let made = madeBefore(f.name) {
                var was = lost.asked
                was.name = made.name; was.handle = handleTyped ? made.handle : f.handle
                if let p = f.changes(made.id, since: was) { try await sendAgent(p) }
                guard visit == self.visit else { return nil }
                if lost.asked.testing, !f.testing {
                    try await request("releaseAgent", ["id": .string(made.id)])
                    await reload()
                    guard visit == self.visit else { return nil }
                }
                lostCreation = nil
                return made.id
            }
        }
        let before = Set(agents.map(\.id))
        do {
            var p = f.creation(handleTyped: handleTyped)
            if first { p["first"] = .bool(true) }
            return try await request("createAgent", p, as: Agent.self).id
        } catch let r as Refusal where r.offline {
            if visit == self.visit { lostCreation = LostCreation(asked: f, before: before) }
            throw r
        } catch let r as Refusal where nameTaken(r) {
            guard lostCreation?.mayBeMade(named: f.name, me: me, read: read) == true else { throw NameTaken(why: r.why) }
            throw NameTaken(why: String(localized: "Esse nome já está em uso, talvez pelo agente que você acabou de criar e ainda não vê. Confirme com o dono ou um administrador antes de criar outro."))
        }
    }
    /// Tells the refusal of a name apart from the others.
    private func sendAgent(_ p: [String: JSON]) async throws {
        do { try await request("updateAgent", p) } catch let r as Refusal where nameTaken(r) { throw NameTaken(why: r.why) }
    }
    /// Gives an agent in test to the team: true once it has it, false when there is nothing to say.
    func releaseAgent(_ id: String) async throws -> Bool { try await agentReleases.release(id) }
    /// Sends what changed of an agent since its form opened (`was`), then the channels it goes into or leaves. `mayBeSaved`:
    /// the server took the change, or its answer never came. Not called for one it refused.
    func updateAgent(_ id: String, from was: AgentFields, to now: AgentFields, mayBeSaved: () -> Void = {}) async throws {
        if let p = now.changes(id, since: was) {
            do { try await sendAgent(p) } catch let r as Refusal where r.offline {
                mayBeSaved()
                throw r
            }
            mayBeSaved()
        }
        for c in now.channelChanges(id, since: was, in: conversations) { try await setMembers(c.id, c.agentIds) }
    }
    /// What an agent for this job would be told. Nothing is saved.
    func draftAgent(_ job: String, ai: AiChoice?) async throws -> JobDraft {
        var p: [String: JSON] = ["job": .string(job.trimmingCharacters(in: .whitespacesAndNewlines))]
        if let ai { p["ai"] = ai.json }
        return try await request("draftAgent", p, as: JobDraft.self, late: String(localized: "O rascunho está demorando demais. Tente de novo daqui a pouco."))
    }
    /// What is connected here for an agent to answer through.
    func aiOptions() async throws -> AiOptions { try await request("aiOptions", as: AiOptions.self) }
    /// Opens where an agent is at work.
    func openWork(_ w: AtWork) {
        if let thread = w.threadId { open(conversation: w.conversationId, root: thread) } else { go(.chat(w.conversationId)) }
    }
    private func open(conversation id: String, root: String) {
        guard let c = conversation(id) else { return }
        go(c.isChannel ? .thread(id, root) : .chat(id))
    }
    func archiveAgent(_ id: String, _ archived: Bool) async throws { try await request("archiveAgent", ["id": .string(id), "archived": .bool(archived)]) }

    // channels
    func createChannel(_ name: String) async throws -> String? { try await request(.createChannel(name))?.plain }
    func renameChannel(_ id: String, _ name: String) async throws { try await request(.renameChannel(id, name)) }
    func setTopic(_ id: String, _ topic: String) async throws { try await request(.setTopic(id, topic)) }
    func setMembers(_ id: String, _ agents: [String]) async throws { try await request(.setChannelMembers(id, agents)) }
    func deleteConversation(_ id: String) async throws { try await request(.deleteConversation(id)) }

    // summaries
    /// A thread's summary isn't this person's to read: what it covers is from before people came in.
    func hidesSummary(_ rootId: String) -> Bool { messageById(rootId).map(history.hidesSummary) ?? false }
    /// What the agents remember of a conversation's older part, or of a thread's, as it is now.
    func openSummary(_ conversationId: String, root: Message?) async throws -> OpenSummary {
        if let root {
            let now = messageById(root.id) ?? root
            return .thread(now.id, text: now.threadSummary ?? "", at: now.threadSummaryAt)
        }
        let c = conversation(conversationId)
        if c?.isChannel == true, onPostgres, serves("channelSummary") {
            return .channel(conversationId, try await request(.channelSummary(conversationId), as: ChannelSummary.self))
        }
        return .direct(conversationId, text: c?.summary ?? "")
    }
    func saveSummary(_ s: OpenSummary, _ text: String) async throws {
        if s.isThread { try await request("editThreadSummary", s.changed(text)) } else { try await request("editSummary", s.changed(text)) }
    }
    func redoSummary(_ s: OpenSummary) async throws {
        if s.isThread { try await request("summarizeThreadNow", s.redone) } else { try await request("summarizeNow", s.redone) }
    }

    // routines
    func removeRoutine(_ id: String) async throws { try await request(.removeRoutine(id)) }
    func checkTrigger(_ trigger: JSON) async throws -> String { try await request(.checkTrigger(trigger))?.plain ?? "" }

    // the connected services
    /// Sees and changes them: an admin, once the app knows who this is.
    var managesConnections: Bool { you != nil && isAdmin && serves("connections") }

    /// Nothing read before this counts any more: an answer to it is let go.
    private func forgetConnections(left: Bool = false) {
        connectionWork.forget(left: left)
        connections = nil
        connectionsUnread = false
        refusedSignIn = nil
    }

    /// The services as they are now. The news of them says nothing else.
    func readConnections() async {
        guard phase == .live, managesConnections, connectionWork.read() else { return }
        let session = connectionWork.session
        _ = await askConnections()
        // Said to have ended also when the store stopped meanwhile: it may start again.
        guard let again = connectionWork.ended(in: session), !stopped else { return }
        if again { await readConnections() }
    }

    /// What the server has now, shown unless something asked for after it already is. Neither a list nor a no: there was no answer.
    private func askConnections() async -> (list: Connections?, refused: Bool) {
        let session = connectionWork.session, place = connectionWork.turn()
        var now: Connections?, refused = false
        do { now = try await link.call("connections", as: Connections.self) }
        // A no is about who asks: nothing stays. Without an answer, what's here does, and the screen says that it may be old.
        catch Link.Failure.refused { refused = true } catch {}
        guard !stopped, session == connectionWork.session, connectionWork.stands(place) else { return (now, refused) }
        connectionsUnread = now == nil
        if now != nil || refused { connections = now }
        return (now, refused)
    }

    /// Being changed now: the service itself, or what one agent may do with it.
    func changingConnection(_ id: String, agent: String? = nil) -> Bool { connectionWork.isChanging(agent.map { "\(id) \($0)" } ?? id) }

    /// Once at a time for each thing changed. Nil: it is on its way already, or whoever asked has since lost the right or
    /// left. When the answer is lost, what the server has now says whether it went through (`went`), and `doubt` is said
    /// when that can't be told either.
    private func changeConnection<T>(_ key: String, _ what: AskedOfConnections, went: T, doubt: String, _ change: () async throws -> T) async throws -> T? {
        guard connectionWork.change(key) else { return nil }
        let session = connectionWork.session
        do {
            let done = try await change()
            return connectionWork.changed(key, in: session) ? done : nil
        } catch let lost as Refusal where lost.offline && session == connectionWork.session {
            let has = await askConnections()
            guard connectionWork.changed(key, in: session), !has.refused else { return nil }
            switch what.went(by: has.list) {
            case .done: return went
            case .undone: throw Refusal(lost.why)
            case .unknown: throw Refusal(doubt, offline: true)
            }
        } catch {
            guard connectionWork.changed(key, in: session) else { return nil }
            throw error
        }
    }

    /// The same, with a banner when it fails or nobody can tell: whether it went through.
    private func tryChange(_ key: String, _ what: AskedOfConnections, failed: String, _ change: () async throws -> Void) async -> Bool {
        let doubt = String(localized: "A resposta do servidor não chegou, e não deu para saber se deu certo. Veja como está o conector antes de tentar de novo.")
        do {
            return try await changeConnection(key, what, went: (), doubt: doubt, change) != nil
        } catch {
            if phase != .signedOut { problem = (error as? Refusal).map { $0.offline ? $0.why : "\(failed) \($0.why)" } ?? failed }
            return false
        }
    }

    /// Connects a service, or signs in again to one; what was typed goes up and is kept nowhere. Nil: one is on its way already.
    func connect(_ target: ServiceTarget, _ typed: [String: String]) async throws -> ConnectOutcome? {
        let doubt = String(localized: "Não sei se o serviço foi conectado. Confira a lista antes de tentar de novo.")
        let p = target.params(typed), what = target.asked(typed, has: connections)
        if case .again(let c, _) = target {
            return try await changeConnection(c.id, what, went: .connected, doubt: doubt) { try await request("reconnectService", p, as: ConnectOutcome.self) }
        }
        return try await changeConnection("", what, went: .connected, doubt: doubt) { try await request("connectService", p, as: ConnectOutcome.self) }
    }
    func connectionTools(_ id: String) async throws -> [ConnectionTool] { try await request("connectionTools", ["id": .string(id)], as: [ConnectionTool].self) }
    func checkConnection(_ c: Connection) async {
        let since = connections?.find(c.id)?.checkedAt ?? c.checkedAt
        if await tryChange(c.id, .check(c.id, since: since), failed: String(localized: "Não consegui conferir."), { try await request("checkConnection", ["id": .string(c.id)]) }) {
            notice = String(localized: "\(c.name) respondeu e as ferramentas estão atualizadas.")
        }
    }
    func renameConnection(_ c: Connection, _ name: String) async {
        _ = await tryChange(c.id, .rename(c.id, name), failed: String(localized: "Não consegui mudar o nome.")) {
            try await request("renameConnection", ["id": .string(c.id), "name": .string(name.trimmingCharacters(in: .whitespacesAndNewlines))])
        }
    }
    func removeConnection(_ c: Connection) async -> Bool {
        await tryChange(c.id, .remove(c.id), failed: String(localized: "Não consegui remover.")) { try await request("removeConnection", ["id": .string(c.id)]) }
    }
    func setConnectionAccess(_ c: Connection, agent: String, _ level: ConnectionLevel) async {
        _ = await tryChange("\(c.id) \(agent)", .access(c.id, agent: agent, level), failed: String(localized: "Não consegui mudar o acesso.")) {
            try await request("setConnectionAccess", ["id": .string(c.id), "agentId": .string(agent), "level": .string(level.rawValue)])
        }
    }
    func finishes(_ back: SignInReturn) -> Bool { back.isOf(server.origin) }
    /// Ends a sign-in whose page sent the person back to the app (SignInReturn). The same link come twice at once is
    /// finished once, and the first says how it ended.
    func finishSignIn(_ back: SignInReturn) async {
        guard connectionWork.finish(back.state) else { return }
        let hearer = connectionWork.hearer, session = managesConnections ? connectionWork.session : nil
        let end = await link.finishSignIn(back, language: Spoken.shared.isEnglish ? "en" : "pt-BR")
        connectionWork.finished(back.state)
        guard !stopped, phase != .signedOut, hearer == connectionWork.hearer, session == nil || session == connectionWork.session else { return }
        switch end {
        case .connected(let name): notice = String(localized: "\(name) foi conectado.")
        case .refused(let why):
            let no = RefusedSignIn(state: back.state, why: why, after: refusedSignIn)
            problem = no.why
            refusedSignIn = no
        case .signedOut:
            phase = .signedOut
            return
        case .inDoubt: problem = String(localized: "Não sei se o serviço foi conectado. Confira a lista antes de tentar de novo.")
        }
        await readConnections()
    }

    // the AI accounts
    /// What this person reaches of them, once the app knows who this is: all, for who runs the installation, or only their own.
    var aiReach: AiReach? {
        guard you != nil else { return nil }
        if isAdmin { return serves("aiSettings") ? .installation : nil }
        return serves("myAiAccounts") ? .own : nil
    }

    /// Nothing read before this counts any more: an answer to it is let go.
    private func forgetAi() {
        aiWork.forget()
        aiFor = nil
        ai = nil
        aiUnread = false
    }

    /// What was read belongs to who could read it: a role that changed starts over.
    private func followAi(again: Bool) {
        let reach = aiReach, changed = reach != aiFor
        if changed { forgetAi() }
        aiFor = reach
        if again || changed { Task { await readAi() } }
    }

    /// The accounts as they are now. The news of them says nothing else.
    func readAi() async {
        guard phase == .live, let reach = aiReach, reach == aiFor, aiWork.read() else { return }
        let session = aiWork.session
        var read: AiHere?, refused = false
        do {
            read = reach == .installation ? try AiHere(installation: await link.call("aiSettings") ?? .null) : try AiHere(own: await link.call("myAiAccounts") ?? .null)
        } catch { if case Link.Failure.refused = error { refused = true } }
        guard let again = aiWork.ended(in: session), !stopped else { return }
        // Refused, it isn't this person's to see. With no answer, what's here stays, and the screen says that it may be old.
        if refused { ai = nil }
        aiUnread = read == nil
        if let read { ai = read }
        if again { await readAi() }
    }

    /// What an agent answers through, as the count of who chose each account sees it.
    private func chosenAi(_ a: Agent?) -> AiChoice? { a.flatMap { $0.archived ? nil : AiChoice($0.raw["ai"]) } }

    /// Being changed now: an account, a provider's key, or the default model (`default`).
    func changingAi(_ id: String) -> Bool { aiWork.isChanging(id) }
    /// False: one is on its way already, or how it ended is no longer this person's to know: they signed out, or lost the right.
    private func changeAi(_ id: String, _ change: () async throws -> Void) async throws -> Bool {
        guard aiWork.change(id) else { return false }
        let session = aiWork.session
        do {
            try await change()
            return aiWork.changed(id, in: session)
        } catch {
            guard aiWork.changed(id, in: session) else { return false }
            throw error
        }
    }
    /// The same, with a banner when it fails: whether it went through.
    private func tryAi(_ id: String, failed: String, _ change: () async throws -> Void) async -> Bool {
        do { return try await changeAi(id, change) } catch {
            problem = (error as? Refusal).map { "\(failed) \($0.why)" } ?? failed
            return false
        }
    }

    func renameAiAccount(_ a: Subscription, _ name: String) async {
        _ = await tryAi(a.id, failed: String(localized: "Não consegui mudar o nome.")) {
            try await request("renameAiAccount", ["id": .string(a.id), "name": .string(name.trimmingCharacters(in: .whitespacesAndNewlines))])
        }
    }
    func removeAiAccount(_ a: Subscription) async -> Bool {
        await tryAi(a.id, failed: String(localized: "Não consegui remover.")) { try await request("removeAiAccount", ["id": .string(a.id)]) }
    }
    func setAiAudience(_ a: Subscription, _ audience: Subscription.Audience) async {
        _ = await tryAi(a.id, failed: String(localized: "Não consegui mudar para quem ela responde.")) {
            try await request("setAiAccountAudience", ["id": .string(a.id), "audience": .string(audience.rawValue)])
        }
    }
    /// The provider checks it, and it goes up and is kept nowhere. Throws why it wasn't taken; false: one is on its way already, or the person left.
    func connectAiKey(_ provider: String, _ key: String) async throws -> Bool {
        let late = String(localized: "O provedor está demorando demais. Confira a lista antes de tentar de novo.")
        return try await changeAi(provider) {
            try await request("connectAiProvider", ["provider": .string(provider), "key": .string(key.trimmingCharacters(in: .whitespacesAndNewlines))], late: late)
        }
    }
    func checkAiKey(_ provider: String, name: String) async {
        if await tryAi(provider, failed: String(localized: "Não consegui conferir."), { try await request("checkAiProvider", ["provider": .string(provider)]) }) {
            notice = String(localized: "\(name) aceitou a chave.")
        }
    }
    func removeAiKey(_ provider: String) async {
        _ = await tryAi(provider, failed: String(localized: "Não consegui remover.")) { try await request("removeAiProvider", ["provider": .string(provider)]) }
    }
    func setAiDefault(_ choice: AiChoice?) async {
        _ = await tryAi("default", failed: String(localized: "Não consegui mudar o modelo padrão.")) { try await request("setAiDefault", ["choice": choice?.json ?? .null]) }
    }

    // skills
    @ObservationIgnored private lazy var skillBook = SkillBook { [weak self] method, params in try await self?.request(method, params) }
    /// The skills as this person may see and change them.
    var library: SkillLibrary { SkillLibrary(skillBook.skills, admin: isAdmin, standing: skillBook.standing) }
    func readSkills() async { await skillBook.read() }
    /// A form for a skill, or for a new one.
    func skillDesk(_ existing: Skill?) -> SkillDesk { SkillDesk(skillBook, existing) }
    func skillVersions(_ id: String) async throws -> [SkillVersion] { try await skillBook.versions(id, admin: isAdmin) }
    func archiveSkill(_ s: Skill, _ archived: Bool) async -> Bool { said(await skillBook.archive(s, archived), failed: String(localized: "Não consegui arquivar.")) }
    func removeSkill(_ s: Skill) async -> Bool { said(await skillBook.remove(s), failed: String(localized: "Não consegui apagar.")) }
    func restoreSkill(_ s: Skill, _ v: SkillVersion) async -> Bool { said(await skillBook.restore(s, v), failed: String(localized: "Não consegui voltar.")) }

    // the agents' computers (Computers.swift)
    @ObservationIgnored private(set) lazy var computers = ComputerBook(self)
    /// May say which agents use one, on a Tucano that has them.
    var managesComputers: Bool { isAdmin && serves("agentComputers", "setComputerAccess") }
    func allowComputer(_ agentId: String, _ allowed: Bool) async -> Bool {
        let failed = String(localized: "Não consegui mudar o acesso.")
        switch await computers.allow(agentId, allowed) {
        case .done: return said(.done, failed: failed)
        case .busy, .stale: return false
        case .failed(let error): return said(.failed(error), failed: failed)
        }
    }

    /// Whether it went through; what the server refused goes to the banner.
    private func said(_ end: SkillChange, failed: String) -> Bool {
        switch end {
        case .done: return true
        case .busy: return false
        case .failed(let error):
            if let no = error as? Refusal, !no.offline { problem = "\(failed) \(no.why)" } else { problem = failed }
            return false
        }
    }

    // settings
    var theme: String { preferences.theme }
    var language: String? { preferences.language }
    /// No agent starts to work, for the whole installation.
    var paused: Bool { preferences.paused }

    /// The account's theme, as this phone draws it. `black`: how dark it was so far.
    func look(black: Bool) -> Look { preferences.look(black: black) }

    func setLook(_ look: Look, keepBlack: @MainActor (Bool) -> Void) async {
        await choose(look, keepBlack: keepBlack, write: { try await self.link.call("setMyTheme", ["theme": $0]) }, ended: said)
    }
    func setLanguage(_ language: String) async {
        await choose("language", .string(language), write: { try await self.link.call("setMyLanguage", ["language": $0]) }, ended: said)
    }
    func setPaused(_ paused: Bool) async {
        await choose("paused", .bool(paused), write: { try await self.link.call("pauseAgents", ["paused": $0]) }, ended: { end, refused in
            if end.keep != nil { self.pauseReplies() }
            self.said(end, refused)
        })
    }

    /// A preference refused with nothing newer: the one before is back, and why goes to the banner. So does that
    /// nobody knows of one without an answer.
    private func said(_ end: Picks.Ended, _ refused: String?) {
        if end.failed { problem = [String(localized: "Não consegui salvar a configuração."), refused ?? ""].filter { !$0.isEmpty }.joined(separator: " ") }
        if end.unsure { problem = unsureOfSetting }
    }
    private var unsureOfSetting: String { String(localized: "A resposta do servidor não chegou, e não deu para saber se a configuração foi salva. Confira quando a conexão voltar.") }

    /// The replies follow the pause the server confirmed.
    private func pauseReplies() {
        replyBook.access.paused = settings.raw["paused"] == .bool(true)
        replyNews += 1
    }

    /// The app opens without what is missing.
    func putOffFirstSetup() async { await tell(.putOffFirstSetup) { try await self.link.call("putOffFirstSetup", ["later": .bool(true)]) } }
    /// The team was met: nothing receives this person again.
    func endArrival() async { await tell(.endArrival) { try await self.link.call("endArrival", [:]) } }
    /// A failure is only said: nothing waits on it.
    private func tell(_ told: OpeningStep.Tells, write: @MainActor () async throws -> Void) async {
        switch await change(write, has: { told.kept(setup: self.firstSetup, arrival: self.arrival) }) {
        case .saved, .left: return
        case .refused(let why): problem = "\(String(localized: "Não consegui salvar a configuração.")) \(why)"
        case .unsure: problem = unsureOfSetting
        }
    }

    /// A step of the first opening was left: what the server has to know of it.
    func leftStep(_ step: OpeningStep, later: Bool) async {
        switch step.leaves(later: later, lacksAgent: lacksFirstAgent) {
        case .endArrival: await endArrival()
        case .putOffFirstSetup: await putOffFirstSetup()
        case nil: break
        }
    }

    private func act(_ method: String, _ params: [String: JSON], failed: String) async {
        do { try await link.call(method, params) } catch {
            if case Link.Failure.refused(let why, _) = error { problem = "\(failed) \(why)" } else { problem = failed }
        }
    }

    // MARK: notifications, while the app is open or just put away

    @ObservationIgnored private let registration = PushRegistration()
    @ObservationIgnored private var pushTask: Task<Void, Never>?
    private(set) var pushReady = false
    private(set) var chatPins: Set<String>
    func toggleChatPin(_ id: String) {
        let next = chatPins.symmetricDifference([id])
        do { try offline.saveChatPins(next) } catch { problem = error.localizedDescription; return }
        chatPins = next
    }

    private(set) var favorites: [Offline.Favorite]
    func toggleFavorite(_ chat: String, _ id: String) {
        let item = Offline.Favorite(chat: chat, id: id)
        var next = favorites.filter { $0 != item }
        if next.count == favorites.count { next.insert(item, at: 0) }
        do { try offline.saveFavorites(next) } catch { problem = error.localizedDescription; return }
        favorites = next
    }

    private(set) var muted: [String]
    func toggleMute(_ chat: String) {
        let ids = muted.contains(chat) ? muted.filter { $0 != chat } : muted + [chat]
        guard ids.count <= 10 else { problem = String(localized: "Você pode silenciar até 10 conversas por aparelho."); return }
        do { try offline.saveMuted(ids) } catch { problem = error.localizedDescription; return }
        muted = ids
        notice = String(localized: "Filtro local salvo. Confira o registro em Notificações.")
        pushReady = false
        registration.reset()
        registerPush(force: true)
    }

    func registerPush(force: Bool = false) {
        guard phase == .live, task != nil, serves("setPush") else { return }
        let center = PushCenter.shared
        if force {
            registration.reset()
            pushTask?.cancel()
            pushTask = nil
            pushReady = false
        }
        guard let token = center.token else {
            if center.permission == .denied {
                pushReady = false
                registration.reset()
                Task { try? await link.call("setPush", ["handle": .null]) }
            }
            return
        }
        guard pushTask == nil, !registration.isCurrent(token) else { return }
        pushTask = Task {
            let result = await registration.register(token, handle: {
                try await center.handle(for: token, muted: self.muted)
            }, give: { handle in
                let reply = try await self.link.call("setPush", ["handle": .string(handle), "tag": .string(self.server.id.uuidString)])
                guard case .object(let fields) = reply else { return false }
                return fields["on"] == .bool(true)
            })
            guard !Task.isCancelled else { return }
            pushTask = nil
            pushReady = result
            if token != center.token { registerPush() }
        }
    }

    private func notify(title: String, body: String, conversationId: String?) {
        if let conversationId, silenced(conversationId) || history.gone(conversationId) { return }
        if UIApplication.shared.applicationState == .active, conversationId != nil, conversationId == openConversation { return }
        if UIApplication.shared.applicationState == .background && pushReady { return }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        content.userInfo = ["server": server.id.uuidString]
        if let conversationId { content.userInfo["conversation"] = conversationId }
        // Only once the person said yes (from the card on Today): adding one before would make iOS ask out of nowhere.
        Task {
            let center = UNUserNotificationCenter.current()
            guard PushCenter.allowed(await center.notificationSettings().authorizationStatus) else { return }
            try? await center.add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
        }
    }
}

/// One reply's words while it is written (Store.live): the row that shows them follows this, and
/// nothing else redraws.
@MainActor @Observable
final class LiveText {
    var text: String
    init(_ text: String) { self.text = text }
}
