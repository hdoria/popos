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

/// One Tucano, live: the snapshot it sends when the line opens, kept current by its events.
/// Everything the screens show comes from here, and every action goes through here.
@MainActor @Observable
final class Store {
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
                inbox = nil
                approvals = []
                memories = []
                people = []
                routines = []
                artifacts = []
                connectors = []
                forgetConnections()
                forgetAi()
                skillBook.left()
                drafts.removeAll()
                openDrafts.removeAll()
                index = MessageIndex()
                // The same book: a new one starts its clock over, and a read from before would pass for a later one.
                replyBook.open(ReplyAccess(available: false, paused: false))
                lives.removeAll()
                replyNews += 1
                conversations = []
                agents = []
                revision += 1
                loaded = false
            }
        }
    }
    var settings = Settings()
    private(set) var served = Served() // the methods this Tucano answers
    private(set) var agentAccess = AgentAccess() // what this person may do with agents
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
    var computers: [String: ComputerInfo] = [:] // by agent
    var browsers: [String: BrowserView] = [:] // by agent
    var isolatedComputers = false // agents can have an isolated Linux computer (Docker is there)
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
    @ObservationIgnored private var lives: [String: (conversationId: String, words: LiveText)] = [:] // by reply
    @ObservationIgnored private var inboxReads = Reread()
    @ObservationIgnored private var aiFor: AiReach?
    var inbox: Inbox? // nil: an older server
    var route: Route? // a screen to open from anywhere (a card that created an agent); the open tab takes it
    // The messages, read only through `revision`: their changes come together at most ten times
    // a second (bump). The screens stay still while agents write.
    @ObservationIgnored private var index = MessageIndex()
    private var stored: [String: Message] { index.messages }
    var messages: [String: Message] { _ = revision; return stored }
    private(set) var revision = 0 // goes up with every change to the messages, for the lists that read them
    @ObservationIgnored private var bumping = false
    @ObservationIgnored private var lastBump = Date.distantPast
    private var lostCreation: LostCreation?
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
    private var cursors: [String: Double] = [:]
    private(set) var wholeHistory: Set<String> = []
    @ObservationIgnored private var reloading: Task<Void, Never>? // the snapshot on its way, for whoever asks meanwhile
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
            index = MessageIndex(Dictionary(cached.messages.map { ($0.id, $0) }, uniquingKeysWith: { $1 }))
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
            guard let self, let draft, !self.stopped, self.phase != .signedOut else { return }
            do { try self.offline.save(draft, key: key) }
            catch { self.problem = String(localized: "Estes anexos só estão salvos nesta sessão.") }
        }
        openDrafts[key] = draft
        return draft
    }

    private func keepDraft(_ text: String, _ conversationId: String, thread: String?) {
        let key = conversationId + "|" + (thread ?? "")
        guard !stopped && phase != .signedOut else { return }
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
        Task { try? await link.call("markRead", ["conversationId": .string(conversationId)]) }
    }

    /// The app came back: after more than a moment away the line is likely dead (iOS froze it, and
    /// a quiet line says nothing either way for up to 25 s), so a new one now. After a moment only,
    /// the open conversation counts as seen again, and a server that doesn't take that has lost the
    /// line too.
    func resume() {
        let away = pausedAt.map { Date().timeIntervalSince($0) } ?? 0
        pausedAt = nil
        Task {
            if Link.stale(away: away, quiet: await link.quiet()) { await link.reconnect(); return }
            let top = openConversation
            if let top { markRead(top) }
            if await !link.viewing(top, timeout: 5) { await link.reconnect() }
        }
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
        task?.cancel()
        task = nil
        Task { await link.stop() }
    }

    private func handle(_ incoming: Incoming) async {
        switch incoming {
        case .hello:
            phase = .connecting
            // One asked while there was no line may have given up as this one came: then one of its own.
            await reloading?.value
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
        case .synced: await reloading?.value
        }
    }

    /// The whole state again, as it is from now on: one already on its way may be from before.
    func reload() async {
        await reloading?.value
        await catchUp()
    }

    /// The whole state, for a line that opens or comes back: the one on its way serves. One at a
    /// time: with two, the failure of one would undo what the other brought.
    func catchUp() async {
        if let reloading { return await reloading.value }
        let task = Task {
            await takeSnapshot()
            reloading = nil
        }
        reloading = task
        await task.value
    }

    private func takeSnapshot() async {
        do {
            let snap = try await link.call("snapshot", as: Snapshot.self)
            guard !stopped, phase != .signedOut else { return }
            settings = snap.settings
            served = snap.served
            agentAccess = snap.agentAccess
            agents = snap.agents
            conversations = snap.conversations
            approvals = snap.approvals
            routines = snap.routines
            memories = snap.memories
            connectors = snap.connectors
            skillBook.opened(snap.skills)
            isolatedComputers = snap.isolatedComputers
            artifacts = snap.artifacts
            computers = Dictionary(snap.computers.map { ($0.agentId, $0) }, uniquingKeysWith: { $1 })
            browsers = Dictionary(snap.browsers.map { ($0.agentId, $0) }, uniquingKeysWith: { $1 })
            var fresh = Dictionary(snap.messages.map { ($0.id, $0) }, uniquingKeysWith: { $1 })
            // A revived thread can predate the continuous window by years.
            var bounds = snap.since ?? [:]
            if snap.since == nil {
                for m in snap.messages { bounds[m.conversationId] = min(bounds[m.conversationId] ?? .infinity, m.at) }
            }
            for m in stored.values where loaded && m.at < (bounds[m.conversationId] ?? -.infinity) && fresh[m.id] == nil {
                fresh[m.id] = m
            }
            // Only join windows that share an item inside both continuous ranges.
            // A reply from before either boundary cannot prove continuity.
            var complete: Set<String> = snap.since == nil ? [] : Set(snap.conversations.map(\.id)).subtracting(bounds.keys)
            if loaded, snap.since != nil {
                for m in snap.messages {
                    let chat = m.conversationId
                    guard let start = bounds[chat], m.at >= start, stored[m.id] != nil else { continue }
                    if wholeHistory.contains(chat) { complete.insert(chat) }
                    else if let prior = cursors[chat], m.at >= prior { bounds[chat] = min(start, prior) }
                }
            }
            cursors = bounds
            wholeHistory = complete
            index = MessageIndex(fresh)
            people = snap.people
            former = snap.former
            you = snap.you
            needsName = snap.needsName
            inboxReads.told()
            inbox = snap.you == nil ? nil : (snap.inbox ?? Inbox())
            replyBook.open(snap.replies, snap.atWork)
            lives.removeAll()
            replyNews += 1
            revision += 1
            invitesRevision += 1
            loaded = true
            phase = .live
            loadOpenReplies()
            if managesConnections { Task { await readConnections() } } else { forgetConnections() }
            followAi(again: true)
            try? offline.cache(snap)
            flushQueue()
            registerPush()
        } catch Link.Failure.signedOut {
            phase = .signedOut
        } catch {
            // A key taken off stays said: the snapshot can't come without one (only a hello clears it).
            if phase != .signedOut { phase = .offline }
        }
    }

    private func apply(_ e: Event) {
        if case .agent(let a) = e { skillBook.heard(e, was: agent(a.id)) } else { skillBook.heard(e) }
        switch e {
        case .message(let m):
            index.put(m)
            bump()
            if replyBook.answered(m) {
                // The message shows as its reply goes: waiting for the burst would leave neither for a moment.
                revision += 1
                repliesChanged(m.conversationId)
                Task { await loadReplies(m.conversationId) }
            }
        case .agent(let a):
            let before = agent(a.id)
            upsert(&agents, a)
            if let before, before.archived != a.archived { loadOpenReplies() }
            // How many agents chose each account is in the list too.
            if chosenAi(before) != chosenAi(a) { Task { await readAi() } }
        case .conversation(let c):
            let before = conversation(c.id)
            upsert(&conversations, c)
            // This comes with every message and every read: only a change in who answers is worth another read.
            if before?.answersLike(c) != true, onScreen.contains(c.id) { Task { await loadReplies(c.id) } }
        case .conversationRemoved(let id):
            conversations.removeAll { $0.id == id }
            replyBook.forget(id)
            repliesChanged(id)
        case .messagesRemoved(let ids):
            index.remove(ids)
            bump()
        case .approval(let a): upsert(&approvals, a)
        case .routine(let r): upsert(&routines, r)
        case .routineRemoved(let id): routines.removeAll { $0.id == id }
        case .memory(let m): upsert(&memories, m)
        case .memoryRemoved(let id): memories.removeAll { $0.id == id }
        case .connector(let c): upsert(&connectors, c)
        case .connectorRemoved(let id): connectors.removeAll { $0.id == id }
        case .artifact(let a): upsert(&artifacts, a)
        case .computer(let c): computers[c.agentId] = c
        case .browser(let b): browsers[b.agentId] = b
        case .settings(let s): settings = s
        case .wiki: wikiRevision += 1
        case .invites: invitesRevision += 1
        case .people(let list, let gone):
            people = list
            peopleRevision += 1
            if !gone.isEmpty { former = gone }
            if let me, !me.name.isEmpty { needsName = false }
            // A role that changed says so only here.
            if !managesConnections { forgetConnections() } else if connections == nil { Task { await readConnections() } }
            followAi(again: false)
        case .inbox(let i?):
            inboxReads.told()
            inbox = i
        case .inbox(nil): Task { await readInbox() }
        case .ai:
            aiRevision += 1
            Task { await readAi() }
        case .connections: Task { await readConnections() }
        case .agentReplies(let id, let list):
            // A question asked, answered or closed says so only here: the server sends no inbox with it.
            if replyBook.heard(id, list) { Task { await readInbox() } }
            repliesChanged(id)
        // Only the row that shows the words redraws.
        case .agentDraft(let id, let replyId, let draft): if replyBook.wrote(id, replyId, draft) { showWords(id) }
        case .agentAccess(let access):
            agentAccess = access
            replyBook.access.available = access.answers
            replyNews += 1
            loadOpenReplies()
        case .agentsPaused(let paused):
            replyBook.access.paused = paused
            replyNews += 1
        case .skillsChanged: break // the SkillBook heard it
        case .other: break
        }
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
    var isOwner: Bool { you == nil || me?.role == "owner" }

    /// This Tucano answers every one of these methods: an entry that leads to another isn't shown.
    func serves(_ need: String...) -> Bool { served.all(need) }
    /// May create agents and change them: the server says who, whatever their role.
    var managesAgents: Bool { agentAccess.manage && serves("createAgent", "updateAgent") }
    /// An AI service can write what a new agent does, from a few words.
    var draftsAgents: Bool { managesAgents && agentAccess.answers && serves("draftAgent") }
    /// What may be done to this agent: its form, bringing it back, or nothing.
    func offers(_ a: Agent) -> AgentAccess.Change? { managesAgents ? agentAccess.offers(a) : nil }
    func editsChannel(_ c: Conversation) -> Bool { c.edited(by: you, among: people) }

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
    var waitingCount: Int { pendingApprovals.count + asked.count + waitingDocuments.count }

    /// Who is at work on what this person asked. Without the line, nobody knows.
    var working: [AtWork] {
        _ = replyNews
        return phase == .live ? replyBook.working : []
    }

    /// The agents at work in a conversation, each one once.
    func workingIn(_ conversationId: String) -> [String] {
        working.reduce(into: []) { ids, w in if w.conversationId == conversationId, !ids.contains(w.agentId) { ids.append(w.agentId) } }
    }

    var upcomingRoutines: [Routine] { routines.filter { $0.enabled && $0.nextAt != nil }.sorted { ($0.nextAt ?? 0) < ($1.nextAt ?? 0) } }

    func isWorking(_ agentId: String) -> Bool { working.contains { $0.agentId == agentId } }

    // MARK: actions

    /// True once the server has it. A line that broke mid-way may have delivered it anyway: then
    /// it shows up in the conversation in a few seconds, and that counts as sent (no double).
    @discardableResult
    func send(_ text: String, to conversationId: String, thread: String? = nil, images: [[String: JSON]] = [], files: [[String: JSON]] = []) async -> Bool {
        var p: [String: JSON] = ["conversationId": .string(conversationId), "text": .string(text)]
        if let thread { p["threadId"] = .string(thread) }
        if !images.isEmpty { p["images"] = .array(images.map { .object($0) }) }
        // Files that aren't photos go with the message: the server keeps them with it and reads them for the agents.
        if !files.isEmpty { p["files"] = .array(files.map { .object($0) }) }
        let outgoing = Outgoing(conversation: conversationId, thread: thread, text: text, existing: stored.values)
        do {
            try await link.call("sendMessage", p)
            return true
        } catch Link.Failure.refused(let why, _) {
            problem = String(localized: "Não consegui enviar a mensagem.") + " " + why
            return false
        } catch {
            for _ in 0..<20 {
                if stored.values.contains(where: { outgoing.matches($0) && isMine($0.author) }) { return true }
                try? await Task.sleep(nanoseconds: 500_000_000)
            }
            problem = String(localized: "Envio sem confirmação. Confira a conversa antes de repetir.")
            return false
        }
    }

    /// Earlier messages of a conversation, from the server, before what's here. False when there are none.
    @discardableResult
    func loadOlder(_ conversationId: String, through: String? = nil) async -> Bool {
        guard !wholeHistory.contains(conversationId) else { return false }
        let here = stored.values.filter { $0.conversationId == conversationId }
        let before = cursors[conversationId] ?? here.map(\.at).min() ?? Date().timeIntervalSince1970 * 1000
        do {
            var params: [String: JSON] = ["conversationId": .string(conversationId), "before": .number(before)]
            if let through { params["through"] = .string(through) }
            guard case .object(let o)? = try await link.call("olderMessages", params),
                  let page = try o["messages"]?.decode([Message].self) else { throw URLError(.cannotParseResponse) }
            for m in page where stored[m.id] == nil { index.put(m) }
            let next: Double
            if case .number(let since)? = o["since"] { next = since }
            else { next = page.map(\.at).min() ?? 0 }
            if next == 0 { wholeHistory.insert(conversationId) }
            else if next < before { cursors[conversationId] = next }
            else { throw URLError(.cannotParseResponse) }
            revision += 1
            return !page.isEmpty
        } catch {
            problem = String(localized: "Não consegui trazer as mensagens anteriores.")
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
        replyNews += 1
    }

    private func loadReplies(_ conversationId: String) async {
        guard phase == .live, replyBook.access.available, serves("agentReplies") else { return }
        let since = replyBook.reading()
        // Without it, the news of each reply still comes down the stream.
        guard let list = try? await link.call("agentReplies", ["conversationId": .string(conversationId)], as: [AgentReply].self), !stopped else { return }
        replyBook.read(conversationId, since: since, list)
        repliesChanged(conversationId)
    }

    private func loadOpenReplies() {
        for id in Set(onScreen) { Task { await loadReplies(id) } }
    }

    /// The inbox again, when the server only says it changed.
    private func readInbox() async {
        guard phase == .live, inbox != nil, serves("inbox"), inboxReads.ask() else { return }
        // Without an answer, what's here stays: the next news, or the next snapshot, brings it.
        let read = try? await link.call("inbox", as: Inbox.self)
        let (keep, again) = inboxReads.ended()
        guard !stopped, phase == .live else { return }
        if let read, keep { inbox = read }
        if again { await readInbox() }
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

    /// Throws the server's refusal (or no connection), for the sheet to show and keep what was typed.
    func decide(_ a: Approval, approve: Bool, reason: String? = nil, always: Bool = false) async throws {
        var p: [String: JSON] = ["id": .string(a.id), "decision": .string(approve ? "approved" : "refused")]
        if always { p["always"] = .bool(true) }
        if let reason, !reason.isEmpty { p["reason"] = .string(reason) }
        try await request("decideApproval", p)
    }

    func setEnabled(_ r: Routine, _ on: Bool) async {
        var routine: [String: JSON] = [
            "id": .string(r.id), "name": .string(r.name), "agentId": .string(r.agentId),
            "conversationId": .string(r.conversationId), "prompt": .string(r.prompt), "enabled": .bool(on),
        ]
        if let s = r.schedule { routine["schedule"] = s }
        if let t = r.trigger { routine["trigger"] = t }
        await act("saveRoutine", ["routine": .object(routine)], failed: on ? String(localized: "Não consegui ligar a rotina.") : String(localized: "Não consegui desligar a rotina."))
    }

    func run(_ r: Routine) async { await act("runRoutine", ["id": .string(r.id)], failed: String(localized: "Não consegui rodar a rotina.")) }

    // people
    func answer(_ q: Question, _ text: String) async throws { try await request("answerQuestion", ["id": .string(q.id), "text": .string(text)]) }
    /// Closes the question without an answer: the agent isn't woken.
    func dismiss(_ q: Question) async throws { try await request("cancelQuestion", q.dismissal) }
    /// One of a question's decisions answered on its card (nil clears it): kept on the question until it's sent.
    func answerDecision(_ messageId: String, _ index: Int, _ answer: Answer?) async throws {
        try await request("answerDecision", ["messageId": .string(messageId), "index": .number(Double(index)), "answer": answer?.json ?? .null])
    }
    /// Sends the decisions answered on the card, as this person's message.
    func submitDecisions(_ messageId: String) async throws { try await request("submitDecisions", ["messageId": .string(messageId)]) }
    /// The open question of the inbox a reply asked, when it's this person's to answer (or waits for their yes).
    func asked(by messageId: String) -> Question? { asked.first { $0.id == messageId } }
    func setMyName(_ name: String, about: String) async throws {
        try await request("setMyName", ["name": .string(name), "about": .string(about)])
        needsName = false
    }
    /// Leaving this Tucano for good: access ends, and what was mine alone (DMs, memories, my routines) goes now.
    func leave() async throws { try await request("leave") }
    func watch(_ r: Routine, _ on: Bool) async { await act("watchRoutine", ["id": .string(r.id), "on": .bool(on)], failed: String(localized: "Não consegui mudar o aviso.")) }
    /// May change this routine: admins any; a member their own.
    func canEdit(_ r: Routine) -> Bool { isAdmin || (!r.isTeams && (r.owner == nil || r.owner == you)) }
    func forget(_ m: Memory) async { await act("forgetMemory", ["id": .string(m.id)], failed: String(localized: "Não consegui esquecer.")) }

    func dm(with agent: Agent) async -> String? {
        if let c = conversations.first(where: { !$0.isChannel && $0.name == agent.id }) { return c.id }
        if let id = try? await link.call("openDm", ["agentId": .string(agent.id)])?.plain { return id }
        problem = String(localized: "Não consegui abrir a conversa com \(agent.name).")
        return nil
    }

    func wiki() async throws -> WikiIndex { try await link.call("wiki", as: WikiIndex.self) }
    func wikiPage(_ title: String) async throws -> WikiPage { try await link.call("wikiPage", ["title": .string(title)], as: WikiPage.self) }
    func wikiSearch(_ q: String) async throws -> [WikiHit] { try await link.call("wikiSearch", ["q": .string(q)], as: [WikiHit].self) }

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

    /// A page an agent serves on the server (http://127.0.0.1:<port>/…), at the address the phone reaches it by.
    func reachable(_ url: URL) -> URL? {
        guard url.scheme == "http", url.host == "127.0.0.1" || url.host == "localhost", let port = url.port else { return nil }
        var path = url.path.isEmpty ? "/" : url.path
        if let q = url.query { path += "?" + q }
        return URL(string: "preview/\(port)\(path)", relativeTo: server.origin.appendingPathComponent(""))?.absoluteURL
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

    // the wiki's pending changes
    func wikiChanges(state: String = "pending") async throws -> [WikiChange] { try await request("wikiChanges", ["state": .string(state)], as: [WikiChange].self) }
    func applyWikiChange(_ id: String) async throws -> WikiChange { try await request("wikiApplyChange", ["id": .string(id)], as: WikiChange.self) }
    func refuseWikiChange(_ id: String) async throws { try await request("wikiRefuseChange", ["id": .string(id)]) }
    func saveWikiPage(title: String, body: String, kind: String?, expectedHash: String?) async throws -> WikiPage {
        var p: [String: JSON] = ["title": .string(title), "body": .string(body)]
        if let kind, !kind.isEmpty { p["kind"] = .string(kind) }
        if let expectedHash, !expectedHash.isEmpty { p["expectedHash"] = .string(expectedHash) }
        return try await request("wikiSave", p, as: WikiPage.self)
    }

    // agents
    /// Makes the agent and puts it in its channels: its id, or nil when this person doesn't see it.
    /// Made, it stays, even when a channel doesn't take it.
    func createAgent(_ f: AgentFields, handleTyped: Bool) async throws -> String? {
        let id = try await makeAgent(f, handleTyped: handleTyped)
        let name = f.name.trimmingCharacters(in: .whitespacesAndNewlines)
        if agent(id) == nil { await reload() }
        guard agent(id) != nil else {
            // The server would leave it out of the channels too, and say nothing.
            problem = String(localized: "\(name) foi criado, mas você ainda não vê esse agente. Peça acesso ao dono ou a um administrador.")
            return nil
        }
        var left: [String] = []
        for c in f.channelChanges(id, since: AgentFields(), in: conversations) {
            do { try await setMembers(c.id, c.agentIds) } catch { left.append("#\(conversation(c.id)?.name ?? "")") }
        }
        if !left.isEmpty { problem = String(localized: "\(name) foi criado, mas não entrou em \(left.joined(separator: ", ")).") }
        return id
    }
    /// The agent with this name that a creation made though its answer never came.
    func madeBefore(_ name: String) -> Agent? { lostCreation?.made(named: name, among: agents) }
    /// Makes the agent; asked again after an answer that never came, goes on with the one it made.
    private func makeAgent(_ f: AgentFields, handleTyped: Bool) async throws -> String {
        if let lost = lostCreation {
            if madeBefore(f.name) == nil { await reload() }
            if let made = madeBefore(f.name) {
                var was = lost.asked
                was.name = made.name; was.handle = handleTyped ? made.handle : f.handle
                if let p = f.changes(made.id, since: was) { try await request("updateAgent", p) }
                lostCreation = nil
                return made.id
            }
        }
        let before = Set(agents.map(\.id))
        do {
            return try await request("createAgent", f.creation(handleTyped: handleTyped), as: Agent.self).id
        } catch let r as Refusal where r.offline {
            lostCreation = LostCreation(asked: f, before: before)
            throw r
        }
    }
    /// Sends what changed of an agent since its form opened (`was`), then the channels it goes into or leaves.
    func updateAgent(_ id: String, from was: AgentFields, to now: AgentFields) async throws {
        if let p = now.changes(id, since: was) { try await request("updateAgent", p) }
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
    func createChannel(_ name: String) async throws -> String? { try await request("createChannel", ["name": .string(name)])?.plain }
    func renameChannel(_ id: String, _ name: String) async throws { try await request("renameChannel", ["id": .string(id), "name": .string(name)]) }
    func setTopic(_ id: String, _ topic: String) async throws { try await request("setTopic", ["id": .string(id), "topic": .string(topic)]) }
    func setMembers(_ id: String, _ agents: [String]) async throws { try await request("setChannelMembers", ["id": .string(id), "agentIds": .array(agents.map(JSON.string))]) }
    func deleteConversation(_ id: String) async throws { try await request("deleteConversation", ["id": .string(id)]) }

    // routines
    func saveRoutine(_ routine: [String: JSON]) async throws { try await request("saveRoutine", ["routine": .object(routine)]) }
    func removeRoutine(_ id: String) async throws { try await request("removeRoutine", ["id": .string(id)]) }
    func checkTrigger(_ trigger: JSON) async throws -> String { try await request("checkTrigger", ["trigger": trigger])?.plain ?? "" }

    // the connected services
    /// Sees and changes them: an admin, once the app knows who this is.
    var managesConnections: Bool { you != nil && isAdmin && serves("connections") }

    /// Nothing read before this counts any more: an answer to it is let go.
    private func forgetConnections() {
        connectionWork.forget()
        connections = nil
        connectionsUnread = false
        refusedSignIn = nil
    }

    /// The services as they are now. The news of them says nothing else.
    func readConnections() async {
        guard phase == .live, managesConnections, connectionWork.read() else { return }
        let session = connectionWork.session
        var read: Connections?, refused = false
        do { read = try await link.call("connections", as: Connections.self) }
        // A no is about who asks: nothing stays. Without an answer, what's here does, and the screen says that it may be old.
        catch Link.Failure.refused { refused = true } catch {}
        // Said to have ended also when the store stopped meanwhile: it may start again.
        guard let again = connectionWork.ended(in: session), !stopped else { return }
        connectionsUnread = read == nil
        if read != nil || refused { connections = read }
        if again { await readConnections() }
    }

    /// Being changed now: the service itself, or what one agent may do with it.
    func changingConnection(_ id: String, agent: String? = nil) -> Bool { connectionWork.isChanging(agent.map { "\(id) \($0)" } ?? id) }

    /// Once at a time for each thing changed. Nil: it is on its way already, or whoever asked has since lost the right or left.
    private func changeConnection<T>(_ key: String, _ change: () async throws -> T) async throws -> T? {
        guard connectionWork.change(key) else { return nil }
        let session = connectionWork.session
        do {
            let done = try await change()
            return connectionWork.changed(key, in: session) ? done : nil
        } catch {
            guard connectionWork.changed(key, in: session) else { return nil }
            throw error
        }
    }

    /// The same, with a banner when it fails: whether it went through.
    private func tryChange(_ key: String, failed: String, _ change: () async throws -> Void) async -> Bool {
        do {
            return try await changeConnection(key, change) != nil
        } catch {
            if phase != .signedOut { problem = (error as? Refusal).map { "\(failed) \($0.why)" } ?? failed }
            return false
        }
    }

    /// Connects a service, or signs in again to one; what was typed goes up and is kept nowhere. Nil: one is on its way already.
    func connect(_ target: ServiceTarget, _ typed: [String: String]) async throws -> ConnectOutcome? {
        let late = String(localized: "O serviço está demorando demais. Confira a lista antes de tentar de novo.")
        let p = target.params(typed)
        if case .again(let c, _) = target {
            return try await changeConnection(c.id) { try await request("reconnectService", p, as: ConnectOutcome.self, late: late) }
        }
        return try await changeConnection("") { try await request("connectService", p, as: ConnectOutcome.self, late: late) }
    }
    func connectionTools(_ id: String) async throws -> [ConnectionTool] { try await request("connectionTools", ["id": .string(id)], as: [ConnectionTool].self) }
    func checkConnection(_ c: Connection) async {
        if await tryChange(c.id, failed: String(localized: "Não consegui conferir."), { try await request("checkConnection", ["id": .string(c.id)]) }) {
            notice = String(localized: "\(c.name) respondeu e as ferramentas estão atualizadas.")
        }
    }
    func renameConnection(_ c: Connection, _ name: String) async {
        _ = await tryChange(c.id, failed: String(localized: "Não consegui mudar o nome.")) {
            try await request("renameConnection", ["id": .string(c.id), "name": .string(name.trimmingCharacters(in: .whitespacesAndNewlines))])
        }
    }
    func removeConnection(_ c: Connection) async -> Bool {
        await tryChange(c.id, failed: String(localized: "Não consegui remover.")) { try await request("removeConnection", ["id": .string(c.id)]) }
    }
    func setConnectionAccess(_ c: Connection, agent: String, _ level: ConnectionLevel) async {
        _ = await tryChange("\(c.id) \(agent)", failed: String(localized: "Não consegui mudar o acesso.")) {
            try await request("setConnectionAccess", ["id": .string(c.id), "agentId": .string(agent), "level": .string(level.rawValue)])
        }
    }
    func finishes(_ back: SignInReturn) -> Bool { back.isOf(server.origin) }
    /// Ends a sign-in whose page sent the person back to the app (SignInReturn).
    func finishSignIn(_ back: SignInReturn) async {
        let session = managesConnections ? connectionWork.session : nil
        let end = await link.finishSignIn(back, language: Bundle.main.preferredLocalizations.first?.hasPrefix("en") == true ? "en" : "pt-BR")
        guard !stopped, phase != .signedOut, session == nil || session == connectionWork.session else { return }
        switch end {
        case .connected(let name): notice = String(localized: "\(name) foi conectado.")
        case .refused(let why):
            problem = why
            refusedSignIn = RefusedSignIn(state: back.state, why: why)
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
    var library: SkillLibrary { SkillLibrary(skillBook.skills, admin: isAdmin) }
    func readSkills() async { await skillBook.read() }
    /// Throws the server's words, for the form.
    func saveSkill(_ form: SkillForm) async throws { try await skillBook.save(form) }
    func skillVersions(_ id: String) async throws -> [SkillVersion] { try await skillBook.versions(id, admin: isAdmin) }
    func archiveSkill(_ s: Skill, _ archived: Bool) async -> Bool { said(await skillBook.archive(s, archived), failed: String(localized: "Não consegui arquivar.")) }
    func removeSkill(_ s: Skill) async -> Bool { said(await skillBook.remove(s), failed: String(localized: "Não consegui apagar.")) }
    func restoreSkill(_ s: Skill, _ v: SkillVersion) async -> Bool { said(await skillBook.restore(s, v), failed: String(localized: "Não consegui voltar.")) }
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
    func updateSettings(_ patch: [String: JSON]) async { await act("updateSettings", ["patch": .object(patch)], failed: String(localized: "Não consegui salvar a configuração.")) }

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
        if let conversationId, muted.contains(conversationId) { return }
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
