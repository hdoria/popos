import Foundation

/// The messages this person may read, and how far back each conversation goes here. What was asked for before a
/// conversation went, or before a message changed, may come after it: it never undoes either (the page's loadOlder).
public struct History: Sendable {
    /// A page of older messages on its way. `asked` is when it was asked for: what happened since is newer than it.
    public struct Page: Sendable {
        public let conversationId: String
        public let before: Double
        let asked: Int
    }
    private struct Change { let at: Int; let message: Message? } // nil: deleted for good
    private struct Summary { let at: Int; let text: String; let written: Double }

    public private(set) var index = MessageIndex()
    /// Conversations whose whole history is here (the snapshot brings only the latest).
    public private(set) var whole: Set<String> = []
    private var cursors: [String: Double] = [:] // from when each conversation is here without holes
    // One clock for all of it, and it never starts over: a read from another session would pass for a later one.
    private var clock = 0
    private var opened = 0
    private var left: [String: Int] = [:] // when this person last lost each conversation, also one that came back
    private var out: Set<String> = []
    private var direct: Set<String> = []
    private var changes: [String: Change] = [:] // since the snapshot, here or not
    private var summaries: [String: Summary] = [:] // each thread's latest since the snapshot, its first message here or not
    private var floor = 0.0

    public init() {}

    public var messages: [String: Message] { index.messages }

    private mutating func tick() -> Int { clock += 1; return clock }

    /// This person lost it, and it hasn't come back.
    public func gone(_ conversationId: String?) -> Bool { conversationId.map(out.contains) ?? false }

    /// Nothing here, and nothing on its way counts.
    public mutating func clear() {
        index = MessageIndex()
        cursors = [:]
        whole = []
        forgetNews(before: .max)
        floor = 0
        opened = tick()
    }

    /// The copy kept on the phone, until the snapshot comes.
    public mutating func restore(_ messages: [Message]) {
        index = MessageIndex(Dictionary(messages.map { ($0.id, $0) }, uniquingKeysWith: { $1 }))
    }

    /// Taken when a snapshot is asked for; `open` gives it back with the answer.
    public mutating func asking() -> Int { tick() }

    /// The snapshot takes the place of what is here. `keep`: what is here came from the server too, and the pages before
    /// the snapshot's stay. A conversation lost while it was on its way stays out.
    public mutating func open(_ snap: Snapshot, asked: Int, keep: Bool) {
        forgetNews(before: asked)
        opened = tick()
        floor = snap.summaryFloor
        for c in snap.conversations { name(c) }
        var fresh: [String: Message] = [:]
        for old in snap.messages {
            if let m = asNow(old, asked), !gone(m.conversationId) { fresh[m.id] = visible(m) }
        }
        // A revived thread can predate the continuous window by years.
        var bounds = snap.since ?? [:]
        if snap.since == nil {
            for m in snap.messages { bounds[m.conversationId] = min(bounds[m.conversationId] ?? .infinity, m.at) }
        }
        for id in out { bounds[id] = nil }
        if keep {
            for m in messages.values where m.at < (bounds[m.conversationId] ?? -.infinity) && fresh[m.id] == nil { fresh[m.id] = visible(m) }
        }
        // Only join windows that share an item inside both continuous ranges.
        // A reply from before either boundary cannot prove continuity.
        var complete: Set<String> = snap.since == nil ? [] : Set(snap.conversations.map(\.id)).subtracting(bounds.keys).subtracting(out)
        if keep, snap.since != nil {
            for m in snap.messages {
                let chat = m.conversationId
                guard let start = bounds[chat], m.at >= start, messages[m.id] != nil else { continue }
                if whole.contains(chat) { complete.insert(chat) }
                else if let prior = cursors[chat], m.at >= prior { bounds[chat] = min(start, prior) }
            }
        }
        cursors = bounds
        whole = complete
        index = MessageIndex(fresh)
    }

    private mutating func forgetNews(before: Int) {
        for (id, at) in left where at < before {
            left[id] = nil
            out.remove(id)
        }
        changes = changes.filter { $0.value.at >= before }
        summaries = summaries.filter { $0.value.at >= before }
        direct = []
    }

    private mutating func name(_ c: Conversation) {
        if c.isChannel { direct.remove(c.id) } else { direct.insert(c.id) }
    }

