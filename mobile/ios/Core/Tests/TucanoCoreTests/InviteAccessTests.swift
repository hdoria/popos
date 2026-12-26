import Foundation
import Testing
@testable import TucanoCore

/// What someone may do about invites, and when it stops counting.
@MainActor @Suite("What someone may do about invites")
struct InviteAccessTests {
    private func said(_ role: String, _ permissions: String = #""invite_members""#) -> String { #"{"role":"\#(role)","permissions":[\#(permissions)]}"# }

    private func me(_ role: String, limited: Bool = false) throws -> Person {
        var p = try JSONDecoder().decode(Person.self, from: Data(#"{"id":"p1","role":"\#(role)"}"#.utf8))
        p.limited = limited
        return p
    }

    /// After these answers, nil being one that never came.
    private func reading(_ answers: String?...) async throws -> (InviteServer, InviteAccess) {
        let server = InviteServer()
        let access = InviteAccess()
        for (n, answer) in answers.enumerated() {
            let work = Task { await access.read(server) }
            if let answer { try await server.ok(n, answer) } else { try await server.fail(n, offline: true) }
            await work.value
        }
        return (server, access)
    }

    @Test("no one has rights before the server says them, whatever their role") func unsaid() async throws {
        let server = InviteServer()
        let access = InviteAccess()
        let work = Task { await access.read(server) }
        #expect(try await server.call(0).method == "myAccess")
        #expect(access.rights(try me("owner")) == nil)
        #expect(access.form(try me("owner"), loaded: true) == .waiting)
        try await server.ok(0, said("owner"))
        await work.value
    }

    @Test("the rights stop with the role they were said for, and with the person signed out") func roles() async throws {
        let (_, access) = try await reading(said("admin"))
        #expect(access.rights(try me("admin"))?.issues == true)
        #expect(access.rights(try me("member")) == nil)
        #expect(access.rights(nil) == nil)
    }

    @Test("someone who sees less than all makes no invite") func limited() async throws {
        let (_, access) = try await reading(said("member"))
        #expect(access.rights(try me("member", limited: true))?.issues == false)
        #expect(access.form(try me("member", limited: true), loaded: true) == .refused)
    }

    @Test("the form waits for what is on screen to be live, and for the rights") func forms() async throws {
        let owner = try me("owner")
        let (_, access) = try await reading(said("owner"))
        #expect(access.form(owner, loaded: false) == .waiting)
        #expect(access.form(owner, loaded: true) == .open(InviteRights(role: "owner", permissions: ["invite_members"])))
        #expect(try await reading(said("owner", "")).1.form(owner, loaded: true) == .refused)
        #expect(try await reading(nil).1.form(owner, loaded: true) == .lost)
    }

    @Test("a reading that fails leaves what was said, and the next one clears it") func lost() async throws {
        let owner = try me("owner")
        let (server, access) = try await reading(said("owner"), nil)
        #expect(access.lost && access.rights(owner)?.issues == true)
        let again = Task { await access.read(server) }
        try await server.ok(2, said("owner", ""))
        await again.value
        #expect(!access.lost && access.rights(owner)?.issues == false)
    }

    @Test("news while a reading is on its way asks again, and the older answer is not shown") func burst() async throws {
        let owner = try me("owner")
        let server = InviteServer()
        let access = InviteAccess()
        let all = (0..<3).map { _ in Task { await access.read(server) } }
        _ = try await server.call(0)
        for _ in 0..<50 { await Task.yield() }
        #expect(server.methods.count == 1)
        try await server.ok(0, said("owner"))
        _ = try await server.call(1)
        #expect(access.rights(owner) == nil)
        try await server.ok(1, said("owner", ""))
        for reading in all { await reading.value }
        #expect(server.methods.count == 2 && access.rights(owner)?.reads == false)
    }

    @Test("a reading goes on when the screen that asked for it is gone") func gone() async throws {
        let server = InviteServer()
        let access = InviteAccess()
        let asker = Task { await access.read(server) }
        _ = try await server.call(0)
        asker.cancel()
        try await server.ok(0, said("owner"))
        await asker.value
        #expect(access.rights(try me("owner")) != nil && !access.lost)
    }

    @Test("signed out, what was said is forgotten, and an answer still on its way comes to nothing") func signedOut() async throws {
        let owner = try me("owner")
        let (server, access) = try await reading(said("owner"))
        let late = Task { await access.read(server) }
        _ = try await server.call(1)
        access.close()
        #expect(access.rights(owner) == nil)
        // Someone else signs in: they wait for their own.
        let theirs = Task { await access.read(server) }
        _ = try await server.call(2)
        try await server.ok(1, said("owner"))
        await late.value
        #expect(access.rights(owner) == nil)
        try await server.ok(2, said("owner", ""))
        await theirs.value
        #expect(access.rights(owner)?.reads == false)
    }
}
