import Foundation

/// Whether a card has been where it is long enough to be the one a tap was meant for. When one is decided the next takes
/// its place at once, and a second quick tap would decide it unread.
public struct Standing: Sendable {
    /// How long a card stays as it is before it takes a decision.
    private static let settling: TimeInterval = 0.6
    private var among: String?
    private var since: TimeInterval = 0
    public init() {}

    /// It is on screen now, with these around it: any other than before may have moved it.
    public mutating func seen(_ among: String, at now: TimeInterval) {
        guard among != self.among else { return }
        self.among = among
        since = now
    }

    public func takes(at now: TimeInterval) -> Bool { among != nil && now - since >= Self.settling }
}
