import Foundation
import Testing
@testable import TucanoCore

/// Inviting someone (src/server/postgres-people.ts), as the page does it (PeopleRoles.tsx).
@Suite("Inviting someone")
struct InvitesTests {
    private let code = "AbCdEfGhIjKlMnOpQrStUv"
    private func decode<T: Decodable>(_ json: String, as: T.Type = T.self) throws -> T { try JSONDecoder().decode(T.self, from: Data(json.utf8)) }
    private func invite(role: String = "member", _ extra: String = "") throws -> OpenInvite {
        try decode(#"{"id":"h1","role":"\#(role)","about":"","createdBy":"p1","createdAt":1,"expiresAt":2,"expired":false\#(extra)}"#)
    }

    @Test("only the owner invites an administrator, and handles an invite made for one")
    func roles() throws {
        let owner = try decode(#"{"id":"p1","role":"owner","roles":[],"permissions":["invite_members"]}"#, as: InviteRights.self)
        let admin = try decode(#"{"id":"p2","role":"admin","roles":[],"permissions":["invite_members"]}"#, as: InviteRights.self)
        #expect(owner.roles == [.member, .admin])
        #expect(admin.roles == [.member])
        let forAdmin = try invite(role: "admin")
        #expect(owner.handles(forAdmin) && owner.renews(forAdmin))
        #expect(!admin.handles(forAdmin) && !admin.renews(forAdmin))
        let forMember = try invite()
        #expect(admin.handles(forMember) && admin.renews(forMember))
    }

    @Test("a member invites only with the permission, and never while what they see is cut down")
    func members() throws {
        let plain = InviteRights(role: "member", permissions: ["post"])
        let inviter = InviteRights(role: "member", permissions: ["invite_members"])
        let limited = inviter.within(true)
        let i = try invite()
        #expect(!plain.reads && !plain.issues)
        #expect(inviter.reads && inviter.issues && !inviter.scopes)
        #expect(limited.reads && !limited.issues && !limited.renews(i) && limited.handles(i))
    }

    @Test("an invite the reader can't renew says so")
    func cannotRenew() throws {
        #expect(!InviteRights(role: "owner", permissions: ["invite_members"]).renews(try invite(#","canRenew":false"#)))
    }

    @Test("the open invites come as the server lists them, and one it can't read is refused")
    func list() throws {
        let i = try decode(#"{"id":"h1","role":"member","name":"Júlia","email":"julia@example.com","mail":"failed","teams":["Vendas"],"about":"","createdBy":"p1","createdAt":1,"expiresAt":2,"expired":true}"#, as: OpenInvite.self)
        #expect(i.name == "Júlia" && i.email == "julia@example.com" && i.mail == .failed && i.teams == ["Vendas"] && i.expired && i.canRenew)
        let bare = try invite()
        #expect(bare.name == nil && bare.email == nil && bare.mail == nil && bare.teams.isEmpty)
        #expect(try invite(#","mail":"other""#).mail == nil)
        #expect(throws: (any Error).self) { try decode(#"[{"role":"member"}]"#, as: [OpenInvite].self) }
    }

    @Test("what goes up is only what was filled in, and a member's access always goes with whoever may set it")
    func params() {
        let none: [String: JSON] = ["mode": .string("picked"), "sectors": .array([]), "agents": .array([]), "channels": .array([])]
        #expect(InviteDraft().params(InviteRights(role: "owner")) == ["role": .string("member"), "access": .object(none)])
        var full = InviteDraft()
        full.name = " Júlia "; full.about = " financeiro "; full.email = " j@example.com "
        full.seesAll = true; full.agents = ["a1"]; full.teams = ["t1"]
        #expect(full.params(InviteRights(role: "owner")) == [
            "role": .string("member"), "name": .string("Júlia"), "about": .string("financeiro"), "email": .string("j@example.com"),
            "access": .object(["mode": .string("all"), "sectors": .array([]), "agents": .array([]), "channels": .array([])]),
            "teams": .array([.string("t1")]),
        ])
        var picked = InviteDraft()
        picked.agents = ["a1"]; picked.channels = ["c1"]
        var both = none
        both["agents"] = .array([.string("a1")]); both["channels"] = .array([.string("c1")])
        #expect(picked.params(InviteRights(role: "owner"))["access"] == .object(both))
        #expect(picked.params(InviteRights(role: "member")) == ["role": .string("member")])
    }

    @Test("an administrator's invite carries no access and no team: they see everything")
    func adminParams() {
        var d = InviteDraft()
        d.role = .admin; d.agents = ["a1"]; d.teams = ["t1"]
        #expect(d.params(InviteRights(role: "owner")) == ["role": .string("admin")])
    }

    @Test("a choice that is gone holds the invite instead of being dropped")
    func stale() throws {
        var d = InviteDraft()
        d.flip(\.agents, "a1"); d.flip(\.channels, "c1")
        #expect(d.agents == ["a1"] && d.channels == ["c1"])
        let channel = try decode(#"{"id":"c1"}"#, as: Conversation.self)
        #expect(!d.stale(InviteChoices(agents: [Agent(id: "a1", name: "Ana")], conversations: [channel], teams: [])))
        let gone = InviteChoices(agents: [Agent(id: "a1", name: "Ana")], conversations: [], teams: [])
        #expect(d.stale(gone))
        var all = d; all.seesAll = true
        #expect(!all.stale(gone))
        var admin = d; admin.role = .admin
        #expect(!admin.stale(gone))
        d.flip(\.agents, "a1")
        #expect(d.agents.isEmpty)
    }

    @Test("only released agents and open channels can be given")
    func choices() throws {
        let agents = try decode(#"[{"id":"a1","name":"A"},{"id":"a2","name":"B","testing":true},{"id":"a3","name":"C","archived":true},{"id":"a4","name":"D","kind":"tuca"}]"#, as: [Agent].self)
        let channels = try decode(#"[{"id":"c1","kind":"channel"},{"id":"c2","kind":"channel","people":["p1"]},{"id":"c3","kind":"channel","pair":true},{"id":"c4","kind":"channel","archived":true},{"id":"c5","kind":"dm"}]"#, as: [Conversation].self)
        let c = InviteChoices(agents: agents, conversations: channels, teams: [])
        #expect(c.agents.map(\.id) == ["a1"])
        #expect(c.channels.map(\.id) == ["c1"])
    }

    @Test("only the teams this person may add people to are offered")
    func teams() throws {
        let teams = try decode(#"[{"id":"t1","name":"Vendas","right":"edit","agents":["a1"],"channels":[]},{"id":"t2","name":"Suporte","right":"people","agents":[],"channels":[]},{"id":"t3","name":"RH","right":"read"}]"#, as: [InviteTeam].self)
        #expect(teams.filter(\.offered).map(\.id) == ["t1", "t2"])
        #expect(teams.map(\.gives) == [true, false, false])
    }

    @Test("an invite is called by its name, or else by what tells it from the others")
    func whom() throws {
        func whom(_ fields: String) throws -> String? { try decode("{\"id\":\"h1\"\(fields)}", as: OpenInvite.self).whom }
        #expect(try whom(#","name":" Júlia ","about":"financeiro","email":"j@example.com""#) == "Júlia")
        #expect(try whom(#","name":" ","about":" financeiro ","email":"j@example.com""#) == "financeiro")
        #expect(try whom(#","email":"j@example.com""#) == "j@example.com")
        #expect(try whom("") == nil)
    }

    @Test("the summary says the access that was asked, and only a member's teams")
    func summary() throws {
        let teams = try decode(#"[{"id":"t1","name":"Vendas","right":"edit"},{"id":"t2","name":"Suporte","right":"edit"}]"#, as: [InviteTeam].self)
        let owner = InviteRights(role: "owner")
        var d = InviteDraft()
        d.about = " financeiro "; d.teams = ["t2"]
        #expect(d.summary(owner, teams: teams) == InviteSummary(role: .member, about: "financeiro", sees: .picked, teams: ["Suporte"]))
        #expect(d.summary(InviteRights(role: "member"), teams: teams).sees == nil)
        d.seesAll = true
        #expect(d.summary(owner, teams: teams).sees == .all)
        d.role = .admin
        #expect(d.summary(owner, teams: teams) == InviteSummary(role: .admin, about: "financeiro", sees: nil, teams: []))
    }

    @Test("the link is the page's, and opens the join")
    func link() throws {
        let origin = try #require(URL(string: "https://ana.example.com"))
        let link = try #require(inviteLink(origin: origin, code: code))
        #expect(link.absoluteString == "https://ana.example.com/?invite=\(code)")
        let p = Pairing.parse("Entre por aqui\n\(link.absoluteString)")
        #expect(p?.invite == code && p?.origin == origin)
        #expect(inviteLink(origin: origin, code: "short") == nil)
    }

    @Test("a new invite never shows its code in a log")
    func noCodeInLogs() throws {
        let made = try decode(#"{"id":"h2","code":"\#(code)","expiresAt":9,"mail":"waiting"}"#, as: NewInvite.self)
        #expect(made.code == code && made.mail == .waiting)
        #expect(!"\(made)".contains(code) && !String(reflecting: made).contains(code))
        var dumped = ""
        dump(made, to: &dumped)
        #expect(!dumped.contains(code))
        #expect(throws: (any Error).self) { try decode(#"{"id":"h2"}"#, as: NewInvite.self) }
    }

    @Test("news of the invites come down the stream")
    func event() {
        guard case .event(.invites)? = Incoming.parse(event: "message", data: #"{"event":{"type":"invites"}}"#) else { Issue.record("invites"); return }
    }

    @Test("a person whose view is cut down reads so, an admin never")
    func limited() throws {
        let access = #""access":{"mode":"picked","sectors":[],"agents":[],"channels":[]}"#
        #expect(try decode(#"{"id":"p","role":"member",\#(access)}"#, as: Person.self).limited)
        #expect(!(try decode(#"{"id":"p","role":"admin",\#(access)}"#, as: Person.self).limited))
        #expect(!(try decode(#"{"id":"p","role":"member"}"#, as: Person.self).limited))
    }

    @Test("anything written or chosen is something to lose") func dirty() {
        #expect(!InviteDraft().dirty)
        let changes: [(inout InviteDraft) -> Void] = [
            { $0.name = "J" }, { $0.about = "x" }, { $0.email = "j" }, { $0.agents = ["a1"] }, { $0.channels = ["c1"] }, { $0.teams = ["t1"] },
            { $0.seesAll = true }, { $0.role = .admin },
        ]
        for (n, change) in changes.enumerated() {
            var d = InviteDraft()
            change(&d)
            #expect(d.dirty, "change \(n)")
        }
    }

    @Test("the form asks what a member sees of whoever may say it, and of no one else") func asks() {
        let rights = ["owner", "admin", "member"].map { InviteRights(role: $0, permissions: ["invite_members"]) }
        #expect(rights.map { InviteDraft().asksAccess($0) } == [true, true, false])
        var admin = InviteDraft()
        admin.role = .admin
        #expect(!admin.asksAccess(rights[0]))
    }
}
