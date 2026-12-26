import Foundation

/// The preferences a person changes here, each on its own: what they picked shows at once, over
/// what the server last said, and one write goes at a time, so the last pick is the one that stays.
public struct Picks: Sendable {
    private struct Pick: Sendable {
        var wanted: JSON // what the person wants now…
        var sending: JSON // …and what is on its way to the server
        var wantedOwn: Bool? // what goes with each on this phone only, kept once the server takes it
        var own: Bool?
        var told = false // the server spoke of it since: its last word is this one, or a later one
        var doubted = false // a whole state read meanwhile had another value: from before this one, or from after it
        var landed = false // the server took it: a state read from now on has it, or a later one
    }
    /// A write whose answer never came: the server may have taken it.
    private struct Doubt: Sendable {
        let value: JSON
        var told: Bool // the server spoke of it since: what it said shows, whichever it is
    }
    private var picks: [String: Pick] = [:]
    private var doubts: [String: Doubt] = [:]
    /// How many whole states were read.
    public private(set) var reads = 0
    public init() {}

    /// What the end of a write leaves to do.
    public struct Ended: Equatable, Sendable {
        /// Accepted, and the server's word of it hasn't come: take it as said.
        public var keep: JSON?
        /// Picked while the other was on its way: send this one now.
        public var next: JSON?
        /// Not refused: what went with it on this phone, to be kept now.
        public var own: Bool?
        /// Refused, with nothing newer: what the server had shows again.
        public var failed = false
        /// No answer, with nothing newer: it stays in view, and only the whole state, read again, says what the server has.
        public var lost = false
        /// That state couldn't be read, or has another value: nobody knows if it was saved.
        public var unsure = false
    }

    /// Picked here. True: send it now. False: one is on its way, and this one follows it.
    public mutating func pick(_ key: String, _ value: JSON, own: Bool? = nil) -> Bool {
        guard var going = picks[key] else {
            doubts[key] = nil
            picks[key] = Pick(wanted: value, sending: value, wantedOwn: own, own: own)
            return true
        }
        going.wanted = value
        going.wantedOwn = own
        if value == going.sending { going.own = own }
        picks[key] = going
        return false
    }

    /// One of them is on its way, or nobody knows how it ended: the same one, picked again, is sent again.
    public func going(_ key: String) -> Bool { picks[key] != nil || doubts[key]?.told == false }

    /// What goes with the one picked, on this phone only.
    public func own(_ key: String) -> Bool? { picks[key]?.wantedOwn }

    /// What to show, over what the server said.
    public func shown(_ key: String, _ said: JSON?) -> JSON? {
        if let doubt = doubts[key], !doubt.told { return doubt.value }
        return picks[key]?.wanted ?? said
    }

    /// The server said the value of one of them. Whichever it is: a change overtaken by a later one
    /// from another device may come only as the later one, and what is said last is what the server has.
    public mutating func heard(_ key: String) {
        doubts[key]?.told = true
        picks[key]?.told = true
        picks[key]?.doubted = false
    }

    /// The whole state was read: it may be from before what is on its way, until that landed.
    public mutating func reread(_ key: String, _ said: JSON) {
        doubts[key]?.told = true
        guard let going = picks[key] else { return }
        let told = going.landed || going.sending == said
        picks[key]?.told = told
        picks[key]?.doubted = !told
    }

    /// The whole state was read, with these. One it leaves out is off, as a pause that ended.
    public mutating func opened(_ said: [String: JSON]) {
        reads += 1
        for key in Set(picks.keys).union(doubts.keys) { reread(key, said[key] ?? .bool(false)) }
    }

    /// After the whole state was asked for again: whether to say that nobody knows if the one lost was saved.
    /// Not when the server has it (`said`), nor when another one was picked since.
    public mutating func unsure(_ key: String, _ said: JSON?) -> Bool {
        guard let doubt = doubts[key] else { return false }
        guard doubt.told else { return true }
        doubts[key] = nil
        return (said ?? .bool(false)) != doubt.value
    }

    /// The server took what is on its way. True: only the whole state, read again, says what it has now.
    public mutating func landed(_ key: String) -> Bool {
        picks[key]?.landed = true
        return picks[key]?.doubted == true
    }

    /// The write on its way ended. `answered`: false when the line went before the server's word. It may
    /// have taken it, so what goes with it here is kept: it only shows with a value that the server has.
    public mutating func ended(_ key: String, accepted: Bool, answered: Bool = true) -> Ended {
        guard var going = picks[key] else { return Ended() }
        var end = Ended(keep: accepted && !going.told ? going.sending : nil, own: accepted || !answered ? going.own : nil)
        if going.wanted == going.sending {
            picks[key] = nil
            end.lost = !accepted && !answered
            end.failed = !accepted && answered
            if end.lost { doubts[key] = Doubt(value: going.sending, told: going.told) }
        } else {
            going = Pick(wanted: going.wanted, sending: going.wanted, wantedOwn: going.wantedOwn, own: going.wantedOwn)
            picks[key] = going
            end.next = going.sending
        }
        return end
    }
}

