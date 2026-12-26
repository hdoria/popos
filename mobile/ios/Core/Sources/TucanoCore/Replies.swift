import Foundation

/// Whether agents answer on this server, and whether someone paused them.
public struct ReplyAccess: Equatable, Sendable {
    public var available: Bool
    public var paused: Bool
    public init(available: Bool, paused: Bool) { self.available = available; self.paused = paused }
}

/// An agent at work on something this person asked, wherever it is, as a header or a list says it.
public struct AtWork: Hashable, Sendable {
    public var agentId: String
    public var conversationId: String
    public var threadId: String?
    public var searching: Bool // looking on the web right now
}

/// Who is at work when the line opens (src/shared/rpc.ts Snapshot.postgres): the replies to the messages it brought,
/// then the direct conversations with one still on its way to an older message. Until each conversation's own news.
func atWorkAtOpening(_ postgres: JSON?, _ conversations: [Conversation]) -> [AtWork] {
    guard case .object(let o)? = postgres else { return [] }
    func items(_ name: String) -> [JSON] { if case .array(let list)? = o[name] { list } else { [] } }
    let known = items("boardReplies").compactMap { json -> AtWork? in
        guard case .object(let r) = json, case .string(let agent)? = r["agentId"], case .string(let conversation)? = r["conversationId"] else { return nil }
        // Nobody named the one that was picked: it may end without a word.
        if case .string? = r["picked"] { return nil }
        guard r["status"] == .string("pending") || r["status"] == .string("running") else { return nil }
        let thread: String? = if case .string(let t)? = r["threadId"] { t } else { nil }
        return AtWork(agentId: agent, conversationId: conversation, threadId: thread, searching: false)
    }
    let others = items("pendingDms").compactMap { id -> AtWork? in
        guard case .string(let id) = id, let dm = conversations.first(where: { $0.id == id && !$0.isChannel }), !known.contains(where: { $0.conversationId == id }) else { return nil }
        return AtWork(agentId: dm.name, conversationId: id, threadId: nil, searching: false)
    }
    return known + others
}

/// A reply this person asked an agent for (src/shared/agents.ts AgentReplyView). Stopping it or asking
/// again goes by its id, not the message's.
public struct AgentReply: Decodable, Identifiable, Hashable, Sendable {
    public enum Attempt: Sendable { case retry, goOn }
    /// Why the server cancelled it: the routine it ran for changed, someone's access did, or a reason this app doesn't know.
    public enum Refusal: Sendable { case routine, access, unknown }

    public let id: String
    public var agentId: String
    public var conversationId: String
    public var requestId: String // the message that asked for it: each agent it called has a reply of its own
    public var threadId: String?
    public var answerId: String? // the agent's message, once written
    public var status: String // pending | running | done | failed | refused | cancelled
    public var picked: String? // lead | auto | choosing: who answers a message that named no agent; "choosing" is the choice itself
    public var reason: String?
    public var considering: Bool // an agent still deciding whether it answers
    public var leadOut: Bool // why the channel's lead stayed out, not a reply of its own
    public var draft: String? // its words so far, only while it is written
    public var searching: Bool // looking on the web right now
    public internal(set) var proposal: ToolProposal? // what its answer proposed, for this person to decide
    var truncated: Bool
    var unavailable: Bool
    var now: [JSON?] // what it is reading or writing, and all the rest of it, as they came: only to tell news apart
    var rest: [String: JSON]

    enum K: String, CodingKey { case id, agentId, conversationId, requestId, threadId, answerId, status, picked, reason, considering = "reading", leadOut, draft, step, proposal, truncated, unavailable = "attemptUnavailable" }
    public init(from d: Decoder) throws {
        let c = try d.container(keyedBy: K.self)
        id = try c.decode(String.self, forKey: .id)
        agentId = c.value(.agentId, "")
        conversationId = c.value(.conversationId, "")
        requestId = c.value(.requestId, "")
        threadId = c.maybe(.threadId)
        answerId = c.maybe(.answerId)
        status = c.value(.status, "")
        picked = c.maybe(.picked)
        reason = c.maybe(.reason)
        considering = c.value(.considering, false)
        leadOut = c.value(.leadOut, false)
        draft = c.maybe(.draft)
        if case .object(let step)? = c.maybe(.step) as JSON? { searching = step["kind"] == .string("web") } else { searching = false }
        proposal = c.maybe(.proposal)
        truncated = c.value(.truncated, false)
        unavailable = c.value(.unavailable, false)
        rest = try d.singleValueContainer().decode([String: JSON].self)
        now = [rest.removeValue(forKey: "step"), rest.removeValue(forKey: "draft")]
    }

