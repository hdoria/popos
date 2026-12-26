import Foundation

// Inviting someone (src/server/postgres-people.ts): who may, what an invite carries, and the invites
// no one used yet. The server decides again on every call; this is what the screens offer.
// The code of an invite is only in the answer that made it (NewInvite): never in the list, a log or this phone.

public enum InviteRole: String, Sendable { case member, admin }

/// How much of each field the server's page takes (PeopleRoles.tsx).
public enum InviteLimits {
    /// How long a copied link stays on the clipboard: enough to paste it in a message, and not for any app opened later to read it.
    public static let copied = TimeInterval(copiedMinutes * 60)
    public static let copiedMinutes = 10
    public static let name = 60
    public static let about = 200
    public static let email = 254
}

/// What this person may do about invites (src/shared/people-view.ts), from `myAccess`.
public struct InviteRights: Decodable, Equatable, Sendable {
    public let role: String // owner | admin | member
    public let permissions: [String]
    public private(set) var limited = false // what they see is cut down (Person.limited): they make no invite

    enum K: String, CodingKey { case role, permissions }
    public init(from d: Decoder) throws {
        let c = try d.container(keyedBy: K.self)
        role = try c.decode(String.self, forKey: .role)
        permissions = c.value(.permissions, [])
    }

    public init(role: String, permissions: [String] = []) {
        self.role = role
        self.permissions = permissions
    }

    public func within(_ limited: Bool) -> InviteRights {
        var r = self
        r.limited = limited
        return r
    }

    /// Sees the open invites.
    public var reads: Bool { permissions.contains("invite_members") }
    /// Makes one, or another link for one.
    public var issues: Bool { reads && !limited }
    /// Says what a member's invite lets them see.
    public var scopes: Bool { role == "owner" || role == "admin" }
    /// The roles they may invite to: an administrator's is the owner's alone.
    public var roles: [InviteRole] { role == "owner" ? [.member, .admin] : [.member] }
    /// Could still make this one: when they can't, the server takes it back (inviteRefusal, src/core/postgres/administration.ts).
    public func keeps(_ s: InviteSummary) -> Bool { issues && roles.contains(s.role) && (scopes || s.sees != .picked) }
    /// May take this one back.
    public func handles(_ i: OpenInvite) -> Bool { reads && roles.contains(i.role) }
    public func renews(_ i: OpenInvite) -> Bool { issues && handles(i) && i.canRenew }
}

/// The email with an invite: on its way, taken by the mail server, or not known to be.
public enum InviteMail: String, Sendable { case waiting, sent, failed }

/// What an invite says, to check before its link goes.
public struct InviteSummary: Equatable, Sendable {
    public enum Sees: Sendable { case all, picked }

    public let role: InviteRole
    public let about: String
    public let sees: Sees? // what was chosen for them to see; nil when it wasn't asked
    public let teams: [String] // the names of the teams they come in with
}

/// An invite no one used or took back yet (PendingInvite, src/shared/administration.ts).
public struct OpenInvite: Decodable, Identifiable, Equatable, Sendable {
    public let id: String
    public let role: InviteRole
    public let name: String?
    public let email: String?
    public let mail: InviteMail? // nil when this server wasn't asked to email it
    public let about: String
    public let createdBy: String
    public let createdAt: Double
    public let expiresAt: Double
    public let expired: Bool
    public let teams: [String] // the names of the teams it puts whoever accepts it in
    public let canRenew: Bool

    enum K: String, CodingKey { case id, role, name, email, mail, about, createdBy, createdAt, expiresAt, expired, teams, canRenew }
    public init(from d: Decoder) throws {
        let c = try d.container(keyedBy: K.self)
        id = try c.decode(String.self, forKey: .id)
        role = c.value(.role, "") == "admin" ? .admin : .member
        name = c.maybe(.name)
        email = c.maybe(.email)
        mail = InviteMail(rawValue: c.value(.mail, ""))
        about = c.value(.about, "")
        createdBy = c.value(.createdBy, "")
        createdAt = c.value(.createdAt, 0)
        expiresAt = c.value(.expiresAt, 0)
        expired = c.value(.expired, false)
        teams = c.value(.teams, [])
        canRenew = c.value(.canRenew, true)
    }

    /// What tells it from the others: whom it is for, or nil when it says nothing of them.
    public var whom: String? { [name ?? "", about, email ?? ""].map(\.trimmed).first { !$0.isEmpty } }

    public var summary: InviteSummary { InviteSummary(role: role, about: about.trimmed, sees: nil, teams: teams) }
}

