import Foundation

// Making an agent and changing one, as the server takes it (`createAgent`, `updateAgent`,
// `setChannelMembers`, `draftAgent`): what each call carries, and nothing the server has no field for.

/// The server's limits (src/shared/agents.ts, src/shared/agent-draft.ts).
public enum AgentLimits {
    public static let name = 40, role = 80, handle = 32, instructions = 50_000, job = 10...2000
}

extension String {
    /// The text up to `most`, counted as the server counts it (UTF-16), with no character cut in half.
    public func clipped(to most: Int) -> String {
        guard utf16.count > most else { return self }
        var cut = endIndex, left = utf16.count
        while left > most { let last = index(before: cut); left -= self[last..<cut].utf16.count; cut = last }
        return String(self[..<cut])
    }

    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }

    /// A name without what the server doesn't tell apart: capitals, accents, spaces.
    var nameKey: String {
        let marks: Set<Unicode.GeneralCategory> = [.nonspacingMark, .spacingMark, .enclosingMark]
        let plain = precomposedStringWithCompatibilityMapping.decomposedStringWithCanonicalMapping.unicodeScalars.filter { !marks.contains($0.properties.generalCategory) }
        return String(String.UnicodeScalarView(plain)).lowercased().replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression).trimmed
    }
}

extension Agent {
    /// In test, until it is released to the team: the server leaves it out of any channel, and says nothing.
    public var inTest: Bool { raw["testing"] == .bool(true) }
    /// Said to be in test: one in the archive is only archived.
    public var shownInTest: Bool { inTest && !archived }
}

/// How an agent looks: sent whole, as the server takes it. A finish only goes with a drawn character.
public struct AgentLook: Equatable, Sendable {
    public private(set) var color: String
    public private(set) var customColor: String?
    public private(set) var avatar: JSON?
    public private(set) var avatarFinish: String?

    public init(color: String, customColor: String? = nil, avatar: JSON? = nil, avatarFinish: String? = nil) {
        self.color = color; self.customColor = customColor; self.avatar = avatar
        self.avatarFinish = avatar == nil ? nil : avatarFinish
    }

    /// Another of the team's colors, or the agent's own (`#rrggbb`), kept over the one of the team's it had.
    public mutating func take(color: String) {
        if color.hasPrefix("#") { customColor = color } else { self.color = color; customColor = nil }
    }

    /// Another drawn character, or the plain face.
    public mutating func take(avatar: JSON?) {
        self.avatar = avatar
        if avatar == nil { avatarFinish = nil }
    }

    var json: JSON {
        var o: [String: JSON] = ["color": .string(color)]
        o["customColor"] = customColor.map(JSON.string)
        o["avatar"] = avatar
        o["avatarFinish"] = avatarFinish.map(JSON.string)
        return .object(o)
    }
}

/// A channel's whole list of agents, as `setChannelMembers` takes it.
public struct ChannelChange: Equatable, Sendable {
    public let id: String
    public let agentIds: [String]
}

public struct AgentFields: Equatable, Sendable {
    public var name = ""
    public var handle = ""
    public var role = ""
    public var instructions = ""
    public var look = AgentLook(color: "teal")
    public var effort = "low" // low | medium | high
    public var web = false
    /// none | read: what it reads of the team's wiki. Another, from a newer server, stays until the person chooses.
    public var wiki = "none"
    /// Seen only by who manages agents. Said when it is made; from then on only `releaseAgent` changes it.
    public var testing = false
    public var ai: AiChoice? // nil: the installation's default
    public var channels = Set<String>()

    /// A new agent, before anything is typed: what the server gives one that says nothing.
    public init() {}

    /// What the form of a new agent opens with: in test first, as on the page.
    public static var firstAsked: AgentFields { var f = AgentFields(); f.testing = true; return f }

    public init(_ a: Agent, in conversations: [Conversation]) {
        name = a.name; handle = a.handle; role = a.role
        instructions = a.raw["instructions"]?.text ?? ""
        look = AgentLook(color: a.color, customColor: a.customColor, avatar: a.avatar, avatarFinish: a.raw["avatarFinish"]?.text)
        effort = a.raw["effort"]?.text ?? effort
        web = a.raw["web"] == .bool(true)
        wiki = a.raw["wiki"]?.text ?? wiki
        testing = a.inTest
        ai = AiChoice(a.raw["ai"])
        channels = Set(conversations.filter { $0.isChannel && $0.members.contains(a.id) }.map(\.id))
    }

