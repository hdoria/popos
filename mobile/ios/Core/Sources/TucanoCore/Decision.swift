/// How a read of a conversation's replies came out. `overtaken`: something newer came first, and its answer was dropped.
public enum Reading: Sendable { case taken, overtaken, failed }

/// Reads how a proposal is once its decision went up, until what is here is from after it: a read is dropped when
/// another decision or news of the conversation comes first, and that news may be from before this decision.
/// `accepted`: the server took it, so one still waiting is an older state. (Decision.ts)
@MainActor
public func readBack(accepted: Bool, read: @MainActor () async -> Reading, now: @MainActor () -> ToolProposal?) async -> (known: Bool, proposal: ToolProposal?) {
    var stale = 0
    for _ in 0..<30 {
        let reading = await read()
        let proposal = now()
        if reading == .failed || proposal?.waits == false { return (reading != .failed, proposal) }
        let older = accepted && proposal != nil
        if older {
            stale += 1
            if stale == 3 { break }
        }
        if reading == .taken, !older { return (true, proposal) }
    }
    return (false, now())
}

/// What a bar says of the decisions that ended. The last one takes the place of the one before, but one whose answer
/// was lost is told only once: while it shows, the others join it. (Decision.ts)
public struct Told: Sendable {
    private var last: String?
    private var lost = false
    public init() {}

    /// `shown`: what the bar has now, which may be of something else.
    public mutating func next(_ shown: String?, _ words: String, lost: Bool) -> String {
        var said = words
        var joins = false
        if let shown, shown == last, lost || self.lost {
            joins = true
            said = shown.contains(words) ? shown : "\(shown) \(words)"
        }
        self.lost = lost || joins
        last = said
        return said
    }
}
