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

private extension String {
    /// A name as the server keeps it (skillName in src/core/postgres/skills.ts).
    var asSkillName: String {
        let plain = decomposedStringWithCanonicalMapping.unicodeScalars.filter { !(0x300...0x36F).contains($0.value) }
        let words = String(String.UnicodeScalarView(plain)).lowercased().unicodeScalars.split { !(("a"..."z").contains($0) || ("0"..."9").contains($0)) }
        return String(words.map { String($0) }.joined(separator: "-").prefix(40))
    }
}

/// A skill being written. It holds the skill as it was opened: what arrives meanwhile doesn't move its revision.
public struct SkillForm: SkillWords, Sendable {
    /// Past this many characters the page notes that a recipe is long (RECOMMENDED_SKILL_BODY_LENGTH in src/shared/skills.ts).
    public static let recommended = 10_000

    let opened: Skill?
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

    /// The same text, over this version of the skill.
    func over(_ skill: Skill) -> SkillForm { SkillForm(opened: skill, self) }

    private init(opened: Skill, _ written: SkillForm) {
        self.opened = opened
        name = written.name
        description = written.description
        body = written.body
        agents = written.agents
    }

    /// What is written is the same in both.
    func same(as other: SkillForm) -> Bool {
        name == other.name && description == other.description && body == other.body && agents == other.agents
    }

    /// This skill, as the server has it, says what is written here.
    func isIn(_ s: Skill) -> Bool {
        s.state == "active" && s.name == name.asSkillName && s.description.trimmed == description.trimmed
            && s.body.trimmed == body.trimmed && Set(s.agents) == Set(agents)
    }

    /// How long the recipe is, counted as the page does.
    public var length: Int { body.utf16.count }
    /// How many characters it has past what is recommended.
    public var excess: Int { max(0, length - SkillForm.recommended) }

    public var ready: Bool { [name, description, body].allSatisfy { !$0.trimmed.isEmpty } }

    public var dirty: Bool {
        let was = SkillForm(opened)
        return text != was.text || Set(agents) != Set(was.agents)
    }

