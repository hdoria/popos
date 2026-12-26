import Foundation

extension Message {
    /// Whether the wiki may take its text, by the page's rule (Conversation.tsx keepText): what a person or an agent said
    /// in an open channel. The server refuses the rest (src/core/postgres/wiki-messages.ts), and decides in the end.
    public func wikiTakes(in c: Conversation?) -> Bool {
        guard let c, c.isChannel, !c.closed, !c.pair, !c.archived, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        return switch author {
        case .person: true
        case .agent: !failed
        default: false
        }
    }
}