    public var readsWiki: Bool { wiki == "read" }
    /// This app can say what the agent reads of the wiki.
    public var wikiKnown: Bool { readsWiki || wiki == AgentFields().wiki }
    /// Reading the wiki, or not. Not reading it again leaves one this app doesn't know as it was.
    public mutating func take(wiki on: Bool, since was: AgentFields) { wiki = on ? "read" : was.readsWiki ? AgentFields().wiki : was.wiki }

    private var trimmedName: String { name.trimmed }

    /// What `createAgent` carries. The handle only when the person typed one: the server makes it from the name.
    public func creation(handleTyped: Bool) -> [String: JSON] {
        var p: [String: JSON] = ["name": .string(trimmedName), "look": look.json, "instructions": .string(instructions)]
        if handleTyped, !handle.isEmpty { p["handle"] = .string(handle) }
        if !role.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { p["role"] = .string(role) }
        if let ai { p["ai"] = ai.json }
        if effort != AgentFields().effort { p["effort"] = .string(effort) }
        if wiki != AgentFields().wiki { p["wiki"] = .string(wiki) }
        if testing { p["testing"] = .bool(true) }
        return p
    }

    /// What `updateAgent` carries: only what changed since the form opened. Nil when nothing did.
    public func changes(_ id: String, since was: AgentFields) -> [String: JSON]? {
        var p: [String: JSON] = [:]
        if trimmedName != was.name { p["name"] = .string(trimmedName) }
        if handle != was.handle, !handle.isEmpty { p["handle"] = .string(handle) }
        if role != was.role { p["role"] = .string(role) }
        if instructions != was.instructions { p["instructions"] = .string(instructions) }
        if look != was.look { p["look"] = look.json }
        if effort != was.effort { p["effort"] = .string(effort) }
        if web != was.web { p["web"] = .bool(web) }
        if wiki != was.wiki { p["wiki"] = .string(wiki) }
        if ai != was.ai { p["ai"] = ai?.json ?? .null }
        guard !p.isEmpty else { return nil }
        p["id"] = .string(id)
        return p
    }

    /// The channels the person turned on or off for this agent, each with its whole list of agents:
    /// `setChannelMembers` replaces it. The others come from the channel as it is now, not as it was
    /// when the form opened, so saving takes no one else out; and a channel that already is as asked is left out.
    public func channelChanges(_ agentId: String, since was: AgentFields, in conversations: [Conversation]) -> [ChannelChange] {
        conversations.compactMap { c in
            let on = channels.contains(c.id)
            guard c.isChannel, on != was.channels.contains(c.id), on != c.members.contains(agentId) else { return nil }
            return ChannelChange(id: c.id, agentIds: on ? c.members + [agentId] : c.members.filter { $0 != agentId })
        }
    }

    /// Saving would replace instructions that someone else changed since the form opened. Only those are
    /// long enough to lose work in; the server keeps the last text it gets, trimmed.
    public func overwrites(_ current: Agent, since was: AgentFields) -> Bool {
        let theirs = (current.raw["instructions"]?.text ?? "").trimmed
        return instructions != was.instructions && theirs != was.instructions.trimmed && theirs != instructions.trimmed
    }

    public enum Problem: Equatable, Sendable { case nameTaken, handle(AgentHandle.Problem) }

    /// What the server would refuse of the name and the handle, told in the form. `id`: the agent they are for, once it exists.
    public func problem(since was: AgentFields, of id: String?, among agents: [Agent]) -> Problem? {
        let key = name.nameKey
        if key.isEmpty { return nil }
        if key != was.name.nameKey, agents.contains(where: { $0.id != id && !$0.deleted && $0.name.nameKey == key }) { return .nameTaken }
        return AgentHandle.problem(handle, of: id, among: agents).map(Problem.handle)
    }
}

/// The form while it is open: what is typed, and the draft asked for from it.
public struct AgentForm: Equatable, Sendable {
    public var fields: AgentFields
    public private(set) var draft: JobDraft?
    /// The last draft left alone something typed while it was being written.
    public private(set) var kept = false
    private var asked: AgentFields? // as they were when the draft now being written was asked for

    public init(_ fields: AgentFields = AgentFields()) { self.fields = fields }

    public var drafting: Bool { asked != nil }
    public mutating func ask() { asked = fields }
    /// It isn't waited for any more: it failed, or the form closed.
    public mutating func drop() { asked = nil }

