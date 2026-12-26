import Foundation
import Observation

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

public enum SkillAction: Sendable { case edit, archive, unarchive, remove }

/// What a person sees of the skills and may do with them: everyone reads the ones in use; the rest is an admin's.
public struct SkillLibrary: Sendable {
    public let active: [Skill]
    public let archived: [Skill]
    public let admin: Bool // writes new ones, and reads the history

    public init(_ skills: [Skill], admin: Bool) {
        let named = skills.sorted { $0.name < $1.name }
        active = named.filter { $0.state == "active" }
        archived = admin ? named.filter { $0.state == "archived" } : []
        self.admin = admin
    }

    public func find(_ id: String) -> Skill? { (active + archived).first { $0.id == id } }

    /// Saving brings an archived one back into use: that is asked for by its own name.
    public func actions(_ s: Skill) -> [SkillAction] {
        guard admin else { return [] }
        return s.state == "archived" ? [.unarchive, .remove] : [.edit, .archive, .remove]
    }
}

/// What came of a change. Busy: an earlier one to the same skill is still going, and this one wasn't sent.
public enum SkillChange: Sendable { case done, busy, failed(any Error) }

/// The skills this person sees, kept as the server has them, and the changes to them.
@MainActor @Observable
public final class SkillBook {
    public typealias Request = @MainActor (_ method: String, _ params: [String: JSON]) async throws -> JSON?

    public private(set) var skills: [Skill] = []
    @ObservationIgnored private var open = true
    @ObservationIgnored private var reads = Reread()
    @ObservationIgnored private var reading: Task<Void, Never>?
    @ObservationIgnored private var changing: Set<String> = []
    @ObservationIgnored private let request: Request

    public init(_ request: @escaping Request) { self.request = request }

    /// A snapshot came, with the skills in it.
    public func opened(_ skills: [Skill]) {
        open = true
        reads.told()
        self.skills = skills
    }

    /// Signed out: nothing stays, nor what is still on its way.
    public func left() {
        open = false
        reads.told()
        skills = []
    }

    /// News from the server that may change what this person sees. `was`: the agent as it was here.
    /// Whoever lost access may not keep a skill because the read failed: what is here goes at once.
    public func heard(_ e: Event, was: Agent? = nil) {
        switch e {
        case .skillsChanged: _ = again()
        case .people: withdraw()
        case .agent(let now):
            // An agent archived, brought back or deleted comes with no word about the skills only it follows.
            if let was { if was.archived != now.archived || was.deleted != now.deleted { withdraw() } } else { _ = again() }
        default: break
        }
    }

    private func withdraw() {
        reads.told()
        skills = []
        _ = again()
    }

    /// The list again. It ends when what is here is from after it was asked for. A read that fails leaves what is here.
    public func read() async { await again()?.value }

    private func again() -> Task<Void, Never>? {
        if open, reads.ask() { reading = Task { await take() } }
        return reading
    }

    private func take() async {
        while true {
            // The next change, or the next opening, reads again what failed.
            let list = try? await request("listSkills", [:])?.decode([Skill].self)
            let (keep, again) = reads.ended()
            if open, keep, let list { skills = list }
            guard again, open, reads.ask() else { return }
        }
    }

    /// Throws what the server refused, for the form. Saved, it ends once the list has the new revision, which the next change goes over.
    public func save(_ form: SkillForm) async throws {
        do { _ = try await request("saveSkill", form.params) } catch {
            _ = again() // the one here may be from before
            throw error
        }
        await read()
    }

    /// The latest first. The history is the admins': for anyone else nothing is asked.
    public func versions(_ id: String, admin: Bool) async throws -> [SkillVersion] {
        guard admin else { return [] }
        let answer = try await request("skillVersions", ["skillId": .string(id)]) ?? .null
        return try answer.decode([SkillVersion].self).sorted { $0.at > $1.at }
    }

    public func archive(_ s: Skill, _ archived: Bool) async -> SkillChange { await change(s) { try await self.request("archiveSkill", s.archiving(archived)) } }
    public func remove(_ s: Skill) async -> SkillChange { await change(s) { try await self.request("removeSkill", s.removing) } }
    public func restore(_ s: Skill, _ v: SkillVersion) async -> SkillChange { await change(s) { try await self.request("restoreSkill", s.restoring(v)) } }

    /// One at a time to each skill. It stays taken until the list is here again: until then the revision
    /// on screen is the one from before, and the server would refuse a second change over it.
    private func change(_ s: Skill, _ go: () async throws -> JSON?) async -> SkillChange {
        guard changing.insert(s.id).inserted else { return .busy }
        defer { changing.remove(s.id) }
        var end = SkillChange.done
        do { _ = try await go() } catch { end = .failed(error) }
        await read()
        return end
    }
}

extension Array where Element: RangeReplaceableCollection, Element.Element: Equatable {
    /// The stacks of screens without this one, whose subject is gone: out of the tab it is in, and every other screen stays.
    public func closing(_ gone: Element.Element) -> [Element] { map { stack in Element(stack.filter { $0 != gone }) } }
}