/// The preferences as this phone has them: what the server said, and over it what was picked here.
public struct Preferences: Sendable {
    /// What the server said last.
    public private(set) var settings = Settings()
    private var picks = Picks()
    /// Goes up when the access ends: a write asked for under an older one changes nothing.
    public private(set) var access = 0
    public init() {}

    public var theme: String { if case .string(let s)? = picks.shown("theme", .string(settings.theme)) { s } else { "system" } }
    public var language: String? { if case .string(let s)? = picks.shown("language", settings.raw["language"]) { s } else { nil } }
    /// No agent starts to work, for the whole installation.
    public var paused: Bool { picks.shown("paused", settings.raw["paused"]) == .bool(true) }

    /// The account's theme, as this phone draws it. `black`: how dark it was so far.
    public func look(black: Bool) -> Look { Look(theme: theme, black: picks.own("theme") ?? black) }

    /// This look asks for a write: another theme, or one after a write still on its way.
    func asks(_ look: Look) -> Bool { look.theme != theme || picks.going("theme") }

    /// The whole state was read.
    public mutating func opened(_ said: Settings) {
        settings = said
        picks.opened(said.raw)
    }
    /// How many whole states were read under this access.
    var reads: Int { picks.reads }

    /// After a write without an answer, and the whole state asked for again: whether to say that nobody knows if it was saved.
    mutating func unsure(_ key: String) -> Bool { picks.unsure(key, settings.raw[key]) }

    /// The person's own changed, here or on another device.
    public mutating func heard(_ said: Settings) {
        for key in said.raw.keys { picks.heard(key) }
        settings = said.after(settings)
    }

    /// Someone paused the installation, or let it go on.
    public mutating func heard(paused: Bool) {
        picks.heard("paused")
        settings = settings.having("paused", .bool(paused))
    }

    /// The company's picture changed. nil: taken off.
    public mutating func heard(workspacePicture: String?) {
        settings = settings.having("workspacePicture", workspacePicture.map(JSON.string) ?? .null)
    }

    /// Picked here. True: send it now. False: one is on its way, and this one follows it.
    public mutating func pick(_ key: String, _ value: JSON, own: Bool? = nil) -> Bool { picks.pick(key, value, own: own) }

    /// The server took what is on its way. True: only the whole state, read again, says what it has now.
    public mutating func landed(_ key: String, under access: Int) -> Bool { access == self.access && picks.landed(key) }

    /// The write on its way ended. Nil: the access it was asked under ended before it, and nothing changes.
    public mutating func ended(_ key: String, accepted: Bool, answered: Bool = true, under access: Int) -> Picks.Ended? {
        guard access == self.access else { return nil }
        let end = picks.ended(key, accepted: accepted, answered: answered)
        if let keep = end.keep { settings = settings.having(key, keep) }
        return end
    }

    /// The access ended: nothing of who was here stays.
    public mutating func left() {
        settings = Settings()
        picks = Picks()
        access += 1
    }
}

/// Who has the preferences of a person and writes them to the server: the Store.
@MainActor public protocol PreferenceKeeper: AnyObject {
    var preferences: Preferences { get set }
    /// Waits for the whole state, when it is on its way.
    func reread() async
    /// The whole state again, as it is from now on.
    func reload() async
}

extension PreferenceKeeper {
    /// A preference picked here: it shows at once, the last pick stays, and one refused gives way to
    /// what was there. One without an answer stays in view until the server says what it has.
    /// `ended`: each write that ended, with what the server said against it, or "" when it didn't
    /// answer, and once more when nobody knows how it ended. Nothing is told of a write whose access
    /// ended before it.
    public func choose(
        _ key: String, _ value: JSON, own: Bool? = nil,
        write: @MainActor (JSON) async throws -> Void, ended: @MainActor (Picks.Ended, String?) -> Void
    ) async {
        let access = preferences.access
        var next: JSON? = preferences.pick(key, value, own: own) ? value : nil
        while let sending = next {
            var refused: String?
            do { try await write(sending) } catch {
                if case Link.Failure.refused(let why, _) = error { refused = why } else { refused = "" }
            }
            // A state asked for before this answer may be from before the change.
            await reread()
            if refused == nil, preferences.landed(key, under: access) { await reload() }
            guard let end = preferences.ended(key, accepted: refused == nil, answered: refused != "", under: access) else { return }
            ended(end, refused)
            next = end.next
            guard end.lost else { continue }
            await reload()
            guard access == preferences.access else { return }
            if preferences.unsure(key) { ended(Picks.Ended(unsure: true), nil) }
        }
    }

