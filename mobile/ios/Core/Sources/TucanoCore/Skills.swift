import Foundation

// The same rules as the web page's (src/renderer/src/components/skills): what a change to a skill
// sends, and who may follow one.

/// What a skill says: the skill itself, one of its versions, or one being written.
public protocol SkillWords {
    var name: String { get }
    var description: String { get }
    var body: String { get }
}

extension SkillWords {
    /// Its name, when to use it and recipe in one text: what a version keeps, to compare.
    public var text: String { "\(name)\n\(description)\n\n\(body)" }
}

extension SkillVersion: SkillWords {}

/// The server takes a change only over the revision it was made from (`expectedAt`), and refuses it over a newer one.
extension Skill: SkillWords {
    public func archiving(_ archived: Bool) -> [String: JSON] { ["id": .string(id), "archived": .bool(archived), "expectedAt": .number(updatedAt)] }
    public var removing: [String: JSON] { ["id": .string(id), "expectedAt": .number(updatedAt)] }
    public func restoring(_ v: SkillVersion) -> [String: JSON] { ["skillId": .string(id), "versionId": .number(Double(v.id)), "expectedAt": .number(updatedAt)] }
}

/// A skill being written. It holds the skill as it was opened: what arrives meanwhile doesn't move its revision.
public struct SkillForm: SkillWords, Sendable {
    private let opened: Skill?
    public var name: String
    public var description: String
    public var body: String
    public private(set) var agents: [String] // the agents that follow it; none: every agent

    public init(_ skill: Skill? = nil) {
        opened = skill
        name = skill?.name ?? ""
        description = skill?.description ?? ""
        body = skill?.body ?? ""
        agents = skill?.agents ?? []
    }

    public var ready: Bool { [name, description, body].allSatisfy { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } }

    public var dirty: Bool {
        let was = SkillForm(opened)
        return text != was.text || Set(agents) != Set(was.agents)
    }

    /// What `saveSkill` takes: only the fields a person writes. The server keeps the others as they are.
    public var params: [String: JSON] {
        var skill: [String: JSON] = [
            "name": .string(name.trimmingCharacters(in: .whitespacesAndNewlines)), "description": .string(description), "body": .string(body),
            "agents": .array(agents.map(JSON.string)),
        ]
        guard let opened else { return ["skill": .object(skill)] }
        skill["id"] = .string(opened.id)
        return ["skill": .object(skill), "expectedAt": .number(opened.updatedAt)]
    }

    public var everyone: Bool { agents.isEmpty }

    /// Who can be picked: the team, and an archived agent only while it still follows the skill.
    public func pickable(_ all: [Agent]) -> [Agent] { all.filter { $0.isTeam || ($0.archived && agents.contains($0.id)) } }

    /// For every agent, or for some: these start from who used it for being everyone's, which leaves out one in test.
    public mutating func forEveryone(_ on: Bool, _ all: [Agent]) {
        if on { agents = []; return }
        guard everyone else { return }
        let team = pickable(all)
        let released = team.filter { $0.raw["testing"] != .bool(true) }
        agents = (released.isEmpty ? team : released).map(\.id)
    }

    /// The only one left of those that can be picked. Without it the list would be empty, which means every agent.
    public func isLast(_ id: String, _ all: [Agent]) -> Bool { pickable(all).map(\.id).filter(agents.contains) == [id] }

    public mutating func flip(_ id: String, _ all: [Agent]) {
        if !agents.contains(id) { agents.append(id) } else if !isLast(id, all) { agents.removeAll { $0 == id } }
    }
}

/// Reads of one list that overlap: what was asked for last stands, in whatever order they come back.
public struct Reads: Sendable {
    private var asked = 0
    private var kept = 0
    public init() {}

    public mutating func ask() -> Int {
        asked += 1
        return asked
    }

    /// Whether the answer to this read is still news.
    public mutating func keeps(_ read: Int) -> Bool {
        guard read >= kept else { return false }
        kept = read
        return true
    }
}

/// One change at a time to each thing: a second tap finds the first still going.
public struct InFlight: Sendable {
    private var going: Set<String> = []
    public init() {}

    public mutating func begin(_ id: String) -> Bool { going.insert(id).inserted }
    public mutating func end(_ id: String) { going.remove(id) }
}
