import Foundation
import Testing
@testable import TucanoCore

/// What the Store throws (Refusal): the server's no, or no answer at all.
struct No: CodedFailure { let offline: Bool; var code: String? = nil }

/// A server whose answers wait until the test gives them.
@MainActor final class InviteServer: InviteLine {
    struct Asked { let method: String; let params: [String: JSON] }
    private(set) var asked: [Asked] = []
    private var waiting: [Int: CheckedContinuation<JSON?, any Error>] = [:]

    func request(_ method: String, _ params: [String: JSON]) async throws -> JSON? {
        let n = asked.count
        asked.append(Asked(method: method, params: params))
        // A call the test didn't expect fails it, instead of holding it forever.
        let limit = Task { try await Task.sleep(for: .seconds(20)); answer(n, .failure(No(offline: false))) }
        defer { limit.cancel() }
        let said = try await withCheckedThrowingContinuation { waiting[n] = $0 }
        try Task.checkCancellation() // as the real line does
        return said
    }

    private func answer(_ n: Int, _ result: Result<JSON?, any Error>) { waiting.removeValue(forKey: n)?.resume(with: result) }

    var methods: [String] { asked.map(\.method) }

    /// The nth call (from 0), once it is made.
    func call(_ n: Int) async throws -> Asked {
        for _ in 0..<1000 where asked.count <= n { await Task.yield() }
        try #require(asked.count > n, "only asked: \(methods)")
        return asked[n]
    }

    func ok(_ n: Int, _ json: String) async throws {
        _ = try await call(n)
        answer(n, .success(try JSONDecoder().decode(JSON.self, from: Data(json.utf8))))
    }

    func fail(_ n: Int, offline: Bool, code: String? = nil) async throws {
        _ = try await call(n)
        answer(n, .failure(No(offline: offline, code: code)))
    }
}

