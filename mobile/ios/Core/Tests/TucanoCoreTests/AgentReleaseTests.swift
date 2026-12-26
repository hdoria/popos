import Foundation
import Testing
@testable import TucanoCore

/// The server, answering each call only when the test says so.
@MainActor
private final class FakeServer: AgentServer {
    struct Refused: Error, Equatable { let why: String }
    private(set) var calls: [(method: String, params: [String: JSON])] = []
    private var waiting: [Int: CheckedContinuation<JSON?, Error>] = [:]

    func request(_ method: String, _ params: [String: JSON]) async throws -> JSON? {
        calls.append((method, params))
        let n = calls.count - 1
        return try await withCheckedThrowingContinuation { waiting[n] = $0 }
    }
    /// The nth call went out.
    func sent(_ n: Int) async { for _ in 0..<1000 where waiting[n] == nil { await Task.yield() } }
    func answer(_ n: Int) async throws {
        await sent(n)
        let call = waiting.removeValue(forKey: n)
        try #require(call).resume(returning: nil)
    }
    func refuse(_ n: Int) async throws {
        await sent(n)
        let call = waiting.removeValue(forKey: n)
        try #require(call).resume(throwing: Refused(why: "no"))
    }
}

/// Giving an agent in test to the team (`releaseAgent`).
@MainActor
struct AgentReleaseTests {
    @Test func anAgentInTestIsGivenToTheTeamByItsId() async throws {
        let server = FakeServer(), releases = AgentReleases(server)
        let done = Task { try await releases.release("a") }
        await server.sent(0)
        #expect(server.calls.map(\.method) == ["releaseAgent"])
        #expect(server.calls[0].params == ["id": .string("a")])
        #expect(releases.going("a"))
        try await server.answer(0)
        #expect(try await done.value)
        #expect(!releases.going("a"))
    }

    @Test func twoQuickTapsAskOnceAndOneThatFailsLetsGoOnlyOfItsOwn() async throws {
        let server = FakeServer(), releases = AgentReleases(server)
        let first = Task { try await releases.release("a") }
        await server.sent(0)
        #expect(try await releases.release("a") == false)
        let other = Task { try await releases.release("b") }
        await server.sent(1)
        #expect(server.calls.count == 2)
        try await server.refuse(0)
        await #expect(throws: FakeServer.Refused(why: "no")) { try await first.value }
        #expect([releases.going("a"), releases.going("b")] == [false, true])
        try await server.answer(1)
        #expect(try await other.value)
    }

    @Test func whatWasAskedBeforeSigningOutSaysNothingAfterwards() async throws {
        let server = FakeServer(), releases = AgentReleases(server)
        let lost = Task { try await releases.release("a") }
        await server.sent(0)
        let refused = Task { try await releases.release("b") }
        await server.sent(1)
        releases.forget()
        #expect(!releases.going("a"))
        let again = Task { try await releases.release("a") }
        await server.sent(2)
        #expect(server.calls.count == 3)
        try await server.answer(0)
        try await server.refuse(1)
        #expect(try await lost.value == false)
        #expect(try await refused.value == false)
        // The one of this session is still on its way.
        #expect(releases.going("a"))
        try await server.answer(2)
        #expect(try await again.value)
    }
}
