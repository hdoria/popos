import Foundation

// The accounts agents answer through, as the page shows and changes them (docs/adr/0012): the
// subscriptions people signed in to, the providers' keys, and the model that answers by default. What
// the server says of each, and what may be done with it. Nothing here is a credential.

/// The providers a subscription may be of, by the names people know.
public enum PlanProvider: String, Decodable, CaseIterable, Identifiable, Sendable {
    case anthropic, openai, xai
    public var id: Self { self }

    /// The plan's name, the program's that runs on the server, and the company's.
    public var plan: String { switch self { case .anthropic: "Claude"; case .openai: "ChatGPT"; case .xai: "Grok" } }
    public var program: String { switch self { case .anthropic: "Claude Code"; case .openai: "Codex"; case .xai: "Grok Build" } }
    public var company: String { switch self { case .anthropic: "Anthropic"; case .openai: "OpenAI"; case .xai: "xAI" } }

    /// A company's account: whoever runs its workspace may set how Claude Code runs here too.
    public func ofCompany(_ plan: String?) -> Bool { self == .anthropic && (plan == "team" || plan == "enterprise") }
}

/// Those that answer by a key, as the page offers them (test/mobile-ai-catalog.test.ts holds the list to the server's).
/// xAI answers through a subscription alone.
let KEY_PROVIDERS = ["openai", "anthropic", "gemini", "openrouter", "deepseek", "moonshot", "zai", "minimax"]

/// What the server takes for a name, and for the code of a sign-in page.
public let ACCOUNT_NAME = 40
public let SIGN_IN_CODE = 2048

public struct Subscription: Decodable, Identifiable, Equatable, Sendable {
    public enum State: String, Decodable, Sendable { case ready, limited, signedOut = "signed-out" }
    /// Whom it answers now. nobody: its person's access here is suspended.
    public enum Answers: String, Decodable, Sendable { case owner, everyone, nobody }
    public enum Audience: String, CaseIterable, Sendable { case owner, everyone }
    public enum Status: Sendable { case signingIn, paused, ready, limited, signedOut }
    /// What to say under it. onlyOwner, onlyAdmin: who can sign in to it again, when the reader can't.
    public enum Hint: Equatable, Sendable { case nobody, signIn, onlyOwner, onlyAdmin, limited(until: Double?) }
    public enum Choice: Sendable { case hidden, fixed, pick }
    public struct Usage: Equatable, Sendable {
        public enum Window: Sendable { case session, week }
        public let window: Window
        public let percent: Int
        public let resetsAt: Double
    }
    private struct Used: Decodable, Equatable { let utilization: Double; let resetsAt: Double }
    private struct Windows: Decodable {
        let fiveHour: Used?
        let sevenDay: Used?
        enum Key: CodingKey { case fiveHour, sevenDay }
        init(from d: Decoder) throws {
            let c = try d.container(keyedBy: Key.self)
            fiveHour = c.maybe(.fiveHour)
            sevenDay = c.maybe(.sevenDay)
        }
    }

    public let id: String
    public let provider: PlanProvider
    public let name: String
    public let state: State
    public let mine: Bool // the reader's own
    public let owner: String // and whose it is
    public let answers: Answers
    public let signingIn: Bool
    public let until: Double? // when a limited one renews, if the program said
    public let plan: String?
    public let signedInAt: Double?
    public let agents: Int // that chose it themselves
    private let fiveHour: Used?
    private let sevenDay: Used?

    private enum Key: CodingKey { case id, provider, name, state, mine, owner, answers, signingIn, until, plan, usage, signedInAt, agents }

    public init(from d: Decoder) throws {
        let c = try d.container(keyedBy: Key.self)
        id = try c.decode(String.self, forKey: .id)
        provider = try c.decode(PlanProvider.self, forKey: .provider)
        name = try c.decode(String.self, forKey: .name)
        state = try c.decode(State.self, forKey: .state)
        answers = try c.decode(Answers.self, forKey: .answers)
        mine = c.value(.mine, false)
        owner = c.value(.owner, "")
        signingIn = c.value(.signingIn, false)
        until = c.maybe(.until)
        plan = c.maybe(.plan)
        signedInAt = c.maybe(.signedInAt)
        agents = Int(c.value(.agents, 0.0))
        let usage: Windows? = c.maybe(.usage)
        fiveHour = usage?.fiveHour
        sevenDay = usage?.sevenDay
    }

    // `runs`: whoever reads runs the installation.

    public var status: Status {
        if signingIn { return .signingIn }
        if answers == .nobody { return .paused }
        switch state {
        case .ready: return .ready
        case .limited: return .limited
        case .signedOut: return .signedOut
        }
    }

    public func hint(runs: Bool) -> Hint? {
        if answers == .nobody { return .nobody }
        switch state {
        case .ready: return nil
        case .limited: return .limited(until: until)
        case .signedOut: return !runs ? .onlyAdmin : mine ? .signIn : .onlyOwner
        }
    }

    public func signsInAgain(runs: Bool) -> Bool { runs && mine && state == .signedOut }

    /// Whether whom it answers can be chosen. Anyone who reaches it can bring it back to its person; only that person opens it to everyone.
    public func audience(runs: Bool) -> Choice {
        if answers == .nobody { return .hidden }
        return answers == .owner && !(mine && runs) ? .fixed : .pick
    }

    /// What was used of its limits. A window that renewed since the last answer says nothing.
    public func usage(at now: Double) -> [Usage] {
        [(Usage.Window.session, fiveHour), (.week, sevenDay)].compactMap { window, used in
            guard let used, used.resetsAt > now else { return nil }
            return Usage(window: window, percent: Int((used.utilization * 100).rounded()), resetsAt: used.resetsAt)
        }
    }
}

