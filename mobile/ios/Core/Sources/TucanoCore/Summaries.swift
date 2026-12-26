import Foundation

/// A channel's summary as the server keeps it (src/shared/rpc.ts ChannelSummaryView).
public struct ChannelSummary: Decodable, Sendable {
    public let text: String
    public let updatedAt: Double? // when it was written, or last changed; nil: there is none yet
    public let canEdit: Bool

    enum K: String, CodingKey { case text, updatedAt, canEdit }
    public init(from d: Decoder) throws {
        let c = try d.container(keyedBy: K.self)
        text = try c.decode(String.self, forKey: .text)
        updatedAt = c.maybe(.updatedAt)
        canEdit = c.value(.canEdit, false)
    }
}

/// A summary open on screen, and what a change of it sends. A channel's or a thread's goes with the
/// time it was read at: the server refuses one written over a newer one, or that doesn't say.
public struct OpenSummary: Sendable {
    public let text: String
    public let canEdit: Bool
    public let isThread: Bool
    private let of: [String: JSON]
    private let seen: [String: JSON]

    public static func thread(_ rootId: String, text: String, at: Double) -> OpenSummary {
        OpenSummary(text: text, canEdit: true, isThread: true, of: ["rootId": .string(rootId)], seen: ["expectedAt": .number(at)])
    }
    public static func channel(_ id: String, _ summary: ChannelSummary) -> OpenSummary {
        OpenSummary(text: summary.text, canEdit: summary.canEdit, isThread: false, of: ["conversationId": .string(id)], seen: ["expectedAt": .number(summary.updatedAt ?? 0)])
    }
    /// A direct conversation's, which only one person reads and changes.
    public static func direct(_ id: String, text: String) -> OpenSummary {
        OpenSummary(text: text, canEdit: true, isThread: false, of: ["conversationId": .string(id)], seen: [:])
    }

    public func changed(_ text: String) -> [String: JSON] {
        of.merging(["text": .string(text)]) { $1 }.merging(seen) { $1 }
    }
    /// Having it redone now: a thread's takes nothing but the thread.
    public var redone: [String: JSON] { isThread ? of : of.merging(seen) { $1 } }
}
