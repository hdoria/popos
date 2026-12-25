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
}
