import Foundation

// The outside services connected here (Linear, Notion…), as the page shows and changes them
// (docs/postgres-connectors.md): what the server says of each, what to say of it, and what is sent to
// connect one. Nothing here keeps a key: what is typed goes up and never comes back.

/// How a service signs in: with nothing, with a token, or at its own page.
public enum ConnectionAuth: String, Codable, CaseIterable, Sendable { case oauth, token, none }
/// What one agent may do with a service.
public enum ConnectionLevel: String, Codable, CaseIterable, Sendable { case none, read, write }

public struct Connection: Decodable, Identifiable, Equatable, Sendable {
    public enum State: String, Decodable, Sendable { case ready, review, signin, unreadable }
    /// What to say of it. `nowSignsIn`: it was connected with no sign-in and now wants one, so there is
    /// none to do again. `blocked`: the team's list of destinations keeps every agent away from it;
    /// `renewalBlocked`: only from where its sign-in is renewed, so it works until then.
    public enum Status: Sendable { case ready, review, signin, unreadable, nowSignsIn, blocked, renewalBlocked }

    public let id: String
    public let name: String
    public let origin: String
    public let catalog: String? // its id in the catalog; nil for one connected by its address
    public let auth: ConnectionAuth
    public let state: State
    public let checkedAt: Double
    public let reads: Int // tools that only read
    public let writes: Int // and those that change things
    public let leftOut: Int
    public let blocked: [String]? // the places it needs that the team's list of destinations keeps out
    private let access: [String: ConnectionLevel] // by agent

    private struct Access: Decodable { let agentId: String; let level: String }
    private enum Key: CodingKey { case id, name, origin, catalog, auth, state, checkedAt, reads, writes, leftOut, blocked, access }

    public init(from d: Decoder) throws {
        let c = try d.container(keyedBy: Key.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        origin = try c.decode(String.self, forKey: .origin)
        auth = try c.decode(ConnectionAuth.self, forKey: .auth)
        state = try c.decode(State.self, forKey: .state)
        catalog = c.maybe(.catalog)
        checkedAt = c.value(.checkedAt, 0)
        reads = Int(c.value(.reads, 0.0))
        writes = Int(c.value(.writes, 0.0))
        leftOut = Int(c.value(.leftOut, 0.0))
        blocked = c.maybe(.blocked)
        access = Dictionary(c.value(.access, [Access]()).compactMap { a in ConnectionLevel(rawValue: a.level).map { (a.agentId, $0) } }, uniquingKeysWith: { $1 })
    }

    /// One that the list doesn't name has no access.
    public func level(of agent: String) -> ConnectionLevel { access[agent] ?? .none }

    /// Where it is: its name and its port, without the rest of its address.
    public var place: String { origin.components(separatedBy: "://").last?.components(separatedBy: "/").first ?? origin }

    public var status: Status {
        if state == .ready, let blocked { return blocked.contains(place) ? .blocked : .renewalBlocked }
        switch state {
        case .ready: return .ready
        case .review: return .review
        case .signin: return auth == .none ? .nowSignsIn : .signin
        case .unreadable: return .unreadable
        }
    }

    /// With no sign-in there is none to do again, and one that can't be read can't be checked.
    public var reconnects: Bool { auth != .none }
    public var checks: Bool { state != .unreadable }
}

/// The answer to `connections`: the services, where a sign-in comes back to, and the sign-ins that ended.
/// One without the list is refused: read as an empty one, it would say that nothing is connected.
public struct Connections: Decodable, Equatable, Sendable {
    public let list: [Connection]
    public let callback: String
    public let signedIn: [String]

    private enum Key: CodingKey { case connections, callback, signedIn }
    public init(from d: Decoder) throws {
        let c = try d.container(keyedBy: Key.self)
        list = try c.decode([Connection].self, forKey: .connections)
        callback = c.value(.callback, "")
        signedIn = c.value(.signedIn, [])
    }

    public func find(_ id: String) -> Connection? { list.first { $0.id == id } }
}

/// One of a service's tools.
public struct ConnectionTool: Decodable, Identifiable, Equatable, Sendable {
    public let name: String
    public let description: String
    public let reads: Bool
    public var id: String { name }

    private enum Key: CodingKey { case name, description, reads }
    public init(from d: Decoder) throws {
        let c = try d.container(keyedBy: Key.self)
        name = try c.decode(String.self, forKey: .name)
        description = c.value(.description, "")
        reads = c.value(.reads, false)
    }
}

// MARK: connecting

/// Something asked before connecting. `label`: nil when only the app has words for it (a token).
public struct ServiceField: Decodable, Identifiable, Equatable, Sendable {
    public let id: String
    public let label: String?
    public let placeholder: String
    public let hint: String?
    public let secret: Bool

