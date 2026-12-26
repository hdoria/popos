// What goes with an access this person no longer has, by the page's rules (src/renderer/src/store.ts apply). The server
// says only that the access went: what came with it leaves here.
public enum Access {
    /// Without managing agents: the ones in test go, with their direct conversations, and of the others only what
    /// everyone reads stays.
    public static func withoutManaging(_ agents: [Agent], _ conversations: [Conversation]) -> (agents: [Agent], lost: [String]) {
        let gone = Set(agents.filter(\.inTest).map(\.id))
        let kept = agents.filter { !gone.contains($0.id) }.map { agent in
            var a = agent
            a.raw["ai"] = nil
            a.raw["instructions"] = .string("")
            return a
        }
        return (kept, conversations.filter { $0.kind == "dm" && gone.contains($0.name) }.map(\.id))
    }

    /// Without a conversation, and the messages that went with it: the files that stay.
    public static func files(_ files: [Artifact], without conversationId: String, _ messages: Set<String>) -> [Artifact] {
        files.filter { $0.conversationId != conversationId && !($0.messageId.map(messages.contains) ?? false) }
    }

    /// The keys of the drafts of a conversation, its threads' too (Store.draft).
    public static func drafts(_ keys: some Sequence<String>, of conversationId: String) -> [String] {
        keys.filter { conversation(ofDraft: $0) == conversationId }
    }

    /// The conversation of a draft, by its key.
    public static func conversation(ofDraft key: String) -> String { String(key.prefix { $0 != "|" }) }

    /// News that comes late: an agent deleted for good doesn't come back.
    public static func revives(_ before: Agent?, _ now: Agent) -> Bool { before?.deleted == true && !now.deleted }

    /// A channel this person has now and didn't, or that was put away: what waits on them there is news.
    public static func comesBack(_ before: Conversation?, _ now: Conversation) -> Bool {
        now.isChannel && !now.archived && before?.archived != false
    }
}

public extension Event {
    /// The conversation whose content this brings, for what comes after this person lost it.
    var content: String? {
        switch self {
        case .message(let m), .messageChanged(let m): m.conversationId
        case .artifact(let a): a.conversationId
        case .agentReplies(let id, _), .agentDraft(let id, _, _): id
        default: nil
        }
    }
}