    public var choosing: Bool { picked == "choosing" }
    public var going: Bool { !leadOut && (status == "pending" || status == "running") }

    /// The failures that stay until someone sees to the AI service (src/shared/agents.ts LASTING_FAILURES).
    private static let lastingReasons: Set = [
        "not-configured", "rejected", "provider-unavailable", "signed-out", "plan-limit", "program-missing", "account-managed", "account-private", "spending-limit",
    ]
    /// Nothing the person does in the conversation helps: someone has to see to the AI service.
    public var lasting: Bool { reason.map(Self.lastingReasons.contains) ?? false }

    /// What the server takes on it now that it ended, by the page's rule (ReplyRows.tsx canAttempt).
    public var attempt: Attempt? {
        if unavailable { return nil }
        if status == "done" { return truncated ? .goOn : nil }
        if status == "cancelled" || (status == "failed" && reason != "revoked") { return .retry }
        return nil
    }

    /// Nil: the server didn't cancel it. By the page's rule (PostgresAgents.tsx said), but for a reason it doesn't know.
    public var refusal: Refusal? {
        guard status == "refused" else { return nil }
        return switch reason {
        case "interrupted": .routine
        case "revoked": .access
        default: .unknown
        }
    }

    /// What stopping or continuing it sends up.
    public var named: [String: JSON] { ["id": .string(id)] }

    /// What trying it again sends up, with a direction if any.
    public func again(_ direction: String) -> [String: JSON] {
        let note = direction.trimmingCharacters(in: .whitespacesAndNewlines)
        return note.isEmpty ? named : named.merging(["note": .string(note)]) { $1 }
    }

    /// What the server takes of a direction (src/shared/agents.ts AGENT_LIMITS.retryNote), counted in UTF-16.
    public static let noteLimit = 1000
    public static func fit(_ direction: String) -> String {
        // Whole characters only.
        var units = 0
        return String(direction.prefix { units += $0.utf16.count; return units <= noteLimit })
    }
}

/// The replies this person asked for, by conversation, newest first as the server sends them.
public struct ReplyBook: Sendable {
    public var access = ReplyAccess(available: false, paused: false)
    private var lists: [String: [AgentReply]] = [:]
    private var clock = 0
    private var opened = 0
    private var told: [String: Int] = [:] // when what's here of each conversation was said or asked for
    private var news: [String: [AgentReply]] = [:] // the last news of each conversation
    private var atOpening: [AtWork] = []
    // The last words heard of each reply, by conversation. News of them comes in order, and what a read brings may be older.
    private var heardWords: [String: [String: String]] = [:]
    private var watched: Set<String> = [] // the proposals seen waiting, until their end was read
    private var doubts: [String: String] = [:] // the decisions whose end this phone hasn't said: the proposal of each, and its conversation
    private var places: [String: String] = [:] // where each proposal seen here was made
    public init() {}

    /// A new snapshot: what was here is from before it.
    public mutating func open(_ access: ReplyAccess, _ atWork: [AtWork] = []) {
        self.access = access
        atOpening = atWork
        heardWords = [:]
        lists = [:]
        told = [:]
        news = [:]
        clock += 1
        opened = clock
    }

    /// This phone was signed out: nothing of who left stays. The same book: a new one starts its clock over, and a read
    /// from before would pass for a later one.
    public mutating func left() {
        open(ReplyAccess(available: false, paused: false))
        watched = []
        places = [:]
        doubts = [:]
    }

    /// News of a conversation. False when all it says is what a reply went to read or wrote so far, as on the page (onlyStepsMoved).
    @discardableResult
    public mutating func heard(_ conversationId: String, _ list: [AgentReply]) -> Bool {
        let last = news[conversationId]
        clock += 1
        told[conversationId] = clock
        news[conversationId] = list
        if !list.contains(where: { $0.status == "running" }) { heardWords[conversationId] = nil }
        keep(conversationId, list)
        return last?.map(\.rest) != list.map(\.rest) || last?.map(\.now) == list.map(\.now)
    }

    private mutating func keep(_ conversationId: String, _ list: [AgentReply]) {
        let heard = heardWords[conversationId] ?? [:]
        for p in list.compactMap(\.proposal) {
            places[p.id] = conversationId
            if p.waits { watched.insert(p.id) }
        }
        lists[conversationId] = list.map { r in
            // One without words may be from after this person lost them: it is taken as it came.
            guard r.draft != nil, let words = heard[r.id] else { return r }
            var r = r
            r.draft = words
            return r
        }
    }