    init(id: String, label: String? = nil, placeholder: String = "", hint: String? = nil, secret: Bool = false) {
        self.id = id; self.label = label; self.placeholder = placeholder; self.hint = hint; self.secret = secret
    }
}

/// The names of what was typed, by field. The values live in the form and go with it.
public enum Typed {
    public static let appId = "app.id"
    public static let appSecret = "app.secret"
}

/// What the form connects: a service of the catalog, one by its address, or again one that is there.
public enum ServiceTarget: Equatable, Sendable {
    case service(CatalogService)
    case address
    case again(Connection, CatalogService?)

    /// The fields of a service (the address has its own): connecting again asks only for the token.
    public var fields: [ServiceField] {
        switch self {
        case .address: return []
        case .service(let s): return s.fields
        case .again(let c, let s):
            guard c.auth == .token else { return [] }
            let known = (s?.fields ?? []).filter { $0.id == "token" }
            return known.isEmpty ? [ServiceField(id: "token", secret: true)] : known
        }
    }

    /// The parameters of `connectService`, or of `reconnectService` for one that is there.
    public func params(_ typed: [String: String]) -> [String: JSON] {
        func value(_ id: String) -> JSON { .string(typed[id] ?? "") }
        let clientId = (typed[Typed.appId] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let clientSecret = (typed[Typed.appSecret] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        var p: [String: JSON] = [:]
        if !clientId.isEmpty {
            var app: [String: JSON] = ["clientId": .string(clientId)]
            if !clientSecret.isEmpty { app["clientSecret"] = .string(clientSecret) }
            p["app"] = .object(app)
        }
        switch self {
        case .service(let s):
            p["catalog"] = .string(s.id)
            p["values"] = .object(Dictionary(s.fields.map { ($0.id, value($0.id)) }, uniquingKeysWith: { $1 }))
        case .address:
            let auth = typed["auth"].flatMap(ConnectionAuth.init(rawValue:)) ?? .oauth
            p["url"] = value("url")
            p["name"] = value("name")
            p["auth"] = .string(auth.rawValue)
            if auth == .token { p["token"] = value("token") }
        case .again(let c, _):
            p["id"] = .string(c.id)
            if c.auth == .token { p["token"] = value("token") }
        }
        return p
    }
}

/// Connected; or the service's page to sign in at, and this sign-in's name on the server; or it needs the company's own app.
public enum ConnectOutcome: Decodable, Equatable, Sendable {
    case connected
    case page(String, signIn: String)
    case needsApp

    private enum Key: CodingKey { case id, page, signIn, needsApp }
    public init(from d: Decoder) throws {
        let c = try d.container(keyedBy: Key.self)
        if c.value(.needsApp, false) { self = .needsApp; return }
        if c.contains(.page) { self = .page(try c.decode(String.self, forKey: .page), signIn: try c.decode(String.self, forKey: .signIn)); return }
        _ = try c.decode(String.self, forKey: .id)
        self = .connected
    }
}

/// A service's sign-in page, when it may be opened: on https, with no user or password in it (the server's own
/// rule), and with nothing a browser would read as another place than the one shown.
public struct SignInPage: Equatable, Sendable {
    public let url: URL
    public let host: String

    public init?(_ page: String) {
        guard page.range(of: #"\A[hH][tT][tT][pP][sS]://[A-Za-z0-9.-]+(:[0-9]{1,5})?([/?#][!-\[\]-~]*)?\z"#, options: .regularExpression) != nil, let url = URL(string: page) else { return nil }
        self.url = url
        host = page.dropFirst("https://".count).prefix { !"/?#".contains($0) }.lowercased()
    }
}

// MARK: the way back from the service's page

/// Back from a service's page in a browser where nobody is signed in to the server: the page there hands the way
/// back to the app (src/shared/sign-in-return.ts), which finishes with the phone's own key. Any page can have the
/// system open such a link, so it is read strictly; and the server takes the state once, from who started it.
public struct SignInReturn: Equatable, Sendable {
    public let origin: URL
    public let code: String
    public let state: String
    public let iss: String?

    /// A link that says it is one, however it reads: Home answers for it, and never as a way to connect a phone.
    public static func claims(_ link: String) -> Bool {
        link.trimmingCharacters(in: .whitespacesAndNewlines).range(of: #"\A(?i)popos://sign-in-return([/?#]|\z)"#, options: .regularExpression) != nil
    }

    public init?(_ link: String) {
        guard Self.claims(link), var c = URLComponents(string: link.trimmingCharacters(in: .whitespacesAndNewlines)) else { return nil }
        // Written as a form: "+" is a space.
        c.percentEncodedQuery = c.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%20")
        func value(_ name: String) -> String { c.queryItems?.first { $0.name == name }?.value ?? "" }
        let address = value("url"), iss = value("iss")
        guard let parts = URLComponents(string: address), let origin = Pairing.origin(of: parts), origin.absoluteString == address else { return nil }
        code = value("code")
        state = value("state")
        guard !code.isEmpty, !state.isEmpty, code.utf16.count <= 4096, state.utf16.count <= 512, iss.utf16.count <= 2048 else { return nil }
        self.origin = origin
        self.iss = iss.isEmpty ? nil : iss
    }

    /// Started on the server at that address, which is the only one that can finish it.
    public func isOf(_ server: URL) -> Bool { URLComponents(url: server, resolvingAgainstBaseURL: false).flatMap(Pairing.origin(of:)) == origin }

    /// What is asked of the server, under its own address.
    var path: String {
        let q = [("code", code), ("state", state)] + (iss.map { [("iss", $0)] } ?? [])
        return "connectors/callback?" + q.map { "\($0)=\(encoded($1))" }.joined(separator: "&")
    }
}

/// How it ended. `inDoubt`: no answer that says so, and the list is who knows.
public enum SignInEnd: Equatable, Sendable {
    case connected(String), refused(String), inDoubt

    init(status: Int, body: Data) {
        let o = try? JSONDecoder().decode(JSON.self, from: body)
        if status == 200, let name = o?["name"]?.text { self = .connected(name) }
        else if status == 400, let why = o?["error"]?.text { self = .refused(why) }
        else { self = .inDoubt }
    }
}

extension Link {
    /// Finishes a service's sign-in that came back by the browser, with this phone's key. Only on the server it was
    /// started on; the server trades the code with the service meanwhile, and the code goes in no error of ours.
    public func finishSignIn(_ back: SignInReturn, language: String) async -> SignInEnd {
        guard let req = finishing(back, language: language), let (data, response) = try? await session.data(for: req) else { return .inDoubt }
        return SignInEnd(status: (response as? HTTPURLResponse)?.statusCode ?? 0, body: data)
    }

    static func finishing(_ back: SignInReturn, at origin: URL, token: String, language: String) -> URLRequest? {
        guard back.isOf(origin), let url = URL(string: back.path, relativeTo: origin.appendingPathComponent(""))?.absoluteURL else { return nil }
        var req = URLRequest(url: url, timeoutInterval: 60)
        req.setValue("tucano=\(token)", forHTTPHeaderField: "Cookie")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(language, forHTTPHeaderField: "Accept-Language")
        return req
    }
}

private func encoded(_ s: String) -> String {
    let plain = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
    return s.addingPercentEncoding(withAllowedCharacters: plain) ?? ""
}

// MARK: the catalog

/// One service that can be connected, as the page offers it.
public struct CatalogService: Decodable, Identifiable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let category: String
    public let about: String
    public let fields: [ServiceField]
    public let app: String? // signs in with an app the company makes there: whose guide says how
    public let warning: String? // said before connecting: its data goes through someone else's servers
    public let note: String? // or how its first use goes
}

/// How to make the company's own app at a service that signs in no app it hasn't met.
public struct OwnAppGuide: Decodable, Equatable, Sendable {
    public struct Step: Decodable, Equatable, Sendable {
        public let text: String
        public let link: String?
        public let linkText: String?
    }
    public let title: String
    public let lead: String
    public internal(set) var steps: [Step]
    public let idLabel: String
    public let idPlaceholder: String
    public let secretLabel: String
    public let secretPlaceholder: String
    public let notes: [String]
}

/// The services the page offers (src/shared/connector-catalog.ts), which the app carries in
/// `connector-catalog.json`: the server sends none.
public struct ServiceCatalog: Decodable, Equatable, Sendable {
    public enum Language: String, Sendable { case pt, en }
    public struct Category: Decodable, Identifiable, Equatable, Sendable { public let id: String; public let name: String }

    public let services: [CatalogService]
    public let categories: [Category]
    private let guides: [String: OwnAppGuide]

    public init() { services = []; categories = []; guides = [:] }
    public init(_ data: Data, language: Language) throws {
        guard let words = try JSONDecoder().decode([String: ServiceCatalog].self, from: data)[language.rawValue] else { throw CocoaError(.coderValueNotFound) }
        self = words
    }

    public func entry(_ id: String?) -> CatalogService? { services.first { $0.id == id } }

    /// "lin" finds Linear by its name; "deploy" finds Vercel by what it does.
    public func search(_ query: String) -> [CatalogService] {
        let words = folded(query).split(whereSeparator: \.isWhitespace)
        guard !words.isEmpty else { return services }
        return services.filter { s in
            let all = folded("\(s.name) \(s.about) \(categories.first { $0.id == s.category }?.name ?? "")")
            return words.allSatisfy { all.contains($0) }
        }
    }

    private func folded(_ s: String) -> String { s.folding(options: [.diacriticInsensitive, .caseInsensitive], locale: nil) }

    /// Where the bundled guides have the server's return address (test/mobile-connector-catalog.test.ts).
    private static let returnAddress = "RETURNADDRESS"

    /// How to make the company's own app at that provider, with the address its sign-in comes back to.
    public func guide(_ provider: String?, callback: String) -> OwnAppGuide? {
        guard let provider, var g = guides[provider] else { return nil }
        g.steps = g.steps.map { s in
            OwnAppGuide.Step(
                text: s.text.replacingOccurrences(of: Self.returnAddress, with: callback),
                link: s.link?.replacingOccurrences(of: Self.returnAddress, with: encoded(callback)),
                linkText: s.linkText
            )
        }
        return g
    }
}
