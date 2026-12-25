/// What this person may do with agents, as the server says it (`postgres.agents`, and the
/// `agent_access` event when it changes). It isn't their role: a member may be let manage agents,
/// and the server is who decides. Unsaid, nothing is offered.
public struct AgentAccess: Equatable, Sendable {
    public let manage: Bool // may create agents and change them
    public let answers: Bool // an AI service answers here: a draft can be asked for

    public init(manage: Bool = false, answers: Bool = false) { self.manage = manage; self.answers = answers }

    init(_ json: JSON?) { self.init(manage: json?["manage"] == .bool(true), answers: json?["service"] == .string("available")) }
}