    /// What `saveSkill` takes: only the fields a person writes. The server keeps the others as they are.
    public var params: [String: JSON] {
        var skill: [String: JSON] = [
            "name": .string(name.trimmed), "description": .string(description), "body": .string(body),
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

/// Whether the list here is the server's: it is on its way, or it didn't come. Only one that is here may be called empty.
public enum SkillsStanding: Sendable { case here, reading, failed }

public enum SkillAction: Sendable { case edit, archive, unarchive, remove }

/// What a person sees of the skills and may do with them: everyone reads the ones in use; the rest is an admin's.
public struct SkillLibrary: Sendable {
    public let active: [Skill]
    public let archived: [Skill]
    public let admin: Bool // writes new ones, and reads the history
    public let standing: SkillsStanding

    public init(_ skills: [Skill], admin: Bool, standing: SkillsStanding = .here) {
        let named = skills.sorted { $0.name < $1.name }
        active = named.filter { $0.state == "active" }
        archived = admin ? named.filter { $0.state == "archived" } : []
        self.admin = admin
        self.standing = standing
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
    /// Whether `skills` is the server's list.
    public private(set) var standing = SkillsStanding.reading
    /// `skills` came from the server, though maybe before a read that failed: one saved has its place in it.
    @ObservationIgnored private var known = false
    @ObservationIgnored private var open = true
    /// Goes up when what this person may see is another: what was asked before has no place here.
    @ObservationIgnored private var view = 0
    @ObservationIgnored private var reads = Reread()
    @ObservationIgnored private var reading: Task<Bool, Never>?
    @ObservationIgnored private var changing: Set<String> = []
    @ObservationIgnored private let request: Request

    public init(_ request: @escaping Request) { self.request = request }

    /// A snapshot came, with the skills in it.
    public func opened(_ skills: [Skill]) {
        open = true
        anew(skills, .here)
    }

    /// Signed out: nothing stays, nor what is still on its way.
    public func left() {
        open = false
        anew([], .reading)
    }

    private func anew(_ skills: [Skill], _ standing: SkillsStanding) {
        view += 1
        reads.told()
        self.skills = skills
        known = standing == .here
        self.standing = standing
    }

    /// News from the server that may change what this person sees. `agents`: as they were here before it.
    /// Whoever lost access may not keep a skill because the read failed: what is here goes at once.
    public func heard(_ e: Event, before agents: [Agent]) {
        switch e {
        case .skillsChanged: _ = again()
        case .people: withdraw()
        case .agent(let now):
            // An agent archived, brought back or deleted comes with no word about the skills only it follows.
            if let was = agents.first(where: { $0.id == now.id }) {
                if was.archived != now.archived || was.deleted != now.deleted { withdraw() }
            } else { _ = again() }
        default: break
        }
    }

    private func withdraw() {
        anew([], .reading)
        _ = again()
    }

    /// The list again. It ends when what is here is from after it was asked for: true. A read that fails leaves
    /// what is here, and says so in `standing`: false.
    @discardableResult
    public func read() async -> Bool { await again()?.value ?? false }

    private func again() -> Task<Bool, Never>? {
        guard open else { return nil }
        if reads.ask() {
            if standing == .failed { standing = .reading }
            reading = Task { await take() }
        }
        return reading
    }

    private func take() async -> Bool {
        while true {
            // The next change, or the next opening, reads again what failed.
            let list = try? await request("listSkills", [:])?.decode([Skill].self)
            let (keep, again) = reads.ended()
            guard open else { return false }
            let came = keep && list != nil
            if came, let list { skills = list; known = true; standing = .here }
            guard again, reads.ask() else {
                if !came { standing = .failed }
                return came
            }
        }
    }

    /// Throws what the server refused, for the form. The skill comes back as it was kept, and is here at once:
    /// the next change goes over its revision, and no one waits for the list. Nil: the answer can't be read.
    func save(_ form: SkillForm) async throws -> Skill? {
        let asked = view
        let answer = try await request("saveSkill", form.params)
        // Without a skill in the answer, the list that follows has it.
        let saved = try? answer?.decode(Skill.self)
        if view == asked, known, let saved { keep(saved) }
        _ = again()
        return saved
    }

    private func keep(_ saved: Skill) {
        guard !skills.contains(where: { $0.id == saved.id && $0.updatedAt >= saved.updatedAt }) else { return }
        reads.told()
        skills = skills.filter { $0.id != saved.id } + [saved]
    }

    /// The latest first. The history is the admins': for anyone else nothing is asked.
    public func versions(_ id: String, admin: Bool) async throws -> [SkillVersion] {
        guard admin else { return [] }
        let answer = try await request("skillVersions", ["skillId": .string(id)]) ?? .null
        return try answer.decode([SkillVersion].self).sorted { $0.at > $1.at }
    }

    public func archive(_ s: Skill, _ archived: Bool) async -> SkillChange {
        await change(s) { try await self.request("archiveSkill", s.archiving(archived)) } made: { $0 != nil && ($0?.state == "archived") == archived }
    }
    public func remove(_ s: Skill) async -> SkillChange {
        await change(s) { try await self.request("removeSkill", s.removing) } made: { $0 == nil }
    }
    public func restore(_ s: Skill, _ v: SkillVersion) async -> SkillChange {
        // Not its name, which stays when another skill took the old one.
        await change(s) { try await self.request("restoreSkill", s.restoring(v)) } made: { $0?.description == v.description && $0?.body == v.body }
    }

    /// One at a time to each skill. It stays taken until the list is here again: until then the revision
    /// on screen is the one from before, and the server would refuse a second change over it.
    /// `made`: the skill in that list is as this change leaves it, for when the answer itself was lost.
    private func change(_ s: Skill, _ go: () async throws -> JSON?, made: (Skill?) -> Bool) async -> SkillChange {
        guard changing.insert(s.id).inserted else { return .busy }
        defer { changing.remove(s.id) }
        do {
            _ = try await go()
            await read()
            return .done
        } catch {
            guard await read(), !refused(error) else { return .failed(error) }
            let now = skills.first { $0.id == s.id }
            return now?.updatedAt != s.updatedAt && made(now) ? .done : .failed(error)
        }
    }
}

/// Why a form is still open after a save, for the person who wrote it. What is written stays in every case.
public enum SkillNotice: Sendable {
    /// The skill has another version, this one: they may see it, and save over it.
    case changed(Skill)
    /// The skill was deleted.
    case gone
    /// The server's no.
    case refused(any Error)
    /// It isn't on the server: the answer was lost, or a new one wasn't sent because the list didn't come.
    case lost
    /// The answer was lost, and so was the look at the server: it may be there.
    case unsure
}

/// A skill being written, and its way to the server. The screens draw what it says.
@MainActor @Observable
public final class SkillDesk {
    public var form: SkillForm
    public private(set) var notice: SkillNotice?
    public private(set) var busy = false
    public let new: Bool

    /// What was sent and never answered: it may be there, or still land.
    @ObservationIgnored private var unanswered: [SkillForm] = []
    /// The skills from before a new one was first sent: none of them is it.
    @ObservationIgnored private var before: Set<String>?
    @ObservationIgnored private let book: SkillBook
    @ObservationIgnored private let patience: Duration

    /// `patience`: how long a form waits to know what the server has.
    public init(_ book: SkillBook, _ existing: Skill?, patience: Duration = .seconds(5)) {
        self.book = book
        self.patience = patience
        new = existing == nil
        form = SkillForm(existing)
    }

    /// True: all that is written is on the server, and the form may close. Otherwise `notice` says why not. The screen
    /// takes nothing meanwhile, but what was typed just before still comes (a word the keyboard was completing): it goes too.
    public func save() async -> Bool {
        guard !busy else { return false }
        busy = true
        notice = nil
        notice = await send()
        busy = false
        return notice == nil
    }

    /// Over the version the notice tells of. Only the person asks for it, and only over that one: a newer one is told of again.
    public func saveOver() async -> Bool {
        guard case .changed(let now) = notice else { return false }
        form = form.over(now)
        return await save()
    }

    private func send() async -> SkillNotice? {
        if form.opened == nil, before == nil {
            // From an older list, or none, someone else's equal one would pass for this one: nothing is sent before it is known.
            if book.standing != .here { guard await look() else { return .lost } }
            before = Set(book.skills.map(\.id))
        }
        if !unanswered.isEmpty {
            // Sending first would make a new skill twice, or read this person's own change as someone else's.
            guard await look() else { return .unsure }
            if landed() == .this { return nil }
        }
        var again = false
        while true {
            let sent = form
            do {
                let saved = try await book.save(sent)
                if form.same(as: sent) { return nil }
                guard let saved else {
                    unanswered.append(sent)
                    return .unsure
                }
                unanswered = []
                form = form.over(saved)
            } catch {
                let no = refused(error)
                if !no { unanswered.append(sent) }
                guard await look() else { return no ? .refused(error) : .unsure }
                let end = landed()
                if end == .this { return nil }
                if end == nil || again { return why(error) }
                again = true
            }
        }
    }

    /// What the server has is here, unless it takes longer than a form waits.
    private func look() async -> Bool {
        let (ends, end) = AsyncStream.makeStream(of: Bool.self)
        Task { [book] in end.yield(await book.read()) }
        let clock = Task { [patience] in
            try? await Task.sleep(for: patience)
            end.yield(false)
        }
        defer { clock.cancel() }
        for await came in ends { return came }
        return false
    }

    private enum Landed { case this, earlier }

    /// Whether something sent without an answer is the skill the server has now: `this` text, or an `earlier` one of
    /// the same person, over which what is written since goes.
    private func landed() -> Landed? {
        let there = book.skills.first { s in
            unanswered.contains { sent in (sent.opened.map { $0.id == s.id } ?? (before?.contains(s.id) != true)) && sent.isIn(s) }
        }
        guard let there else { return nil }
        unanswered = []
        form = form.over(there)
        return form.isIn(there) ? .this : .earlier
    }

    private func why(_ error: any Error) -> SkillNotice {
        if let opened = form.opened {
            guard let now = book.skills.first(where: { $0.id == opened.id }) else { return .gone }
            if now.updatedAt != opened.updatedAt { return .changed(now) }
        }
        return refused(error) ? .refused(error) : .lost
    }
}

extension Array where Element: RangeReplaceableCollection, Element.Element: Equatable {
    /// The stacks of screens without this one, whose subject is gone: out of the tab it is in, and every other screen stays.
    public func closing(_ gone: Element.Element) -> [Element] { map { stack in Element(stack.filter { $0 != gone }) } }
}