    /// News of a conversation: one that was lost is this person's again, from here on.
    public mutating func told(_ c: Conversation) {
        out.remove(c.id)
        name(c)
    }

    /// This person lost it. Returns the messages that went with it.
    @discardableResult
    public mutating func leave(_ conversationId: String) -> Set<String> {
        left[conversationId] = tick()
        out.insert(conversationId)
        cursors[conversationId] = nil
        whole.remove(conversationId)
        changes = changes.filter { $0.value.message?.conversationId != conversationId }
        let lost = messages.values.filter { $0.conversationId == conversationId }.map(\.id)
        index.remove(lost)
        return Set(lost)
    }

    /// A message came.
    public mutating func heard(_ m: Message) {
        if !gone(m.conversationId) { index.put(visible(m)) }
    }

    /// A message changed. One from further back comes changed with its page. True when it is here.
    @discardableResult
    public mutating func changed(_ m: Message) -> Bool {
        guard !gone(m.conversationId) else { return false }
        changes[m.id] = Change(at: tick(), message: m)
        summaries[m.id] = nil // it comes with the one it has now, or without one that was undone
        guard messages[m.id] != nil else { return false }
        index.put(visible(m))
        return true
    }

    /// Deleted for good.
    public mutating func removed(_ ids: [String]) {
        let at = tick()
        for id in ids { changes[id] = Change(at: at, message: nil) }
        index.remove(ids)
    }

    /// A thread's summary, newer than the one here. True when it changed something.
    @discardableResult
    public mutating func summed(_ rootId: String, _ text: String, at: Double) -> Bool {
        summaries[rootId] = Summary(at: tick(), text: text, written: at)
        guard var root = messages[rootId], at > root.threadSummaryAt, !hidesSummary(root) else { return false }
        root.threadSummary = text
        root.threadSummaryAt = at
        index.put(root)
        return true
    }

    /// To ask for the page before what is here. nil: the whole conversation is here.
    public mutating func older(_ conversationId: String, now: Double) -> Page? {
        guard !whole.contains(conversationId) else { return nil }
        let here = messages.values.lazy.filter { $0.conversationId == conversationId }.map(\.at).min()
        return Page(conversationId: conversationId, before: cursors[conversationId] ?? here ?? now, asked: tick())
    }

    /// The page still counts: this person didn't lose the conversation since, even for a moment, and no snapshot came.
    public func counts(_ page: Page) -> Bool {
        page.asked > max(opened, left[page.conversationId] ?? 0)
    }

    public struct WrongPage: Error {}

    /// The page came. `since`: from when the server has more, 0 for none. Throws when it doesn't go further back.
    public mutating func join(_ page: Page, _ old: [Message], since: Double?) throws {
        let next = since ?? old.map(\.at).min() ?? 0
        if next != 0 && next >= page.before { throw WrongPage() }
        if next == 0 { whole.insert(page.conversationId) } else { cursors[page.conversationId] = next }
        for m in old where messages[m.id] == nil {
            if let now = asNow(m, page.asked) { index.put(visible(now)) }
        }
    }

    /// One that was read, with what changed since it was asked for. nil: deleted for good.
    private func asNow(_ read: Message, _ asked: Int) -> Message? {
        var now: Message? = read
        if let change = changes[read.id], change.at > asked { now = change.message }
        guard var m = now, let summary = summaries[read.id], summary.at > asked, summary.written > m.threadSummaryAt else { return now }
        m.threadSummary = summary.text
        m.threadSummaryAt = summary.written
        return m
    }

    /// People came in: what a channel's threads covered before then is not said (the page's visibleSummary).
    public mutating func invited(_ floor: Double) {
        self.floor = floor
        for m in messages.values where m.threadSummary != nil { index.put(visible(m)) }
    }

    /// From before people came in: its thread's summary is for no one to read.
    public func hidesSummary(_ m: Message) -> Bool { m.at < floor && !direct.contains(m.conversationId) }

    private func visible(_ m: Message) -> Message {
        guard m.threadSummary != nil, hidesSummary(m) else { return m }
        var plain = m
        plain.threadSummary = nil
        plain.threadSummaryAt = 0
        return plain
    }
}
