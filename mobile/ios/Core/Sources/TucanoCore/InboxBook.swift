/// What waits on this person, and when to read it again: the server only says it changed. `now` is a clock that only goes
/// forward, in milliseconds, also while the phone sleeps (ContinuousClock), never its date. The Store asks, keeps the one
/// timer (`wait`, then `tick`) and shows it.
public struct InboxBook: Sendable {
    /// How long until a read that failed is tried again, twice as long each time, up to the last.
    private static let firstWait = 2_000.0, lastWait = 60_000.0
    /// No timer is set for longer: one that says too soon that it's over only looks, and is set again.
    private static let longestTimer = 3_600_000.0

    /// What follows a read: nothing now, another one, or the whole state.
    public enum AfterRead: Sendable { case over, again, whole }

    /// nil: an older server, or nobody signed in.
    public private(set) var shown: Inbox?
    private var reads = Reread()
    /// The session: what was asked for before signing out says nothing of the next one.
    private var visit = 0
    private var came = 0.0
    private var unsure = false
    private var withdrawn = false
    /// Closed from here: a read from before that would bring them back.
    private var closed: Set<String> = []
    private var delay = firstWait
    private var retryAt: Double?

    public init() {}

    /// What's here is what this person may see now. False: an access changed, and it is empty until it is read again.
    public var known: Bool { !unsure }

    /// A whole state was asked for.
    public mutating func asking() { withdrawn = false }

    /// The whole state came. What an access took while it was on its way stays out: it may be from before that.
    public mutating func opened(_ inbox: Inbox?, now: Double) {
        reads.told()
        if withdrawn { return }
        unsure = false
        take(inbox, now)
    }

    /// The server sent the inbox itself.
    public mutating func told(_ inbox: Inbox, now: Double) {
        reads.told()
        take(inbox, now)
    }

    /// An access changed: it empties now, as on the page, and has to be read again.
    public mutating func withdraw() {
        guard shown != nil else { return }
        unsure = true
        withdrawn = true
        shown = Inbox()
        reads.told()
    }

    /// The server closed this question for the person.
    public mutating func dismissed(_ id: String) {
        closed.insert(id)
        shown?.questions.removeAll { $0.id == id }
    }

    /// Asks for a read, which goes back to `ended`. nil: there is nothing to read, or another one follows the one on its way.
    public mutating func ask() -> Int? {
        guard shown != nil, reads.ask() else { return nil }
        retryAt = nil
        return visit
    }

    /// The read ended: `read` is nil when it failed. Not `live`, the line went, and the whole state comes with the next.
    public mutating func ended(_ asked: Int, _ read: Inbox?, now: Double, live: Bool) -> AfterRead {
        guard asked == visit else { return .over }
        let (keep, again) = reads.ended()
        guard live else { return .over }
        if let read, keep {
            unsure = false
            take(read, now)
        }
        if again { return .again }
        if unsure { return .whole }
        if read == nil {
            retryAt = now + delay
            delay = min(Self.lastWait, delay * 2)
        }
        return .over
    }

    /// How long until `tick` has something to do, for the timer. nil: nothing to wait for.
    public func wait(_ now: Double) -> Double? {
        let ends = (shown?.questions ?? []).compactMap { end(of: $0.deadlineAt) }
        guard let next = (ends + [retryAt].compactMap { $0 }).min() else { return nil }
        return min(Self.longestTimer, max(0, next - now))
    }

    /// The questions whose time is over leave. True: it has to be read again.
    public mutating func tick(_ now: Double) -> Bool {
        let over = Set((shown?.questions ?? []).filter { q in end(of: q.deadlineAt).map { $0 <= now } ?? false }.map(\.id))
        if !over.isEmpty { shown?.questions.removeAll { over.contains($0.id) } }
        let retry = retryAt.map { $0 <= now } ?? false
        if retry { retryAt = nil }
        return retry || !over.isEmpty
    }

    /// Signed out: nothing of it stays, not even what is on its way or waits for its turn.
    public mutating func left() {
        let next = visit + 1
        self = InboxBook()
        visit = next
    }

    private mutating func take(_ inbox: Inbox?, _ now: Double) {
        shown = inbox
        shown?.questions.removeAll { closed.contains($0.id) }
        came = now
        delay = Self.firstWait
        retryAt = nil
    }

    /// When a deadline of the server's comes here, by what was left of it when the inbox came.
    private func end(of deadline: Double) -> Double? {
        guard let from = shown?.serverNow, deadline > 0 else { return nil }
        return came + deadline - from
    }
}
