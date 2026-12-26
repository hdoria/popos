import Foundation

/// Which provider and model answer, through one of the team's subscriptions (`account`) or the provider's key.
public struct AiChoice: Hashable, Sendable {
    public let provider: String
    public let model: String
    public let account: String?

    public init(provider: String, model: String, account: String? = nil) { self.provider = provider; self.model = model; self.account = account }

    public init?(_ json: JSON?) {
        guard case .string(let provider)? = json?["provider"], case .string(let model)? = json?["model"] else { return nil }
        self.init(provider: provider, model: model, account: json?["account"]?.text)
    }

    public var json: JSON {
        var o: [String: JSON] = ["provider": .string(provider), "model": .string(model)]
        if let account { o["account"] = .string(account) }
        return .object(o)
    }
}

/// The models of each provider, with its key and through a subscription: the server's own list
/// (src/shared/ai-providers.ts), which the app carries in `ai-catalog.json`.
public struct AiCatalog: Sendable {
    public struct Model: Decodable, Equatable, Sendable { public let id: String; public let name: String; public let efforts: [String] }
    public struct Provider: Decodable, Sendable { public let name: String; public let key: [Model]; public let account: [Model] }

    public let providers: [String: Provider]

    public init(_ providers: [String: Provider] = [:]) { self.providers = providers }
    public init(_ data: Data) throws { providers = try JSONDecoder().decode([String: Provider].self, from: data) }

    public func model(_ c: AiChoice?) -> Model? {
        guard let c, let p = providers[c.provider] else { return nil }
        return (c.account == nil ? p.key : p.account).first { $0.id == c.model }
    }

    /// A model's name from its id alone, as the use of the month says it; one this app doesn't know keeps its id.
    public func name(of id: String) -> String {
        for p in providers.values { if let known = (p.key + p.account).first(where: { $0.id == id }) { return known.name } }
        return id.components(separatedBy: ":").last ?? id
    }
}

/// One line of the model's picker. `value` is nil for the installation's default.
public struct AiEntry: Identifiable, Equatable, Sendable {
    public let value: AiChoice?
    public let name: String
    public let from: String // whose it is: the subscription's name, or the provider's
    public let gone: Bool // what the agent uses now, and is no longer connected here
    public var id: AiChoice? { value }

    init(value: AiChoice?, name: String, from: String = "", gone: Bool = false) { self.value = value; self.name = name; self.from = from; self.gone = gone }
}

/// What is connected here for an agent to answer through (`aiOptions`): nothing of the keys.
public struct AiOptions: Decodable, Equatable, Sendable {
    public struct Account: Equatable, Sendable {
        public let id: String
        public let name: String
        public let provider: String
        public let answers: String // whom it answers: everyone, only its person (owner), or nobody
        public let mine: Bool
        public let signedOut: Bool
    }

    /// Why some or all of who talks to an agent gets no answer from what it uses, with the subscription's name.
    public enum Note: Equatable, Sendable { case gone, nobody(String), signedOut(String), onlyYou(String), onlyOne(String), unset }

    public let providers: [String]
    public let accounts: [Account]
    public let standard: AiChoice? // what an agent with no choice of its own uses; nil when nothing does

    public init() { self.init(providers: [], accounts: [], standard: nil) }
    init(providers: [String], accounts: [Account], standard: AiChoice?) { self.providers = providers; self.accounts = accounts; self.standard = standard }

    public init(from d: Decoder) throws {
        let json = try JSON(from: d)
        providers = (json["providers"]?.list ?? []).compactMap(\.text)
        accounts = (json["accounts"]?.list ?? []).compactMap { a in
            guard let id = a["id"]?.text, let provider = a["provider"]?.text else { return nil }
            return Account(id: id, name: a["name"]?.text ?? "", provider: provider, answers: a["answers"]?.text ?? "", mine: a["mine"] == .bool(true), signedOut: a["state"] == .string("signed-out"))
        }
        standard = AiChoice(json["default"])
    }

    private func connected(_ c: AiChoice) -> Bool {
        c.account == nil ? providers.contains(c.provider) : accounts.contains { $0.id == c.account }
    }

    /// What to say of the model chosen, as the page does; nil when it answers whoever talks to the agent.
    public func note(_ now: AiChoice?) -> Note? {
        if let now, !connected(now) { return .gone }
        guard let used = now ?? standard else { return offers(nil) ? .unset : nil }
        guard let a = accounts.first(where: { $0.id == used.account }) else { return nil }
        if a.answers == "nobody" { return .nobody(a.name) }
        if a.signedOut { return .signedOut(a.name) }
        if a.answers == "everyone" { return nil }
        return a.mine ? .onlyYou(a.name) : .onlyOne(a.name)
    }

    /// The picker's lines: the default, what the agent has now when it left, the subscriptions, then the providers.
    public func entries(_ catalog: AiCatalog, now: AiChoice?) -> [AiEntry] {
        let known = accounts.flatMap { a in
            (catalog.providers[a.provider]?.account ?? []).map { AiEntry(value: AiChoice(provider: a.provider, model: $0.id, account: a.id), name: $0.name, from: a.name) }
        } + providers.flatMap { id in
            catalog.providers[id].map { p in p.key.map { AiEntry(value: AiChoice(provider: id, model: $0.id), name: $0.name, from: p.name) } } ?? []
        }
        let first = AiEntry(value: nil, name: standard.map { catalog.model($0)?.name ?? $0.model } ?? "")
        guard let now, !known.contains(where: { $0.value == now }) else { return [first] + known }
        // A model newer than this app is still what the agent uses: it stays on the list.
        let kept = AiEntry(value: now, name: catalog.model(now)?.name ?? now.model, from: catalog.providers[now.provider]?.name ?? now.provider, gone: !connected(now))
        return [first, kept] + known
    }

    /// With nothing connected and nothing chosen there is nothing to pick from.
    public func offers(_ now: AiChoice?) -> Bool { !providers.isEmpty || !accounts.isEmpty || now != nil }

    /// How much of its thinking may be asked of the model in use; with fewer than two there is no choice.
    public func efforts(_ catalog: AiCatalog, now: AiChoice?) -> [String] { catalog.model(now ?? standard)?.efforts ?? [] }
}