    /// The draft arrived: it fills what is as it was when asked for. What was typed since stays.
    public mutating func take(_ draft: JobDraft) {
        guard let asked else { return }
        let role = fields.role == asked.role, instructions = fields.instructions == asked.instructions
        if role { fields.role = draft.role }
        if instructions { fields.instructions = draft.instructions }
        self.draft = draft
        kept = !role || !instructions
        self.asked = nil
    }

    /// There is enough to save, nothing the server would refuse, and no draft on its way to change it.
    public func saves(since was: AgentFields, of id: String?, among agents: [Agent]) -> Bool {
        !drafting && !fields.name.trimmed.isEmpty && fields.problem(since: was, of: id, among: agents) == nil
    }
}

/// A creation whose answer never came: what it asked for, and who was here before it.
public struct LostCreation: Sendable {
    public let asked: AgentFields
    private let before: Set<String>

    public init(asked: AgentFields, before: Set<String>) { self.asked = asked; self.before = before }

    /// The agent it made after all: new here, with the name and the instructions it asked for.
    public func made(named name: String, among agents: [Agent]) -> Agent? {
        guard name.nameKey == asked.name.nameKey else { return nil }
        return agents.first { !before.contains($0.id) && $0.name.nameKey == name.nameKey && $0.raw["instructions"]?.text == asked.instructions.trimmed }
    }
}

extension Conversation {
    /// Whether this person may change who is in a channel: its maker, and an administrator when it is open to everyone.
    public func edited(by you: String?, among people: [Person]) -> Bool {
        guard isChannel, !pair else { return false }
        let owner = people.first { $0.role == "owner" }?.id
        if (createdBy ?? owner) == (you ?? owner) { return true }
        return !closed && (you == nil || people.first { $0.id == you }?.isAdmin == true)
    }
}

/// What @ calls an agent by.
public enum AgentHandle {
    public enum Problem: Equatable, Sendable { case invalid, taken }

    /// From its name ("Ana Lúcia (Vendas)" → "ana-lucia-vendas"), as the server makes it.
    public static func from(_ name: String) -> String {
        let plain = String(name.decomposedStringWithCanonicalMapping.unicodeScalars.filter { !(0x300...0x36f).contains($0.value) }).lowercased()
        let edges = CharacterSet(charactersIn: "-_")
        let joined = plain.replacingOccurrences(of: "[^a-z0-9_-]+", with: "-", options: .regularExpression)
            .trimmingCharacters(in: edges)
            .replacingOccurrences(of: "-{2,}", with: "-", options: .regularExpression)
        return String(joined.prefix(AgentLimits.handle)).replacingOccurrences(of: "[-_]+$", with: "", options: .regularExpression)
    }

    /// One from the name that no agent has yet: "lia", "lia-2"… Empty when the name gives none.
    public static func free(_ name: String, among agents: [Agent]) -> String {
        let base = from(name)
        let used = Set(agents.map(\.handle))
        guard base.count >= 2, used.contains(base) else { return base }
        var n = 2
        while used.contains("\(base.prefix(AgentLimits.handle - 4))-\(n)") { n += 1 }
        return "\(base.prefix(AgentLimits.handle - 4))-\(n)"
    }

    public static func problem(_ handle: String, of id: String?, among agents: [Agent]) -> Problem? {
        if handle.range(of: #"^[a-z0-9][a-z0-9_-]{1,31}$"#, options: .regularExpression) == nil { return .invalid }
        return agents.contains { $0.id != id && $0.handle.lowercased() == handle } ? .taken : nil
    }
}

/// What an AI service made of a job described in the person's words (`draftAgent`). It saves nothing.
public struct JobDraft: Decodable, Equatable, Sendable {
    /// What the job seems to need. Naming it grants nothing.
    public struct Need: Equatable, Sendable { public let kind: String; public let what: String }

    public let role: String
    public let instructions: String
    public let access: [Need]

    init(role: String = "", instructions: String = "", access: [Need] = []) { self.role = role; self.instructions = instructions; self.access = access }

    public init(from d: Decoder) throws {
        let json = try JSON(from: d)
        self.init(role: json["role"]?.text ?? "", instructions: json["instructions"]?.text ?? "", access: (json["access"]?.list ?? []).compactMap { a in
            guard let kind = a["kind"]?.text, let what = a["what"]?.text else { return nil }
            return Need(kind: kind, what: what)
        })
    }

    /// Enough was said to make a draft of, and no more than the server reads.
    public static func takes(_ job: String) -> Bool { AgentLimits.job.contains(job.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count) }
}
