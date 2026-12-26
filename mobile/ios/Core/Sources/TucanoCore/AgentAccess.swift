/// What this person may do with agents, as the server says it (`postgres.agents`, and the
/// `agent_access` event when it changes). It isn't their role: a member may be let manage agents,
/// and the server is who decides. Unsaid, nothing is offered.
public struct AgentAccess: Equatable, Sendable {
    public let manage: Bool // may create agents and change them
    public let answers: Bool // an AI service answers here: a draft can be asked for

    public init(manage: Bool = false, answers: Bool = false) { self.manage = manage; self.answers = answers }

    public enum Change: Equatable, Sendable { case edit, restore }

    /// What this person may do to an agent from its page. The server doesn't edit an archived one: it
    /// only comes back, and one deleted for good doesn't even that.
    public func offers(_ a: Agent) -> Change? {
        guard manage, !a.deleted, a.kind != "tuca" else { return nil }
        return a.archived ? .restore : .edit
    }

    /// Whether a new agent may start in test: with someone here to keep it from, and for whoever sees every agent (no one
    /// could show the others this one before its release). Not before the app knows who this person is, and never
    /// the `first` agent of all: whoever is here already would find a team without one.
    public func testsFirst(_ me: Person?, among people: [Person], first: Bool = false) -> Bool {
        guard manage, !first, let me else { return false }
        return !me.limited && people.count > 1
    }

    /// May give this agent in test to the team.
    public func releases(_ a: Agent) -> Bool { manage && a.inTest && !a.archived && !a.deleted }

    /// It is the pause that stops the agents: without an AI service none would answer after it either.
    public func saysPaused(_ paused: Bool) -> Bool { paused && answers }

    init(_ json: JSON?) { self.init(manage: json?["manage"] == .bool(true), answers: json?["service"] == .string("available")) }
}
