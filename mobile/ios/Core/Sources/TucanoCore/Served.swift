/// The methods the server answers, as its snapshot lists them (`postgres.methods`). The apps offer
/// only what is in it, as the web page does (src/renderer/src/served.ts). An older server sends no
/// list, and answers everything.
public struct Served: Equatable, Sendable {
    public let methods: Set<String>?

    public init(_ methods: Set<String>? = nil) { self.methods = methods }

    /// What the snapshot's `postgres` says. There with no list that can be read, nothing is answered.
    init(_ postgres: JSON) {
        guard case .object(let o) = postgres, case .array(let list)? = o["methods"] else { methods = []; return }
        methods = Set(list.compactMap { if case .string(let name) = $0 { name } else { nil } })
    }

    /// Every one of them is answered.
    public func all(_ need: [String]) -> Bool { methods?.isSuperset(of: need) ?? true }

    /// The person silenced this conversation, and that does something here. Where the server takes no push, it sends no
    /// notice to silence, and the way to undo it isn't there: nothing shows it. The choice is kept for one that does.
    public func silences(_ conversationId: String, muted: [String]) -> Bool { all(["setPush"]) && muted.contains(conversationId) }
}
