import Observation

/// One change at a time for each thing: a second tap while the first is on its way does nothing, and each lets go only of its own.
@MainActor @Observable
public final class Turns {
    private var going: Set<String> = []
    public init() {}

    public func has(_ id: String) -> Bool { going.contains(id) }

    /// What `work` brought, or nil when that one has a change on its way already.
    public func run<T>(_ id: String, _ work: @MainActor () async throws -> T) async rethrows -> T? {
        guard going.insert(id).inserted else { return nil }
        defer { going.remove(id) }
        return try await work()
    }
}