/// Making, renewing and taking back invites, and the list of the ones open.
@MainActor @Suite("The desk where invites are made")
struct InviteDeskTests {
    private let code = "AbCdEfGhIjKlMnOpQrStUv"
    private let origin = URL(string: "https://ana.example.com")!
    private let owner = InviteRights(role: "owner", permissions: ["invite_members"])
    private let inviter = InviteRights(role: "member", permissions: ["invite_members"])
    private let here = InviteChoices(agents: [], conversations: [], teams: [])
    private var made: String { #"{"id":"h9","code":"\#(code)","expiresAt":9,"mail":"waiting"}"# }

    private func rows(_ ids: String...) -> String {
        "[" + ids.map { #"{"id":"\#($0)","role":"member","name":"Júlia","about":"","createdBy":"p1","createdAt":1,"expiresAt":2,"expired":false}"# }.joined(separator: ",") + "]"
    }

    private func opened(_ ids: String...) async throws -> (InviteServer, InviteDesk) {
        let server = InviteServer()
        let desk = InviteDesk(server, origin: origin)
        async let reading: Void = desk.read()
        try await server.ok(0, "[" + ids.map { String(rows($0).dropFirst().dropLast()) }.joined(separator: ",") + "]")
        await reading
        return (server, desk)
    }

    private func made(_ code: String) -> String { #"{"id":"h9","code":"\#(code)","expiresAt":9}"# }
    private func at(_ desk: InviteDesk, _ id: String) throws -> OpenInvite { try #require(desk.list?.first { $0.id == id }) }
    private func until(_ done: () -> Bool) async { for _ in 0..<1000 where !done() { await Task.yield() } }

    @Test("a member's invite says what they see, picked or not, and two taps send it once") func once() async throws {
        let server = InviteServer()
        let desk = InviteDesk(server, origin: origin)
        async let first = desk.make(InviteDraft(), opened: owner, now: owner, here: here)
        let asked = try await server.call(0)
        #expect(desk.sending)
        #expect(try await desk.make(InviteDraft(), opened: owner, now: owner, here: here) == nil)
        #expect(asked.method == "invitePerson")
        #expect(asked.params == ["role": .string("member"), "access": .object(["mode": .string("picked"), "sectors": .array([]), "agents": .array([]), "channels": .array([])])])
        try await server.ok(0, made)
        let invite = try #require(try await first)
        #expect(invite.link.absoluteString == "https://ana.example.com/?invite=\(code)" && invite.mail == .waiting)
        // Made: this desk's form is over, whatever is tapped before it closes.
        #expect(try await desk.make(InviteDraft(), opened: owner, now: owner, here: here) == nil)
        try await server.ok(1, "[]")
        #expect(server.methods == ["invitePerson", "openInvites"])
    }

    @Test("nothing goes up while the choices or the rights are not the ones on screen") func blocked() async throws {
        let server = InviteServer()
        let desk = InviteDesk(server, origin: origin)
        var gone = InviteDraft()
        gone.agents = ["a2"]
        #expect(desk.blocked(gone, opened: owner, now: owner, here: here) == .choices)
        for now in [nil, InviteRights(role: "admin", permissions: ["invite_members"]), InviteRights(role: "owner"), owner.within(true)] {
            #expect(desk.blocked(InviteDraft(), opened: owner, now: now, here: here) == .rights)
        }
        #expect(desk.blocked(InviteDraft(), opened: owner, now: owner, here: here) == nil)
        // Opened by a member, who says no access: as an administrator now, that would open everything.
        #expect(try await desk.make(InviteDraft(), opened: inviter, now: owner, here: here) == nil)
        #expect(try await desk.make(gone, opened: owner, now: owner, here: here) == nil)
        #expect(server.methods.isEmpty)
    }

    @Test("the server's no lets the person try again") func refused() async throws {
        let server = InviteServer()
        let desk = InviteDesk(server, origin: origin)
        let first = Task { try await desk.make(InviteDraft(), opened: owner, now: owner, here: here) }
        try await server.fail(0, offline: false)
        await #expect(throws: No.self) { _ = try await first.value }
        #expect(!desk.sending && !desk.unsure)
        let again = Task { try await desk.make(InviteDraft(), opened: owner, now: owner, here: here) }
        try await server.ok(1, made)
        #expect(try await again.value != nil)
        try await server.ok(2, "[]")
        #expect(server.methods == ["invitePerson", "invitePerson", "openInvites"])
    }

    @Test("after an answer that never came, or can't be read, the invite may be there: the list first, and the person says to go on", arguments: [true, false])
    func unsure(lost: Bool) async throws {
        let server = InviteServer()
        let desk = InviteDesk(server, origin: origin)
        let first = Task { try await desk.make(InviteDraft(), opened: owner, now: owner, here: here) }
        if lost { try await server.fail(0, offline: true) } else { try await server.ok(0, #"{"id":"h9"}"#) }
        try await server.ok(1, rows("h9"))
        #expect(try await first.value == nil)
        #expect(server.methods == ["invitePerson", "openInvites"])
        #expect(desk.unsure && !desk.sending && desk.list?.count == 1)
        #expect(try await desk.make(InviteDraft(), opened: owner, now: owner, here: here) == nil)
        #expect(server.methods.count == 2)
        desk.checked()
        let again = Task { try await desk.make(InviteDraft(), opened: owner, now: owner, here: here) }
        try await server.ok(2, made)
        #expect(try await again.value != nil)
        try await server.ok(3, "[]")
    }

    @Test("without the list there is nothing checked") func unchecked() async throws {
        let server = InviteServer()
        let desk = InviteDesk(server, origin: origin)
        let first = Task { try await desk.make(InviteDraft(), opened: owner, now: owner, here: here) }
        try await server.fail(0, offline: true)
        try await server.fail(1, offline: true)
        #expect(try await first.value == nil)
        desk.checked()
        #expect(desk.unsure && desk.lost)
    }

    @Test("an invite being renewed stays held through another one failing, until the list has its new id") func held() async throws {
        let (server, desk) = try await opened("A", "B")
        let (a, b) = (try at(desk, "A"), try at(desk, "B"))
        let renewing = Task { try await desk.renew(a) }
        #expect(try await server.call(1).method == "renewInvite")
        let canceling = Task { try await desk.revoke(b) }
        try await server.ok(2, rows("A", "B"))
        try await server.fail(3, offline: false)
        await #expect(throws: No.self) { try await canceling.value }
        // B failed, and the list was read again: B is free, A still on its way.
        try await server.ok(4, rows("A", "B"))
        await until { !desk.holds("B") }
        #expect(desk.holds("A") && !desk.holds("B"))
        try await desk.revoke(a)
        #expect(server.methods == ["openInvites", "renewInvite", "openInvites", "revokeInvite", "openInvites"])

        try await server.ok(1, made)
        #expect(try await renewing.value?.link.absoluteString.contains(code) == true)
        #expect(desk.holds("A")) // the row still has the id from before
        try await server.ok(5, rows("A2", "B"))
        await until { !desk.holds("A") }
        #expect(!desk.holds("A") && !desk.holds("A2"))
        let next = try at(desk, "A2")
        let last = Task { try await desk.revoke(next) }
        try await server.ok(6, rows("A2", "B"))
        #expect(try await server.call(7).params == ["id": .string("A2")])
        try await server.ok(7, "null")
        #expect(try await last.value == .done)
        try await server.ok(8, rows("B"))
    }

    @Test("a renewal with no answer holds the invite until a list from after it") func renewalLost() async throws {
        let (server, desk) = try await opened("A")
        let a = try at(desk, "A")
        let early = Task { await desk.read() } // asked before the answer is lost
        _ = try await server.call(1)
        let renewing = Task { try await desk.renew(a) }
        try await server.fail(2, offline: true)
        await #expect(throws: No.self) { _ = try await renewing.value }
        try await server.ok(1, rows("A"))
        _ = try await server.call(3)
        #expect(desk.holds("A"))
        try await server.ok(3, rows("A2")) // it had been made
        await early.value
        #expect(desk.list?.map(\.id) == ["A2"] && !desk.holds("A"))
    }

    @Test("a burst of news is one reading on its way and one more, and each ends with the last") func burst() async throws {
        let (server, desk) = try await opened("A")
        let all = (0..<3).map { _ in Task { await desk.read() } }
        _ = try await server.call(1)
        for _ in 0..<50 { await Task.yield() }
        #expect(server.methods.count == 2)
        try await server.ok(1, rows("A"))
        try await server.ok(2, rows("B"))
        for reading in all { await reading.value }
        #expect(desk.list?.map(\.id) == ["B"] && server.methods.count == 3)
    }

    @Test("a reading goes on when the screen that asked for it is gone") func gone() async throws {
        let (server, desk) = try await opened("A")
        let asker = Task { await desk.read() }
        _ = try await server.call(1)
        asker.cancel()
        try await server.ok(1, rows("B"))
        await asker.value
        #expect(desk.list?.map(\.id) == ["B"] && !desk.lost)
    }

    @Test("a list asked before the doubt settles nothing") func early() async throws {
        let (server, desk) = try await opened("A")
        let before = Task { await desk.read() }
        _ = try await server.call(1)
        let first = Task { try await desk.make(InviteDraft(), opened: owner, now: owner, here: here) }
        try await server.fail(2, offline: true)
        await until { desk.unsure }
        for _ in 0..<50 { await Task.yield() }
        try await server.ok(1, rows("A"))
        _ = try await server.call(3)
        desk.checked()
        #expect(desk.unsure && desk.sending)
        try await server.ok(3, rows("A", "h9"))
        #expect(try await first.value == nil)
        await before.value
        #expect(desk.unsure && !desk.sending && desk.list?.count == 2)
    }

    @Test("taking one back looks at the list, asks the server, and reads the list again") func revoke() async throws {
        let (server, desk) = try await opened("A")
        let a = try at(desk, "A")
        let work = Task { try await desk.revoke(a) }
        #expect(try await server.call(1).method == "openInvites")
        #expect(desk.holds("A"))
        try await server.ok(1, rows("A"))
        let asked = try await server.call(2)
        #expect(asked.method == "revokeInvite" && asked.params == ["id": .string("A")])
        try await server.ok(2, "null")
        #expect(try await work.value == .done)
        try await server.ok(3, "[]")
        await until { desk.list?.isEmpty == true }
        #expect(desk.list?.isEmpty == true)
    }

    @Test("taking back one that got another link somewhere else says so, and asks nothing") func replaced() async throws {
        let (server, desk) = try await opened("A")
        let a = try at(desk, "A")
        let work = Task { try await desk.revoke(a) }
        try await server.ok(1, rows("A2"))
        #expect(try await work.value == .gone)
        #expect(server.methods == ["openInvites", "openInvites"])
        #expect(desk.list?.map(\.id) == ["A2"] && !desk.holds("A"))
    }

    @Test("one that got another link between the look and the asking says so, with the list of now") func raced() async throws {
        let (server, desk) = try await opened("A")
        let a = try at(desk, "A")
        let work = Task { try await desk.revoke(a) }
        try await server.ok(1, rows("A"))
        try await server.fail(2, offline: false, code: "not-found")
        _ = try await server.call(3)
        #expect(desk.holds("A")) // the list on screen is still the one from before
        try await server.ok(3, rows("A2"))
        #expect(try await work.value == .gone)
        #expect(desk.list?.map(\.id) == ["A2"] && !desk.holds("A") && server.methods.count == 4)
    }

    @Test("refused for another reason, the person hears that reason") func otherNo() async throws {
        let (server, desk) = try await opened("A")
        let a = try at(desk, "A")
        let work = Task { try await desk.revoke(a) }
        try await server.ok(1, rows("A"))
        try await server.fail(2, offline: false, code: "not-allowed")
        await #expect(throws: No.self) { try await work.value }
        try await server.ok(3, rows("A"))
    }

    @Test("whoever cancelled it once is never told that nothing was cancelled") func twice() async throws {
        let (server, desk) = try await opened("A")
        let a = try at(desk, "A")
        let work = Task { try await desk.revoke(a) }
        _ = try await server.call(1)
        #expect(try await desk.revoke(a) == nil) // two taps
        try await server.ok(1, rows("A"))
        try await server.ok(2, "null")
        #expect(try await work.value == .done)
        try await server.ok(3, "[]")
        await until { desk.list?.isEmpty == true }
        #expect(try await desk.revoke(a) == .done) // a tap on what was still drawn
        #expect(server.methods == ["openInvites", "openInvites", "revokeInvite", "openInvites"])
    }

    @Test("cancelled again after a lost answer, and closed by then: no one says that nothing was cancelled", arguments: [true, false])
    func lostThenClosed(listed: Bool) async throws {
        let (server, desk) = try await opened("A")
        let a = try at(desk, "A")
        let first = Task { try await desk.revoke(a) }
        try await server.ok(1, rows("A"))
        try await server.fail(2, offline: true)
        await #expect(throws: No.self) { try await first.value }
        try await server.ok(3, rows("A")) // the server hadn't got to it yet
        await until { !desk.holds("A") }
        let again = Task { try await desk.revoke(a) }
        if listed {
            try await server.ok(4, "[]")
        } else {
            try await server.ok(4, rows("A"))
            try await server.fail(5, offline: false, code: "not-found")
            try await server.ok(6, "[]")
        }
        #expect(try await again.value == .closed)
    }

    @Test("without the list nothing is taken back, and the person hears why") func blind() async throws {
        let (server, desk) = try await opened("A")
        let a = try at(desk, "A")
        let work = Task { try await desk.revoke(a) }
        try await server.fail(1, offline: true)
        await #expect(throws: No.self) { try await work.value }
        #expect(server.methods == ["openInvites", "openInvites"])
        #expect(desk.lost && !desk.holds("A"))
    }

    @Test("each link waits its turn on screen, in the order they came") func turns() async throws {
        let (server, desk) = try await opened("A", "B")
        let (a, b) = (try at(desk, "A"), try at(desk, "B"))
        let first = Task { try await desk.renew(a) }
        _ = try await server.call(1)
        let second = Task { try await desk.renew(b) }
        let other = code.replacingOccurrences(of: "A", with: "B")
        try await server.ok(2, made(other))
        let late = try #require(try await second.value)
        try await server.ok(1, made(code))
        let early = try #require(try await first.value)
        #expect(desk.ready.map(\.id) == [late.id, early.id] && late.id != early.id)
        #expect(desk.ready.map { $0.link.absoluteString.hasSuffix(other) } == [true, false])
        desk.sent(late.id)
        desk.sent(late.id) // two taps close one, not the next unseen
        #expect(desk.ready.map(\.id) == [early.id])
        desk.sent(early.id)
        #expect(desk.ready.isEmpty)
        try await server.ok(3, rows("A2", "B2"))
    }

    /// Two links in line, for an administrator and a member, and which of them comes first.
    private func inLine(adminFirst: Bool) async throws -> (InviteDesk, [MadeInvite]) {
        let server = InviteServer()
        let desk = InviteDesk(server, origin: origin)
        desk.follow(owner)
        async let reading: Void = desk.read()
        try await server.ok(0, rows("A").replacingOccurrences(of: "member", with: adminFirst ? "admin" : "member").dropLast()
            + "," + rows("B").replacingOccurrences(of: "member", with: adminFirst ? "member" : "admin").dropFirst())
        await reading
        for (n, id) in ["A", "B"].enumerated() {
            let i = try at(desk, id)
            let work = Task { try await desk.renew(i) }
            try await server.ok(1 + 2 * n, made(code))
            _ = try await work.value
            try await server.ok(2 + 2 * n, #"[{"id":"B","role":"\#(adminFirst ? "member" : "admin")"}]"#)
            await until { !desk.holds(id) }
        }
        #expect(desk.ready.count == 2)
        return (desk, desk.ready)
    }

    @Test("the sheet closes when its link goes with the right to make it, and the next one comes after") func sheetTaken() async throws {
        let (desk, line) = try await inLine(adminFirst: true)
        #expect(desk.sheet(showing: nil)?.id == line[0].id)
        desk.follow(InviteRights(role: "admin", permissions: ["invite_members"]))
        #expect(desk.sheet(showing: line[0]) == nil)
        desk.sent(line[0].id) // as the sheet says when it is gone
        #expect(desk.sheet(showing: nil)?.id == line[1].id)
    }

    @Test("the sheet stays when the link that goes is the one after it") func sheetStays() async throws {
        let (desk, line) = try await inLine(adminFirst: false)
        desk.follow(InviteRights(role: "admin", permissions: ["invite_members"]))
        #expect(desk.sheet(showing: line[0])?.id == line[0].id)
        desk.sent(line[0].id)
        #expect(desk.sheet(showing: nil) == nil)
    }

    @Test("the sheet closed by the person brings the next link, and signed out none") func sheetClosed() async throws {
        let (desk, line) = try await inLine(adminFirst: false)
        desk.sent(line[0].id)
        #expect(desk.sheet(showing: nil)?.id == line[1].id)
        desk.close()
        #expect(desk.sheet(showing: line[1]) == nil && desk.sheet(showing: nil) == nil)
    }

    @Test("a link ready to send says whom it is for: the role, what they do, what they see and their teams") func summaries() async throws {
        let server = InviteServer()
        let desk = InviteDesk(server, origin: origin)
        let teams = try JSONDecoder().decode([InviteTeam].self, from: Data(#"[{"id":"t1","name":"Vendas","right":"edit"}]"#.utf8))
        var draft = InviteDraft()
        draft.about = " financeiro "; draft.teams = ["t1"]
        let filled = draft
        let making = Task { try await desk.make(filled, opened: owner, now: owner, here: InviteChoices(agents: [], conversations: [], teams: teams)) }
        try await server.ok(0, made)
        #expect(try await making.value?.summary == InviteSummary(role: .member, about: "financeiro", sees: .picked, teams: ["Vendas"]))
        try await server.ok(1, #"[{"id":"A","role":"member","about":"vendas","teams":["Suporte"]}]"#)
        await until { desk.list != nil }
        let a = try at(desk, "A")
        let renewing = Task { try await desk.renew(a) }
        try await server.ok(2, made)
        #expect(try await renewing.value?.summary == InviteSummary(role: .member, about: "vendas", sees: nil, teams: ["Suporte"]))
        try await server.ok(3, "[]")
    }

    @Test("a link just made says what the server kept: the names as it writes them, and the teams as they are called now") func kept() async throws {
        let server = InviteServer()
        let desk = InviteDesk(server, origin: origin)
        let teams = try JSONDecoder().decode([InviteTeam].self, from: Data(#"[{"id":"t1","name":"Vendas","right":"edit"}]"#.utf8))
        var draft = InviteDraft()
        draft.name = " Ana \u{200B}  Prado "; draft.about = "cuida  de tudo"; draft.email = "Ana@Example.com"; draft.teams = ["t1"]
        let filled = draft
        let making = Task { try await desk.make(filled, opened: owner, now: owner, here: InviteChoices(agents: [], conversations: [], teams: teams)) }
        try await server.ok(0, made)
        let invite = try #require(try await making.value)
        // Until the list comes, the rule the server has for names.
        #expect(invite.name == "Ana Prado" && invite.summary.teams == ["Vendas"])
        try await server.ok(1, #"[{"id":"A","role":"member"},{"id":"h9","role":"member","name":"Ana Prado","about":"cuida  de tudo","email":"ana@example.com","teams":["Comercial"]}]"#)
        await until { desk.list != nil }
        let said = try #require(desk.link)
        #expect(said.id == invite.id && said.link == invite.link && said.name == "Ana Prado" && said.email == "ana@example.com" && desk.ready.count == 1)
        #expect(said.summary == InviteSummary(role: .member, about: "cuida  de tudo", sees: .picked, teams: ["Comercial"]))
    }

    @Test("a list that does not have it yet, or never came, leaves what is said of a link") func unlisted() async throws {
        let server = InviteServer()
        let desk = InviteDesk(server, origin: origin)
        var draft = InviteDraft()
        draft.name = "Ana"
        let filled = draft
        let making = Task { try await desk.make(filled, opened: owner, now: owner, here: here) }
        try await server.ok(0, made)
        _ = try await making.value
        try await server.ok(1, rows("A"))
        await until { desk.list != nil }
        let reading = Task { await desk.read() }
        try await server.fail(2, offline: true)
        await reading.value
        #expect(desk.ready.map(\.name) == ["Ana"])
    }

    private func shows(_ face: InviteDesk.Face) -> String {
        switch face {
        case .form: "form"
        case .waiting: "waiting"
        case .taken: "taken"
        case .link: "link"
        }
    }

    @Test("whoever may no longer make that invite loses the link on screen, and it does not come back", arguments: [
        (InviteRights(role: "owner"), InviteRole.member, true),
        (InviteRights(role: "member", permissions: ["invite_members"]).within(true), .member, true),
        (InviteRights(role: "admin", permissions: ["invite_members"]), .admin, false),
        (InviteRights(role: "member", permissions: ["invite_members"]), .member, false),
    ]) func taken(after: InviteRights, role: InviteRole, seesAll: Bool) async throws {
        let server = InviteServer()
        let desk = InviteDesk(server, origin: origin)
        desk.follow(owner)
        var draft = InviteDraft()
        draft.role = role; draft.seesAll = seesAll
        let filled = draft
        let making = Task { try await desk.make(filled, opened: owner, now: owner, here: here) }
        _ = try await server.call(0)
        #expect(shows(desk.face) == "form")
        try await server.ok(0, made)
        let invite = try #require(try await making.value)
        #expect(shows(desk.face) == "link" && desk.link?.id == invite.id)
        // While no one knows what they may do, the link doesn't show.
        desk.follow(nil)
        #expect(shows(desk.face) == "waiting" && desk.link == nil)
        desk.follow(owner)
        #expect(desk.link?.id == invite.id)
        desk.follow(after)
        #expect(shows(desk.face) == "taken" && desk.link == nil && desk.ready.isEmpty)
        desk.follow(owner)
        #expect(shows(desk.face) == "taken")
        try await server.ok(1, "[]")
    }

    @Test("a link that comes after the right to make it is gone never shows") func takenFirst() async throws {
        let server = InviteServer()
        let desk = InviteDesk(server, origin: origin)
        desk.follow(owner)
        let making = Task { try await desk.make(InviteDraft(), opened: owner, now: owner, here: here) }
        _ = try await server.call(0)
        desk.follow(InviteRights(role: "owner"))
        try await server.ok(0, made)
        #expect(try await making.value == nil)
        #expect(shows(desk.face) == "taken" && desk.ready.isEmpty)
    }

    @Test("a link that whoever made it could still make stays") func stays() async throws {
        let server = InviteServer()
        let desk = InviteDesk(server, origin: origin)
        desk.follow(owner)
        var draft = InviteDraft()
        draft.seesAll = true
        let filled = draft
        let making = Task { try await desk.make(filled, opened: owner, now: owner, here: here) }
        try await server.ok(0, made)
        _ = try await making.value
        desk.follow(inviter)
        #expect(shows(desk.face) == "link")
        try await server.ok(1, "[]")
    }

    @Test("signed out, nothing stays: not the list, not a link, not one still on its way") func signedOut() async throws {
        let (server, desk) = try await opened("A", "B", "C")
        let (a, b, c) = (try at(desk, "A"), try at(desk, "B"), try at(desk, "C"))
        let first = Task { try await desk.renew(a) }
        try await server.ok(1, made)
        #expect(try await first.value != nil)
        _ = try await server.call(2) // the list, on its way
        let late = Task { try await desk.renew(b) }
        _ = try await server.call(3)
        let refused = Task { try await desk.renew(c) }
        _ = try await server.call(4)
        desk.close()
        #expect(desk.list == nil && desk.ready.isEmpty && !desk.lost && !desk.holds("A") && !desk.holds("B"))
        try await server.ok(3, made)
        try await server.fail(4, offline: false)
        try await server.ok(2, rows("A2", "B2"))
        #expect(try await late.value == nil)
        #expect(try await refused.value == nil)
        for _ in 0..<50 { await Task.yield() }
        #expect(desk.list == nil && desk.ready.isEmpty && server.methods.count == 5)
        // Signed in again, the desk works.
        let reading = Task { await desk.read() }
        try await server.ok(5, rows("Z"))
        await reading.value
        #expect(desk.list?.map(\.id) == ["Z"])
    }

    @Test("signed out while an invite is made, nothing follows", arguments: [true, false]) func signedOutMaking(lost: Bool) async throws {
        let server = InviteServer()
        let desk = InviteDesk(server, origin: origin)
        let making = Task { try await desk.make(InviteDraft(), opened: owner, now: owner, here: here) }
        _ = try await server.call(0)
        desk.close()
        if lost { try await server.fail(0, offline: true) } else { try await server.ok(0, made) }
        #expect(try await making.value == nil)
        #expect(desk.ready.isEmpty && !desk.unsure && !desk.sending && server.methods == ["invitePerson"])
    }

    @Test("signed out while one is taken back, the server isn't asked") func signedOutRevoking() async throws {
        let (server, desk) = try await opened("A")
        let a = try at(desk, "A")
        let work = Task { try await desk.revoke(a) }
        _ = try await server.call(1)
        desk.close()
        try await server.ok(1, rows("A"))
        #expect(try await work.value == nil)
        #expect(server.methods == ["openInvites", "openInvites"])
    }

    @Test("offline the last list stays; refused, it goes") func lists() async throws {
        let (server, desk) = try await opened("A")
        let offline = Task { await desk.read() }
        try await server.fail(1, offline: true)
        await offline.value
        #expect(desk.list?.count == 1 && desk.lost)
        let refused = Task { await desk.read() }
        try await server.fail(2, offline: false)
        await refused.value
        #expect(desk.list == nil && desk.lost)
    }

    @Test("an invite made never shows its code when printed") func hidden() async throws {
        let server = InviteServer()
        let desk = InviteDesk(server, origin: origin)
        let making = Task { try await desk.make(InviteDraft(), opened: owner, now: owner, here: here) }
        try await server.ok(0, made)
        let invite = try #require(try await making.value)
        try await server.ok(1, "[]")
        var dumped = ""
        dump(invite, to: &dumped)
        for shown in ["\(invite)", String(reflecting: invite), String(describing: Optional(invite)), dumped] { #expect(!shown.contains(code)) }
    }
}