    /// All the words of a reply so far, in place of the ones before. True when it is here to show them.
    public mutating func wrote(_ conversationId: String, _ replyId: String, _ words: String) -> Bool {
        heardWords[conversationId, default: [:]][replyId] = words
        guard let i = lists[conversationId]?.firstIndex(where: { $0.id == replyId && $0.status == "running" }) else { return false }
        lists[conversationId]?[i].draft = words
        return true
    }

    /// What a reply being written says so far: empty until its first words.
    public func words(_ conversationId: String, _ replyId: String) -> String {
        lists[conversationId]?.first { $0.id == replyId }?.draft ?? ""
    }

    /// An agent's message comes before the news that its reply ended: that reply goes at once, so the two never show
    /// together. True when one went. The message may answer someone else, so whoever calls reads the replies again.
    public mutating func answered(_ m: Message) -> Bool {
        guard let list = lists[m.conversationId], let agent = m.author.agentId else { return false }
        func goesOn(_ r: AgentReply) -> Bool {
            var words = r.draft ?? ""
            while words.last?.isWhitespace == true { words.removeLast() }
            return words.isEmpty || m.text.hasPrefix(words)
        }
        let here = Array(list.indices.filter { list[$0].agentId == agent && list[$0].threadId == m.threadId && !list[$0].choosing && goesOn(list[$0]) }.reversed())
        let running = here.filter { list[$0].status == "running" }
        // The one whose words it goes on from, before an older one still at work.
        guard let ended = running.first(where: { list[$0].draft?.isEmpty == false }) ?? running.first ?? here.first(where: { list[$0].status == "pending" }) else { return false }
        if list[ended].draft?.isEmpty == false { heardWords[m.conversationId, default: [:]][list[ended].id] = "" }
        lists[m.conversationId]?[ended].status = "done"
        clock += 1
        told[m.conversationId] = clock
        return true
    }

    /// This person reads that conversation no more. Returns the proposals that went with it, for what was written over them to go too.
    @discardableResult
    public mutating func forget(_ conversationId: String) -> [String] {
        let proposals = places.filter { $0.value == conversationId }.map(\.key)
        for id in proposals { places[id] = nil }
        watched.subtract(proposals)
        clock += 1
        told[conversationId] = clock
        lists[conversationId] = nil
        news[conversationId] = nil
        heardWords[conversationId] = nil
        atOpening.removeAll { $0.conversationId == conversationId }
        doubts = doubts.filter { $0.value != conversationId }
        return proposals
    }

    /// Taken when a read goes out; `read` gives it back with the answer.
    public mutating func reading() -> Int {
        clock += 1
        return clock
    }

    /// A read's answer, dropped (false) when news of the conversation, or a later read's answer, came first.
    @discardableResult
    public mutating func read(_ conversationId: String, since: Int, _ list: [AgentReply]) -> Bool {
        guard since >= max(opened, told[conversationId] ?? 0) else { return false }
        told[conversationId] = since
        keep(conversationId, list)
        return true
    }

    /// What can be stopped, the latest last. In a thread, only its own.
    public func going(_ conversationId: String, thread: String?) -> [AgentReply] {
        shown(conversationId).filter { $0.going && (thread == nil || $0.threadId == thread) }.reversed()
    }

    /// What can be tried again or continued: only from the latest message that asked, as on the page.
    public func attempts(_ conversationId: String, thread: String?, archived: (String) -> Bool) -> [AgentReply] {
        let own = shown(conversationId).filter { !$0.leadOut }
        let last = own.first { !$0.considering }
        return own.filter { $0.requestId == last?.requestId && $0.attempt != nil && ($0.choosing || !archived($0.agentId)) && (thread == nil || $0.threadId == thread) }
    }

    /// While agents are paused, whether to say it over the field, by the page's rule (PostgresAgents.tsx ReplyLines):
    /// always to who talks to an agent alone, and in a channel only to who has a reply that the pause stopped there.
    public func pausedOver(_ conversationId: String, thread: String?, alone: Bool) -> Bool {
        guard access.paused, !alone else { return access.paused }
        let own = (lists[conversationId] ?? []).filter { !$0.leadOut }
        return access.available && own.contains { $0.requestId == own.first?.requestId && $0.attempt != nil && (thread == nil || $0.threadId == thread) }
    }

