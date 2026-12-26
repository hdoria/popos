import Foundation

/// What an agent's answer proposed, for whoever asked to decide (src/shared/tool-approvals.ts ToolProposalView).
public struct ToolProposal: Decodable, Identifiable, Hashable, Sendable {
    public let id: String
    public let tool: String // remember | create_task | create_channel | … This phone shows only the first.
    public let status: String // pending | done | refused | expired | revoked | failed, and more for other tools
    public let text: String // of a memory: exactly what the agent would keep
    public let createdAt: Double

    /// A memory that waits for this person's yes.
    public var remembers: Bool { tool == "remember" && status == "pending" }

    enum K: String, CodingKey { case id, tool, status, text, createdAt }
    public init(from d: Decoder) throws {
        let c = try d.container(keyedBy: K.self)
        id = try c.decode(String.self, forKey: .id)
        tool = c.value(.tool, "")
        status = c.value(.status, "")
        text = c.value(.text, "")
        createdAt = c.value(.createdAt, 0)
    }
}

/// Whether all the words are in view, where a card leaves them only so much room. Not until they are measured: nobody
/// approves what they weren't shown.
public func allInView(_ tall: CGFloat?, room: CGFloat?) -> Bool {
    guard let room else { return true }
    return tall.map { $0 <= room } ?? false
}

/// The conversations where a proposal waits for this person when the line opens (src/shared/rpc.ts Snapshot.postgres).
func proposedAtOpening(_ postgres: JSON?) -> [String] {
    guard case .object(let o)? = postgres, case .array(let replies)? = o["boardReplies"] else { return [] }
    var ids: [String] = []
    for case .object(let r) in replies {
        guard case .string(let id)? = r["conversationId"], case .number? = r["approvalUntil"], !ids.contains(id) else { continue }
        ids.append(id)
    }
    return ids
}