/// An invite just made or renewed: the only time its code comes.
public struct NewInvite: Decodable, Sendable, CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    public let id: String? // what the list calls it; nil from a server that doesn't say
    public let code: String
    public let mail: InviteMail?

    enum K: String, CodingKey { case id, code, mail }
    public init(from d: Decoder) throws {
        let c = try d.container(keyedBy: K.self)
        id = c.maybe(.id)
        code = try c.decode(String.self, forKey: .code)
        mail = InviteMail(rawValue: c.value(.mail, ""))
    }

    // Never the code, in a log.
    public var description: String { "NewInvite" }
    public var debugDescription: String { description }
    public var customMirror: Mirror { Mirror(self, children: ["mail": mail as Any]) }
}

/// A team an invite can put someone in (src/shared/teams.ts TeamView).
public struct InviteTeam: Decodable, Identifiable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let right: String // what the reader may do there: edit | people | read
    public let gives: Bool // its people see something because of it

    enum K: String, CodingKey { case id, name, right, agents, channels }
    public init(from d: Decoder) throws {
        let c = try d.container(keyedBy: K.self)
        id = try c.decode(String.self, forKey: .id)
        name = c.value(.name, "")
        right = c.value(.right, "read")
        gives = !(c.value(.agents, []) as [String]).isEmpty || !(c.value(.channels, []) as [String]).isEmpty
    }

    /// The reader may add people to it.
    public var offered: Bool { right == "edit" || right == "people" }
}

/// What a member can be given one by one: released agents and channels open to the whole team; and the teams on offer.
public struct InviteChoices: Sendable {
    public let agents: [Agent]
    public let channels: [Conversation]
    public let teams: [InviteTeam]

    public init(agents: [Agent], conversations: [Conversation], teams: [InviteTeam]) {
        self.teams = teams
        self.agents = agents.filter { $0.isTeam && $0.raw["testing"] != .bool(true) }
        channels = conversations.filter { $0.isChannel && !$0.closed && !$0.pair && !$0.archived }
    }
}

/// An invite being written.
public struct InviteDraft: Equatable, Sendable {
    public var role = InviteRole.member
    public var name = ""
    public var about = ""
    public var email = ""
    public var seesAll = false // every agent and open channel, instead of the ones picked
    public var agents: [String] = []
    public var channels: [String] = []
    public var teams: [String] = []

    public init() {}

    public mutating func flip(_ kind: WritableKeyPath<InviteDraft, [String]>, _ id: String) {
        if let i = self[keyPath: kind].firstIndex(of: id) { self[keyPath: kind].remove(at: i) } else { self[keyPath: kind].append(id) }
    }

    public var dirty: Bool {
        role != .member || seesAll || [name, about, email].contains { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } || !(agents + channels + teams).isEmpty
    }

    /// Something picked is no longer there to give: to look at again, never dropped in silence.
    public func stale(_ here: InviteChoices) -> Bool {
        guard role == .member, !seesAll else { return false }
        return agents.contains { id in !here.agents.contains { $0.id == id } } || channels.contains { id in !here.channels.contains { $0.id == id } }
    }

    /// What the person sees is said: by whoever may, of a member.
    public func asksAccess(_ rights: InviteRights) -> Bool { role == .member && rights.scopes }

    public func summary(_ rights: InviteRights, teams offered: [InviteTeam]) -> InviteSummary {
        InviteSummary(role: role, about: about.trimmed, sees: asksAccess(rights) ? (seesAll ? .all : .picked) : nil,
                      teams: role == .member ? offered.filter { teams.contains($0.id) }.map(\.name) : [])
    }

    /// What goes up. The access always does when it is asked: without it, the invite would open everything.
    public func params(_ rights: InviteRights) -> [String: JSON] {
        var p: [String: JSON] = ["role": .string(role.rawValue)]
        for (key, text) in ["name": name, "about": about, "email": email] {
            let v = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !v.isEmpty { p[key] = .string(v) }
        }
        guard role == .member else { return p }
        func ids(_ list: [String]) -> JSON { .array(list.map(JSON.string)) }
        if asksAccess(rights) {
            p["access"] = .object(["mode": .string(seesAll ? "all" : "picked"), "sectors": .array([]), "agents": ids(seesAll ? [] : agents), "channels": ids(seesAll ? [] : channels)])
        }
        if !teams.isEmpty { p["teams"] = ids(teams) }
        return p
    }
}

/// The link of an invite, as the page makes it (store.ts inviteLink), or nil when the join (Pairing) wouldn't read it.
public func inviteLink(origin: URL, code: String) -> URL? {
    guard var c = URLComponents(url: origin, resolvingAgainstBaseURL: false) else { return nil }
    c.path = "/"
    c.queryItems = [URLQueryItem(name: "invite", value: code)]
    guard let link = c.url, Pairing.parse(link.absoluteString)?.invite == code else { return nil }
    return link
}