/// A provider answering by a key: the one saved here, or the server's own.
public struct ProviderKey: Decodable, Identifiable, Equatable, Sendable {
    public enum Source: String, Decodable, Sendable { case settings, server }
    public enum State: String, Decodable, Sendable { case ready, review, unreadable }
    public let provider: String
    public let source: Source
    public let state: State
    public let last4: String?
    public let checkedAt: Double?
    public let agents: Int
    public var id: String { provider }

    private enum Key: CodingKey { case provider, source, state, last4, checkedAt, agents }
    public init(from d: Decoder) throws {
        let c = try d.container(keyedBy: Key.self)
        provider = try c.decode(String.self, forKey: .provider)
        source = try c.decode(Source.self, forKey: .source)
        state = try c.decode(State.self, forKey: .state)
        last4 = c.maybe(.last4)
        checkedAt = c.maybe(.checkedAt)
        agents = Int(c.value(.agents, 0.0))
    }
}

/// Whose accounts someone reaches: everyone's, for who runs the installation, or only those they once signed in to.
public enum AiReach: Sendable { case installation, own }

/// What is connected here. An answer without its lists is refused: read as empty ones, it would say that nothing is.
public struct AiHere: Equatable, Sendable {
    /// What is wrong with the default. keyStopped is a provider's; the others are of a subscription, with whose it is.
    public enum DefaultNote: Equatable, Sendable { case missing, keyStopped, stopped, stoppedOther(String), nobody(String), onlyYou, onlyOne(String) }

    public let reach: AiReach
    public let accounts: [Subscription]
    public let keys: [ProviderKey]
    public let standard: AiChoice? // what an agent with no choice of its own uses
    public let serverModel: String? // the model of the server's own settings, when it has a key there

    public let leftOut: Int // how many of them this app couldn't read
    private let taken: [String] // the providers with a key, those it couldn't read too

    /// The ones this app can read. A newer server may have one of a kind, or in a state, that it doesn't know.
    private static func readable<T: Decodable>(_ json: JSON?, _: T.Type) throws -> (all: [JSON], read: [T]) {
        let all = try (json ?? .null).decode([JSON].self)
        return (all, all.compactMap { try? $0.decode(T.self) })
    }

    /// The answer to `aiSettings`.
    public init(installation json: JSON) throws {
        reach = .installation
        let (a, k) = (try Self.readable(json["accounts"], Subscription.self), try Self.readable(json["connections"], ProviderKey.self))
        accounts = a.read
        keys = k.read
        leftOut = a.all.count - a.read.count + k.all.count - k.read.count
        taken = k.all.compactMap { $0["provider"]?.text }
        standard = AiChoice(json["default"])
        serverModel = json["serverModel"]?.text
    }

    /// The answer to `myAiAccounts`.
    public init(own json: JSON) throws {
        reach = .own
        let a = try Self.readable(json, Subscription.self)
        accounts = a.read
        leftOut = a.all.count - a.read.count
        taken = []
        keys = []
        standard = nil
        serverModel = nil
    }

    public func find(_ id: String?) -> Subscription? { accounts.first { $0.id == id } }

    /// Whether there is a default model to choose, or one chosen.
    public var choosesDefault: Bool { !keys.isEmpty || standard != nil || accounts.contains { $0.signedInAt != nil } }

    /// The providers a key may be typed for, that have none yet.
    public var keysLeft: [String] { KEY_PROVIDERS.filter { !taken.contains($0) } }

    /// Removing this provider's key leaves the server's own.
    public func leavesServerKey(_ provider: String) -> Bool { provider == "openai" && serverModel != nil }

    /// What the default may be. A subscription never signed in to answers nothing, so it isn't here. The server's own model has no value.
    public func defaultPicks(_ catalog: AiCatalog) -> [AiEntry] {
        let signedIn = accounts.filter { $0.signedInAt != nil }.map {
            AiOptions.Account(id: $0.id, name: $0.name, provider: $0.provider.rawValue, answers: $0.answers.rawValue, mine: $0.mine, signedOut: $0.state == .signedOut)
        }
        return AiOptions(providers: keys.map(\.provider), accounts: signedIn, standard: standard).entries(catalog, now: standard).filter { $0.value != nil || serverModel != nil }
    }

    public var defaultNote: DefaultNote? {
        if standard == nil && serverModel == nil { return .missing }
        guard let account = standard?.account else {
            let provider = standard?.provider ?? "openai"
            let key = keys.first { $0.provider == provider }
            // Of one this app couldn't read, there is nothing to say.
            if key == nil && taken.contains(provider) { return nil }
            return key?.state == .ready ? nil : .keyStopped
        }
        guard let a = find(account) else { return leftOut > 0 ? nil : .stopped }
        if a.state == .signedOut { return a.mine ? .stopped : .stoppedOther(a.owner) }
        switch a.answers {
        case .nobody: return .nobody(a.owner)
        case .everyone: return nil
        case .owner: return a.mine ? .onlyYou : .onlyOne(a.owner)
        }
    }
}

/// The names to try for a new account, in order: someone else's may hold one. The server counts as JavaScript does.
public func automaticNames(_ base: String) -> [String] {
    var name = base
    while name.utf16.count > ACCOUNT_NAME - 2 { name.removeLast() }
    name = name.trimmingCharacters(in: .whitespacesAndNewlines)
    return [name] + (2...9).map { "\(name) \($0)" }
}
