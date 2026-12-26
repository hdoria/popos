import Observation

@MainActor
public protocol AgentServer: AnyObject {
    @discardableResult
    func request(_ method: String, _ params: [String: JSON]) async throws -> JSON?
}

/// Giving agents in test to the team, one call at a time for each. There is no way back to test.
@MainActor @Observable
public final class AgentReleases {
    @ObservationIgnored private weak var server: (any AgentServer)?
    private var turns = Turns()

    public init(_ server: any AgentServer) { self.server = server }

    /// That one is on its way to the team.
    public func going(_ id: String) -> Bool { turns.has(id) }

    /// True once the team has it. False when there is nothing to say: that one was on its way already, or this phone was
    /// signed out meanwhile. Throws what the server refused.
    public func release(_ id: String) async throws -> Bool {
        guard let server else { return false }
        let mine = turns
        do {
            let done = try await mine.run(id) {
                try await server.request("releaseAgent", ["id": .string(id)])
                return true
            }
            return done == true && mine === turns
        } catch {
            guard mine === turns else { return false }
            throw error
        }
    }

    /// This phone was signed out: what is still on its way is no longer anyone's here.
    public func forget() { turns = Turns() }
}
