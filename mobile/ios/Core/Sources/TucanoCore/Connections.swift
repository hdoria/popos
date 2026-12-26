import Foundation

// The outside services connected here (Linear, Notion…), as the page shows and changes them
// (docs/postgres-connectors.md): what the server says of each, what to say of it, and what is sent to
// connect one. Nothing here keeps a key: what is typed goes up and never comes back.

/// How a service signs in: with nothing, with a token, or at its own page. `unknown`: a word of a newer server's
/// that this app hasn't met; it says so of that service, and the others go on.
public enum ConnectionAuth: String, Sendable { case oauth, token, none, unknown }
/// What one agent may do with a service.
public enum ConnectionLevel: String, Codable, CaseIterable, Sendable { case none, read, write }

public struct Connection: Decodable, Identifiable, Equatable, Sendable {
    public enum State: String, Sendable { case ready, review, signin, unreadable, unknown } // as in ConnectionAuth
    /// What to say of it. `nowSignsIn`: it was connected with no sign-in and now wants one, so there is
    /// none to do again. `blocked`: the team's list of destinations keeps every agent away from it;
    /// `renewalBlocked`: only from where its sign-in is renewed, so it works until then.
    public enum Status: Sendable { case ready, review, signin, unreadable, nowSignsIn, blocked, renewalBlocked, unknown }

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
        auth = ConnectionAuth(rawValue: try c.decode(String.self, forKey: .auth)) ?? .unknown
        state = State(rawValue: try c.decode(String.self, forKey: .state)) ?? .unknown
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
        // It asks to connect again, and how isn't known here.
        if auth == .unknown, state == .signin || state == .unreadable { return .unknown }
        switch state {
        case .ready: return .ready
        case .review: return .review
        case .signin: return auth == .none ? .nowSignsIn : .signin
        case .unreadable: return .unreadable
        case .unknown: return .unknown
        }
    }

    /// With no sign-in there is none to do again, and one that can't be read can't be checked.
    public var reconnects: Bool { auth != .none && auth != .unknown }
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

/// What is under way with the services, or with the AI accounts: one read at a time, and one change at a time to each
/// thing. It starts over with each session and each time the right to them is lost: an answer to something older is
/// let go, and holds nothing back.
public struct ConnectionWork: Sendable {
    public private(set) var session = 0
    private var reads = Reread()
    private var changing: Set<String> = []
    public init() {}

    public mutating func forget() {
        session += 1
        reads = Reread()
        changing = []
    }

    /// Asks for a read. False: one is on its way, and another follows it.
    public mutating func read() -> Bool { reads.ask() }
    /// The read asked for in that session ended: whether to ask for another now. Nil: it is an older one's.
    public mutating func ended(in session: Int) -> Bool? { session == self.session ? reads.ended().again : nil }

    public func isChanging(_ key: String) -> Bool { changing.contains(key) }
    /// False: it is being changed already.
    public mutating func change(_ key: String) -> Bool { changing.insert(key).inserted }
    /// The change begun in that session ended. False: it is an older one's.
    public mutating func changed(_ key: String, in session: Int) -> Bool {
        guard session == self.session else { return false }
        changing.remove(key)
        return true
    }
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

    /// The fields of a service: by its address, a token when that is how it signs in; connecting again asks only for the token.
    public func fields(_ typed: [String: String] = [:]) -> [ServiceField] {
        switch self {
        case .address: return typed["auth"] == ConnectionAuth.token.rawValue ? [ServiceField(id: "token", secret: true)] : []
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

/// A sign-in the form waits for: the service's page, its name on the server, and when it was asked for.
public struct WaitedSignIn: Equatable, Sendable {
    public let page: String
    public let signIn: String
    public let since: Date

    /// `over`: nothing more comes of it, and it has to start again; with the server's words, or nil when its time passed.
    public enum Wait: Equatable, Sendable { case waiting, connected, over(String?) }

    /// How long the server keeps a sign-in (docs/postgres-connectors.md).
    private static let kept: TimeInterval = 10 * 60

    public func wait(now: Date, signedIn: [String], refused: RefusedSignIn?) -> Wait {
        if signedIn.contains(signIn) { return .connected }
        // The page carries the state its way back will have: another sign-in's end says nothing of this one.
        let state = formQuery(page)?["state"] ?? ""
        if let refused, !state.isEmpty, refused.state == state { return .over(refused.why) }
        return now.timeIntervalSince(since) >= Self.kept ? .over(nil) : .waiting
    }
}

/// One the server refused to finish, by the state it came back with.
public struct RefusedSignIn: Equatable, Sendable {
    public let state: String
    public let why: String
    public init(state: String, why: String) { self.state = state; self.why = why }
}

/// The form that connects a service, from the first field to the wait for its page. A key is in it only until it goes up.
public struct ServiceForm: Equatable, Sendable {
    public let target: ServiceTarget?
    public var typed: [String: String] = [:]
    /// The company's own app is asked for. Kept by the server from the first time, so signing in again asks only if it is refused.
    public private(set) var asksApp: Bool
    public private(set) var missingApp = false
    public private(set) var waited: WaitedSignIn?

    public init(_ target: ServiceTarget?) {
        self.target = target
        if case .service(let s)? = target { asksApp = s.app != nil } else { asksApp = false }
    }

    public mutating func answered(_ out: ConnectOutcome, now: Date) {
        if out == .needsApp { missingApp = asksApp; asksApp = true; return }
        typed = [:]
        missingApp = false
        if case .page(let page, let id) = out { waited = WaitedSignIn(page: page, signIn: id, since: now) }
    }
}

/// An address's query, written as a form ("+" is a space): the first of each name.
private func formQuery(_ address: String) -> [String: String]? {
    guard var c = URLComponents(string: address) else { return nil }
    c.percentEncodedQuery = c.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%20")
    return Dictionary((c.queryItems ?? []).map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { first, _ in first })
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
        guard Self.claims(link), let query = formQuery(link.trimmingCharacters(in: .whitespacesAndNewlines)) else { return nil }
        func value(_ name: String) -> String { query[name] ?? "" }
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

/// When Home reads a link from outside. `after`: once what is on the screen closes, or the pairing under way ends.
/// During a pairing, one more code is let go, because it would be refused as used; a service's way back is kept.
public enum LinkTurn: Sendable {
    case now, after, never

    public init(_ link: String, pairing: Bool, covered: Bool) {
        if pairing { self = SignInReturn.claims(link) ? .after : .never } else { self = covered ? .after : .now }
    }
}

/// How it ended. `signedOut`: this phone's key works no more, so nothing was connected. `inDoubt`: no answer that
/// says so, and the list is who knows.
public enum SignInEnd: Equatable, Sendable {
    case connected(String), refused(String), signedOut, inDoubt

    init(status: Int, body: Data) {
        if status == 401 { self = .signedOut; return }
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

    /// What the company's own app has to be known by, in the words of its provider's guide.
    public static func fields(_ guide: OwnAppGuide?) -> [ServiceField] {
        [
            ServiceField(id: Typed.appId, label: guide?.idLabel ?? "Client ID", placeholder: guide?.idPlaceholder ?? ""),
            ServiceField(id: Typed.appSecret, label: guide?.secretLabel ?? "Client Secret", placeholder: guide?.secretPlaceholder ?? "",
                         hint: guide.flatMap { $0.notes.isEmpty ? nil : $0.notes.joined(separator: "\n\n") }, secret: true),
        ]
    }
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
