import Foundation

/// Whether agents answer on this server, and whether someone paused them.
public struct ReplyAccess: Equatable, Sendable {
    public var available: Bool
    public var paused: Bool
    public init(available: Bool, paused: Bool) { self.available = available; self.paused = paused }
}

/// What the server says of its agents (src/shared/agents.ts AgentAccess).
struct AgentAccess: Decodable {
    let service: String
    var available: Bool { service == "available" }
}

/// A reply this person asked an agent for (src/shared/agents.ts AgentReplyView). Stopping it or asking
/// again goes by its id, not the message's.
public struct AgentReply: Decodable, Identifiable, Hashable, Sendable {
    public enum Attempt: Sendable { case retry, goOn }

    public let id: String
    public var agentId: String
    public var conversationId: String
    public var requestId: String // the message that asked for it: each agent it called has a reply of its own
    public var threadId: String?
    public var status: String // pending | running | done | failed | refused | cancelled
    public var picked: String? // lead | auto | choosing: who answers a message that named no agent; "choosing" is the choice itself
    public var reason: String?
    public var considering: Bool // an agent still deciding whether it answers
    public var leadOut: Bool // why the channel's lead stayed out, not a reply of its own
    var truncated: Bool
    var unavailable: Bool
    var now: [JSON?] // what it is reading or writing, and all the rest of it, as they came: only to tell news apart
    var rest: [String: JSON]

    enum K: String, CodingKey { case id, agentId, conversationId, requestId, threadId, status, picked, reason, considering = "reading", leadOut, truncated, unavailable = "attemptUnavailable" }
    public init(from d: Decoder) throws {
        let c = try d.container(keyedBy: K.self)
        id = try c.decode(String.self, forKey: .id)
        agentId = c.value(.agentId, "")
        conversationId = c.value(.conversationId, "")
        requestId = c.value(.requestId, "")
        threadId = c.maybe(.threadId)
        status = c.value(.status, "")
        picked = c.maybe(.picked)
        reason = c.maybe(.reason)
        considering = c.value(.considering, false)
        leadOut = c.value(.leadOut, false)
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
    public init() {}

    /// A new snapshot: what was here is from before it.
    public mutating func open(_ access: ReplyAccess) {
        self.access = access
        lists = [:]
        told = [:]
        news = [:]
        clock += 1
        opened = clock
    }

    /// News of a conversation. False when all it says is what a reply went to read or wrote so far, as on the page (onlyStepsMoved).
    @discardableResult
    public mutating func heard(_ conversationId: String, _ list: [AgentReply]) -> Bool {
        let last = news[conversationId]
        clock += 1
        told[conversationId] = clock
        lists[conversationId] = list
        news[conversationId] = list
        return last?.map(\.rest) != list.map(\.rest) || last?.map(\.now) == list.map(\.now)
    }

    public mutating func forget(_ conversationId: String) {
        clock += 1
        told[conversationId] = clock
        lists[conversationId] = nil
        news[conversationId] = nil
    }

    /// Taken when a read goes out; `read` gives it back with the answer.
    public mutating func reading() -> Int {
        clock += 1
        return clock
    }

    /// A read's answer, dropped when news of the conversation, or a later read's answer, came first.
    public mutating func read(_ conversationId: String, since: Int, _ list: [AgentReply]) {
        guard since >= max(opened, told[conversationId] ?? 0) else { return }
        told[conversationId] = since
        lists[conversationId] = list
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

    private func shown(_ conversationId: String) -> [AgentReply] {
        access.available && !access.paused ? lists[conversationId] ?? [] : []
    }
}