    /// A change of the profile. Without an answer it may have been saved: the whole state, read again,
    /// says so (`has`), and else nobody knows.
    public func change(_ write: @MainActor () async throws -> Void, has: @MainActor () -> Bool) async -> ProfileWrite {
        let access = preferences.access
        do {
            try await write()
            return .saved
        } catch Link.Failure.refused(let why, _) { return .refused(why) } catch {}
        guard access == preferences.access else { return .left }
        await reread() // it may be from before the change
        let reads = preferences.reads
        await reload()
        guard access == preferences.access else { return .left }
        return preferences.reads > reads && has() ? .saved : .unsure
    }

    /// Light, dark, or as the phone, on every device. How dark is this phone's, kept with the theme it came with.
    public func choose(
        _ look: Look, keepBlack: @MainActor (Bool) -> Void,
        write: @MainActor (JSON) async throws -> Void, ended: @MainActor (Picks.Ended, String?) -> Void
    ) async {
        guard preferences.asks(look) else {
            if let black = look.black { keepBlack(black) }
            return
        }
        await choose("theme", .string(look.theme), own: look.black, write: write) { end, refused in
            if let black = end.own { keepBlack(black) }
            ended(end, refused)
        }
    }
}

/// How a change of the profile ended. `left`: the access it was asked under ended before it.
public enum ProfileWrite: Equatable, Sendable { case saved, refused(String), unsure, left }

/// What a person changes of their own profile: only what is sent.
public struct ProfileChange: Sendable {
    var name: String?
    var about: String?
    var picture: String??
    public init(name: String, about: String? = nil) { self.name = name; self.about = about }
    /// Nil takes it off.
    public init(picture: String?) { self.picture = .some(picture) }

    /// All that was sent is what the server has now: saved, though no answer said so.
    public func saved(in me: Person?) -> Bool {
        guard let me else { return false }
        return (name.map(Self.asServerKeeps) ?? me.name) == me.name && (about ?? me.about) == me.about && (picture ?? me.picture) == me.picture
    }

    /// A name as the server keeps it (src/shared/names.ts): what it has may not be what was typed.
    private static func asServerKeeps(_ name: String) -> String {
        let seen = name.precomposedStringWithCompatibilityMapping.unicodeScalars.filter { !invisible($0) }
        return seen.split(whereSeparator: \.properties.isWhitespace).map { String($0) }.joined(separator: " ")
    }

    private static func invisible(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.properties.generalCategory {
        case .format, .control: return true
        default: break
        }
        switch scalar.value {
        case 0x034F, 0x17B4...0x17B5, 0x180B...0x180F, 0xFE00...0xFE0F, 0x115F, 0x1160, 0x2800, 0x3164, 0xFFA0: return true
        default: return false
        }
    }
}

/// What a field with a limit takes. A text saved when more fitted stays whole until the person changes
/// it, and only gets shorter: what doesn't fit is what they add.
public func limited(_ before: String, _ now: String, max: Int, saved: String) -> String {
    if now == saved || now.count <= Swift.max(max, before.count) { return now }
    return before.count < max ? String(now.prefix(max)) : before
}

public enum Look: String, Sendable {
    case system, light, dark, oled

    /// The account's theme as this phone draws it: `black` is the phone's own choice of dark.
    public init(theme: String, black: Bool) {
        self = theme == "dark" ? (black ? .oled : .dark) : theme == "light" ? .light : .system
    }

    /// What the account keeps of it…
    public var theme: String { self == .oled ? Look.dark.rawValue : rawValue }
    /// …and what only this phone does: how dark, when it is dark.
    public var black: Bool? { self == .oled ? true : self == .dark ? false : nil }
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

    /// The first agent of all is still to be made, and it is this person who makes it. `agents`: there
    /// is one here now, maybe made on another device since the server said this.
    public func lacksAgent(agents: Bool) -> Bool { agentId == nil && !agents }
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
    public static func plan(joined: Bool, named: Bool, setup: FirstSetup?, agents: Bool, arrival: Arrival?) -> [OpeningStep] {
        var steps: [OpeningStep] = joined ? [.deal] : [.found, .deal]
        if !named { steps.append(.you) }
        if let setup, setup.lacksAgent(agents: agents), !setup.later { steps.append(.firstAgent) }
        if arrival != nil { steps.append(.team) }
        return steps
    }

    /// Where the opening goes from here, past an agent that is no longer missing. Nil: out of its steps.
    public static func goes(_ steps: [OpeningStep], from: Int, by: Int, lacksAgent: Bool) -> Int? {
        var to = from + by
        while steps.indices.contains(to), steps[to] == .firstAgent, !lacksAgent { to += by }
        return steps.indices.contains(to) ? to : nil
    }

    public enum Tells: Sendable { case endArrival, putOffFirstSetup }

    /// What the server has to know of a step left: `later` is the first agent's "Depois".
    public func leaves(later: Bool, lacksAgent: Bool) -> Tells? {
        switch self {
        case .team: .endArrival
        case .firstAgent where later && lacksAgent: .putOffFirstSetup
        default: nil
        }
    }
}
