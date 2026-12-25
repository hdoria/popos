import Foundation
import Testing
@testable import TucanoCore

/// What the Store throws (Refusal): the server's no, or no answer at all.
private struct No: InviteFailure { let offline: Bool }

/// A server whose answers wait until the test gives them.
@MainActor private final class Server: InviteLine {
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

    func fail(_ n: Int, offline: Bool) async throws {
        _ = try await call(n)
        answer(n, .failure(No(offline: offline)))
    }
}

/// Making, renewing and taking back invites, and the list of the ones open.
@MainActor @Suite("The desk where invites are made")
struct InviteDeskTests {
    private let code = "AbCdEfGhIjKlMnOpQrStUv"
    private let origin = URL(string: "https://ana.example.com")!
    private let owner = InviteRights(role: "owner", permissions: ["invite_members"])
    private let inviter = InviteRights(role: "member", permissions: ["invite_members"])
    private let here = InviteChoices(agents: [], conversations: [])
    private var made: String { #"{"id":"h9","code":"\#(code)","expiresAt":9,"mail":"waiting"}"# }

    private func rows(_ ids: String...) -> String {
        "[" + ids.map { #"{"id":"\#($0)","role":"member","name":"Júlia","about":"","createdBy":"p1","createdAt":1,"expiresAt":2,"expired":false}"# }.joined(separator: ",") + "]"
    }

    private func opened(_ ids: String...) async throws -> (Server, InviteDesk) {
        let server = Server()
        let desk = InviteDesk(server, origin: origin)
        async let reading: Void = desk.read()
        try await server.ok(0, "[" + ids.map { String(rows($0).dropFirst().dropLast()) }.joined(separator: ",") + "]")
        await reading
        return (server, desk)
    }

    private func at(_ desk: InviteDesk, _ id: String) throws -> OpenInvite { try #require(desk.list?.first { $0.id == id }) }
    private func until(_ done: () -> Bool) async { for _ in 0..<1000 where !done() { await Task.yield() } }

    @Test("a member's invite says what they see, picked or not, and two taps send it once") func once() async throws {
        let server = Server()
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
        #expect(server.methods == ["invitePerson"])
    }

    @Test("nothing goes up while the choices or the rights are not the ones on screen") func blocked() async throws {
        let server = Server()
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
        let server = Server()
        let desk = InviteDesk(server, origin: origin)
        let first = Task { try await desk.make(InviteDraft(), opened: owner, now: owner, here: here) }
        try await server.fail(0, offline: false)
        await #expect(throws: No.self) { _ = try await first.value }
        #expect(!desk.sending && !desk.unsure)
        let again = Task { try await desk.make(InviteDraft(), opened: owner, now: owner, here: here) }
        try await server.ok(1, made)
        #expect(try await again.value != nil)
        #expect(server.methods == ["invitePerson", "invitePerson"])
    }

    @Test("after an answer that never came, or can't be read, the invite may be there: the list first, and the person says to go on", arguments: [true, false])
    func unsure(lost: Bool) async throws {
        let server = Server()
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
    }

    @Test("without the list there is nothing checked") func unchecked() async throws {
        let server = Server()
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
        try await server.fail(2, offline: false)
        await #expect(throws: No.self) { try await canceling.value }
        // B failed, and the list was read again: B is free, A still on its way.
        try await server.ok(3, rows("A", "B"))
        await until { !desk.holds("B") }
        #expect(desk.holds("A") && !desk.holds("B"))
        try await desk.revoke(a)
        #expect(server.methods == ["openInvites", "renewInvite", "revokeInvite", "openInvites"])

        try await server.ok(1, made)
        #expect(try await renewing.value?.link.absoluteString.contains(code) == true)
        #expect(desk.holds("A")) // the row still has the id from before
        try await server.ok(4, rows("A2", "B"))
        await until { !desk.holds("A") }
        #expect(!desk.holds("A") && !desk.holds("A2"))
        let next = try at(desk, "A2")
        let last = Task { try await desk.revoke(next) }
        #expect(try await server.call(5).params == ["id": .string("A2")])
        try await server.ok(5, "null")
        try await last.value
        try await server.ok(6, rows("B"))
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

    @Test("taking one back asks the server, and reads the list again") func revoke() async throws {
        let (server, desk) = try await opened("A")
        let a = try at(desk, "A")
        let work = Task { try await desk.revoke(a) }
        let asked = try await server.call(1)
        #expect(asked.method == "revokeInvite" && asked.params == ["id": .string("A")])
        try await server.ok(1, "null")
        try await work.value
        try await server.ok(2, "[]")
        await until { desk.list?.isEmpty == true }
        #expect(desk.list?.isEmpty == true)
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
        let server = Server()
        let desk = InviteDesk(server, origin: origin)
        let making = Task { try await desk.make(InviteDraft(), opened: owner, now: owner, here: here) }
        try await server.ok(0, made)
        let invite = try #require(try await making.value)
        var dumped = ""
        dump(invite, to: &dumped)
        for shown in ["\(invite)", String(reflecting: invite), String(describing: Optional(invite)), dumped] { #expect(!shown.contains(code)) }
    }
}
