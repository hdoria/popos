import Foundation

/// The preferences a person changes here, each on its own: what they picked shows at once, over
/// what the server last said, and one write goes at a time, so the last pick is the one that stays.
public struct Picks: Sendable {
    private struct Pick: Sendable {
        var wanted: JSON // what the person wants now…
        var sending: JSON // …and what is on its way to the server
        var told = false // the server already said that what is on its way is in place
    }
    private var picks: [String: Pick] = [:]
    public init() {}

    /// What the end of a write leaves to do.
    public struct Ended: Equatable, Sendable {
        /// Accepted, and the server's word of it hasn't come: take it as said.
        public var keep: JSON?
        /// Picked while the other was on its way: send this one now.
        public var next: JSON?
        /// Refused, with nothing newer: what the server had shows again.
        public var failed = false
    }

    /// Picked here. True: send it now. False: one is on its way, and this one follows it.
    public mutating func pick(_ key: String, _ value: JSON) -> Bool {
        guard picks[key] == nil else { picks[key]?.wanted = value; return false }
        picks[key] = Pick(wanted: value, sending: value)
        return true
    }

    /// What to show, over what the server said.
    public func shown(_ key: String, _ said: JSON?) -> JSON? { picks[key]?.wanted ?? said }

    /// The server said the value of one of them.
    public mutating func heard(_ key: String, _ said: JSON) {
        if picks[key]?.sending == said { picks[key]?.told = true }
    }

    /// The whole state was read: it may be from before what is on its way.
    public mutating func reread(_ key: String, _ said: JSON) {
        if let going = picks[key] { picks[key]?.told = going.sending == said }
    }

    /// The write on its way ended.
    public mutating func ended(_ key: String, accepted: Bool) -> Ended {
        guard var going = picks[key] else { return Ended() }
        var end = Ended(keep: accepted && !going.told ? going.sending : nil)
        if going.wanted == going.sending {
            picks[key] = nil
            end.failed = !accepted
        } else {
            going.sending = going.wanted
            going.told = false
            picks[key] = going
            end.next = going.sending
        }
        return end
    }
}

public enum Look: String, Sendable {
    case system, light, dark, oled

    /// The account's theme as this phone draws it: `black` is the phone's own choice of dark.
    public init(theme: String, black: Bool) {
        self = theme == "dark" ? (black ? .oled : .dark) : theme == "light" ? .light : .system
    }
}

/// The account's language, when the app has its words. Nil: the phone's.
public enum AppLanguage: String, Sendable, CaseIterable {
    case pt, en
}

extension Settings {
    /// The person's language, as the server has it.
    public var language: String? { if case .string(let s)? = raw["language"] { s } else { nil } }

    /// A person's own settings come without what is the installation's: that stays as it was.
    public func after(_ was: Settings) -> Settings {
        var now = self
        for key in ["paused", "workspacePicture"] where now.raw[key] == nil { now.raw[key] = was.raw[key] }
        return now
    }

    /// The same, with one of them changed.
    public func having(_ key: String, _ value: JSON) -> Settings {
        var now = self
        now.raw[key] = value
        if key == "theme", case .string(let theme) = value { now.theme = theme }
        return now
    }
}

/// What a new installation still lacks, for its owner (src/shared/first-setup.ts).
public struct FirstSetup: Equatable, Sendable {
    public let agentId: String?
    public let later: Bool
    public init(agentId: String?, later: Bool) { self.agentId = agentId; self.later = later }

    init?(_ postgres: JSON?) {
        guard let setup = postgres?["firstSetup"], case .bool(let later)? = setup["later"] else { return nil }
        self.init(agentId: setup["agentId"]?.words, later: later)
    }

    /// The first agent of all is still to be made, and it is this person who makes it.
    public var lacksAgent: Bool { agentId == nil }
}

/// What receives someone an invite brought (src/shared/arrival.ts): who answers them, and who invited them.
public struct Arrival: Equatable, Sendable {
    public let agentIds: [String]
    public let byId: String?

    init?(_ postgres: JSON?) {
        guard let arrival = postgres?["arrival"], case .array(let ids)? = arrival["agentIds"] else { return nil }
        agentIds = ids.compactMap(\.words)
        byId = arrival["byId"]?.words
    }

    /// Who invited them, while still among the ones here now.
    public func by(in people: [Person]) -> Person? { people.first { $0.id == byId } }

    /// Whom to ask when no agent answers: a member who invited them can't do anything about it.
    public func helps(in people: [Person]) -> Person? {
        if let by = by(in: people), by.role != "member" { return by }
        return people.first { $0.role == "owner" }
    }
}

private extension JSON {
    /// A text with something in it.
    var words: String? { if case .string(let s) = self, !s.isEmpty { s } else { nil } }
}

public enum OpeningStep: Hashable, Sendable {
    case found, deal, you, firstAgent, team

    /// The first minutes on an installation, by what the server says is missing. `joined`: came by
    /// an invite, and isn't an admin: the invite was their first step.
    public static func plan(joined: Bool, named: Bool, setup: FirstSetup?, arrival: Arrival?) -> [OpeningStep] {
        var steps: [OpeningStep] = joined ? [.deal] : [.found, .deal]
        if !named { steps.append(.you) }
        if let setup, setup.lacksAgent, !setup.later { steps.append(.firstAgent) }
        if arrival != nil { steps.append(.team) }
        return steps
    }
}