    /// What agents propose and this person hasn't decided, the oldest first: of a conversation, of a thread, or everywhere.
    /// Agents paused or not, each can still be refused.
    public func proposed(_ conversationId: String? = nil, thread: String? = nil) -> [AgentReply] {
        let all = conversationId.map { lists[$0] ?? [] } ?? lists.sorted { $0.key < $1.key }.flatMap(\.value)
        return all.filter { $0.proposal?.waits == true && (thread == nil || $0.threadId == thread) }
            .reversed()
            .sorted { ($0.proposal?.createdAt ?? 0) < ($1.proposal?.createdAt ?? 0) }
    }

    /// Whether what an agent proposed with this message still waits for this person.
    public func waitsOver(_ messageId: String) -> Bool { proposed().contains { $0.answerId == messageId } }

    /// The latest one here that ended after this phone saw it wait, until it is closed: decided here or anywhere else, or out of time.
    public func ended(_ conversationId: String, thread: String? = nil) -> AgentReply? {
        guard let last = lists[conversationId]?.first(where: { $0.proposal != nil && (thread == nil || $0.threadId == thread) }), let p = last.proposal else { return nil }
        return !p.waits && watched.contains(p.id) ? last : nil
    }

    public mutating func close(_ proposalId: String) { watched.remove(proposalId) }

    /// Every one that ended, of the conversations read so far, the newest first.
    public var allEnded: [AgentReply] {
        lists.sorted { $0.key < $1.key }.flatMap(\.value).filter { $0.proposal?.waits == false }
            .sorted { ($0.proposal?.createdAt ?? 0) > ($1.proposal?.createdAt ?? 0) }
    }

    /// The server took a decision, on this reply's proposal when it is given: a read already on its way is from before it.
    public mutating func decided(_ conversationId: String, reply: String?) {
        clock += 1
        told[conversationId] = clock
        if let i = lists[conversationId]?.firstIndex(where: { $0.id == reply }) { lists[conversationId]?[i].proposal = nil }
    }

    /// A decision went up and how it ended couldn't be read: `cleared` says it once it is here.
    public mutating func doubt(_ conversationId: String, _ proposalId: String) { doubts[proposalId] = conversationId }

    /// Nobody has to be told how that one ended any more. False when it wasn't in doubt.
    public mutating func trust(_ proposalId: String) -> Bool { doubts.removeValue(forKey: proposalId) != nil }

    /// The conversations with a decision in doubt: no opening names one with nothing else waiting.
    public var doubtful: [String] { Set(doubts.values).sorted() }

    /// The ones in doubt whose end is here now, each told once.
    public mutating func cleared() -> [ToolProposal] {
        let ended = doubts.sorted { $0.key < $1.key }.compactMap { proposal($0.value, $0.key) }.filter { !$0.waits && $0.status != "running" }
        for p in ended { doubts[p.id] = nil }
        return ended
    }

    /// How a proposal is now, when it is here.
    public func proposal(_ conversationId: String, _ id: String) -> ToolProposal? {
        lists[conversationId]?.first { $0.proposal?.id == id }?.proposal
    }

    /// The latest one, when it ended badly and there is nothing to try: only said, by the page's rule (PostgresAgents.tsx ReplyLines).
    public func over(_ conversationId: String, thread: String?, archived: (String) -> Bool) -> AgentReply? {
        guard let last = shown(conversationId).first(where: { !$0.leadOut && !$0.considering }), thread == nil || last.threadId == thread else { return nil }
        // The server cancelled it. One nobody asked for isn't said.
        if last.status == "refused" { return last.picked == nil ? last : nil }
        guard last.status == "failed", let reason = last.reason, reason != "revoked" else { return nil }
        return attempts(conversationId, thread: thread, archived: archived).contains { $0.id == last.id } ? nil : last
    }

    /// The server would refuse another go at this one: it was repeated already, here or on another device, or can't be any more.
    public func gone(_ reply: AgentReply) -> Bool {
        guard let list = lists[reply.conversationId] else { return false }
        return !list.contains { $0.id == reply.id && $0.attempt != nil }
    }

    /// Who is at work, everywhere. Not one still choosing who answers, or whether it does.
    public var working: [AtWork] {
        guard active else { return [] }
        let heard = lists.sorted { $0.key < $1.key }.flatMap { _, list in
            list.filter { $0.going && !$0.choosing && !$0.considering }
                .map { AtWork(agentId: $0.agentId, conversationId: $0.conversationId, threadId: $0.threadId, searching: $0.searching) }
        }
        return heard + atOpening.filter { lists[$0.conversationId] == nil }
    }

    private var active: Bool { access.available && !access.paused }

    private func shown(_ conversationId: String) -> [AgentReply] {
        active ? lists[conversationId] ?? [] : []
    }
}
