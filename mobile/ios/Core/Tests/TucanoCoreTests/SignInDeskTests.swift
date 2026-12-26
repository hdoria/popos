import Foundation
import Testing
@testable import TucanoCore

/// What the Store throws (Refusal): the server's no, with its code, or no answer at all.
private struct NoWithCode: CodedFailure, LocalizedError {
    let offline: Bool
    var code: String?
    var errorDescription: String? { "não" }
}

@Test("a name in use is known by the server's code, and by nothing else it says") func nameInUse() {
    #expect(nameTaken(NoWithCode(offline: false, code: "name-taken")))
    #expect(!nameTaken(NoWithCode(offline: false, code: "not-allowed")))
    #expect(!nameTaken(NoWithCode(offline: false)))
    #expect(!nameTaken(NoWithCode(offline: true, code: "name-taken")))
}

/// A server whose answers wait until the test gives them.
@MainActor private final class Server: InviteLine {
    struct Asked { let method: String; let params: [String: JSON] }
    private(set) var asked: [Asked] = []
    private var waiting: [Int: CheckedContinuation<JSON?, any Error>] = [:]

    func request(_ method: String, _ params: [String: JSON]) async throws -> JSON? {
        let n = asked.count
        asked.append(Asked(method: method, params: params))
        if closed { throw NoWithCode(offline: true) }
        return try await withCheckedThrowingContinuation { waiting[n] = $0 }
    }

    func count(_ method: String) -> Int { asked.filter { $0.method == method }.count }
    func last(_ method: String) -> [String: JSON]? { asked.last { $0.method == method }?.params }

    private func open(_ method: String) async throws -> Int {
        for _ in 0..<2000 {
            if let n = asked.lastIndex(where: { $0.method == method }), waiting[n] != nil { return n }
            try await Task.sleep(for: .milliseconds(1))
        }
        Issue.record("never asked: \(method)")
        throw CancellationError()
    }
    func ok(_ method: String, _ json: String) async throws {
        let n = try await open(method)
        waiting.removeValue(forKey: n)?.resume(returning: try JSONDecoder().decode(JSON.self, from: Data(json.utf8)))
    }
    func fail(_ method: String, offline: Bool, code: String? = nil) async throws {
        let n = try await open(method)
        waiting.removeValue(forKey: n)?.resume(throwing: NoWithCode(offline: offline, code: code))
    }
    private var closed = false
    /// From here on nothing is answered: what the test leaves waiting ends too.
    func close() { closed = true; for c in waiting.values { c.resume(throwing: NoWithCode(offline: true)) }; waiting = [:] }
}

/// Signing in to a subscription: what goes to the server, and what each answer shows.
@MainActor @Suite("The desk where someone signs in to a subscription")
struct SignInDeskTests {
    private let page = "https://claude.ai/oauth/authorize?x=1"
    private func waiting(_ attempt: String = "t1", _ more: String = "") -> String { #"{"attempt":"\#(attempt)","state":"waiting","url":"\#(page)"\#(more)}"# }
    private func until(_ done: () -> Bool) async throws {
        for _ in 0..<2000 where !done() { try await Task.sleep(for: .milliseconds(1)) }
        #expect(done())
    }

    private func started(_ signIn: String = #"{"attempt":"t1","state":"preparing"}"#) async throws -> (Server, SignInDesk) {
        let server = Server()
        let desk = SignInDesk(server, every: .milliseconds(2))
        desk.connect(.anthropic, "Claude de Ana")
        try await server.ok("connectAiAccount", #"{"id":"s1","signIn":\#(signIn)}"#)
        try await until { server.count("aiAccountSignIn") > 0 || desk.step != .preparing }
        return (server, desk)
    }

    @Test("leaving one whose start it can't read still cancels it: the server takes no other meanwhile") func unreadable() async throws {
        let (server, desk) = try await started(#"{"attempt":"t1","state":"novo"}"#)
        if case .refused = desk.step {} else { Issue.record("it reads as \(desk.step)") }
        let left = desk.leave()
        try await until { server.count("cancelAiAccount") == 1 || server.asked.count > 1 }
        #expect(server.last("cancelAiAccount") == ["id": .string("s1"), "attempt": .string("t1")])
        server.close()
        await left.value
    }

    @Test("two taps make one account, under the name shown") func once() async throws {
        let server = Server()
        let desk = SignInDesk(server, every: .milliseconds(2))
        desk.connect(.anthropic, "Claude de Ana")
        desk.connect(.openai, "ChatGPT de Ana")
        try await until { !server.asked.isEmpty }
        #expect(server.asked.count == 1)
        #expect(server.last("connectAiAccount") == ["provider": .string("anthropic"), "name": .string("Claude de Ana")])
        #expect(desk.step == .preparing && desk.name == "Claude de Ana")
        server.close()
    }

    @Test("a name someone has gives way to the next, and any other no is said") func names() async throws {
        let server = Server()
        let desk = SignInDesk(server, every: .milliseconds(2))
        desk.connect(.anthropic, "Claude de Ana")
        try await server.fail("connectAiAccount", offline: false, code: "name-taken")
        try await until { server.asked.count == 2 }
        #expect(server.last("connectAiAccount")?["name"] == .string("Claude de Ana 2"))
        try await server.fail("connectAiAccount", offline: false)
        try await until { desk.step == .refused("não") }
        desk.retry()
        try await until { server.asked.count == 3 }
        #expect(server.last("connectAiAccount")?["name"] == .string("Claude de Ana"))
        server.close()
    }

    @Test("it follows the server from preparing to the page, past a reading that fails or says nothing it knows") func follows() async throws {
        let (server, desk) = try await started()
        #expect(server.last("aiAccountSignIn") == ["id": .string("s1"), "attempt": .string("t1")])
        try await server.fail("aiAccountSignIn", offline: true)
        try await server.ok("aiAccountSignIn", #"{"attempt":"t1","state":"novo"}"#)
        #expect(desk.step == .preparing)
        try await server.ok("aiAccountSignIn", waiting())
        try await until { desk.step == .waiting(url: page, userCode: nil) }
        server.close()
        await desk.leave().value
    }

    @Test("with a code shown here, the page says when it is done") func device() async throws {
        let (server, desk) = try await started(waiting("t1", #","userCode":"ABCD-1234""#))
        #expect(desk.step == .waiting(url: page, userCode: "ABCD-1234"))
        desk.finish("x")
        try await server.ok("aiAccountSignIn", #"{"attempt":"t1","state":"done"}"#)
        try await until { desk.step == .connected(plan: nil) }
        let asked = server.count("aiAccountSignIn")
        try await Task.sleep(for: .milliseconds(20))
        #expect(server.count("aiAccountSignIn") == asked)
        await desk.leave().value
        #expect(server.count("cancelAiAccount") == 0 && server.count("finishAiAccount") == 0)
    }

    @Test("the code from the page goes up once, and its answer ends it") func code() async throws {
        let (server, desk) = try await started(waiting())
        desk.finish("   ")
        desk.finish("  codigo-de-mentira ")
        desk.finish("codigo-de-mentira")
        try await until { server.count("finishAiAccount") > 0 }
        #expect(server.count("finishAiAccount") == 1 && desk.finishing)
        #expect(server.last("finishAiAccount") == ["id": .string("s1"), "attempt": .string("t1"), "code": .string("codigo-de-mentira")])
        #expect(!String(reflecting: desk).contains("codigo-de-mentira"))
        try await server.ok("finishAiAccount", #"{"plan":"max"}"#)
        try await until { desk.step == .connected(plan: "max") }
        server.close()
    }

    @Test("a code refused ends the attempt, and starting again keeps the account") func refused() async throws {
        let (server, desk) = try await started(waiting())
        desk.finish("errado")
        try await server.fail("finishAiAccount", offline: false)
        try await until { desk.step == .failed(.refused, said: "não") }
        #expect(!desk.finishing)
        desk.retry()
        try await server.ok("signInAiAccount", waiting("t2"))
        try await until { desk.step == .waiting(url: page, userCode: nil) }
        #expect(server.last("signInAiAccount") == ["id": .string("s1")])
        server.close()
        await desk.leave().value
    }

    @Test("a code whose answer never came leaves it in doubt, never refused") func doubt() async throws {
        let (server, desk) = try await started(waiting())
        desk.finish("codigo")
        try await server.fail("finishAiAccount", offline: true)
        try await until { desk.unanswered }
        #expect(desk.finishing && desk.step == .waiting(url: page, userCode: nil))
        // One reading may have been on its way since before the code.
        try await server.ok("aiAccountSignIn", waiting())
        #expect(desk.finishing)
        try await server.ok("aiAccountSignIn", "null")
        try await until { desk.step == .inDoubt }
    }

    @Test("one the server no longer has is over, and why it failed comes from the server") func over() async throws {
        let (server, desk) = try await started(waiting())
        try await server.ok("aiAccountSignIn", "null")
        try await until { desk.step == .failed(.expired, said: nil) }
        let (other, failed) = try await started()
        try await other.ok("aiAccountSignIn", #"{"attempt":"t1","state":"failed","reason":"managed"}"#)
        try await until { failed.step == .failed(.managed, said: nil) }
    }

    @Test("leaving cancels it once, and stops asking") func leaves() async throws {
        let (server, desk) = try await started(waiting())
        desk.leave()
        desk.leave()
        try await until { server.count("cancelAiAccount") > 0 }
        #expect(server.last("cancelAiAccount") == ["id": .string("s1"), "attempt": .string("t1")])
        let asked = server.count("aiAccountSignIn")
        try await Task.sleep(for: .milliseconds(20))
        #expect(server.count("aiAccountSignIn") == asked && server.count("cancelAiAccount") == 1)
        server.close()
    }

    @Test("leaving before the account came cancels it when it comes, and the next one waits for that") func early() async throws {
        let server = Server()
        let desk = SignInDesk(server, every: .milliseconds(2))
        desk.connect(.anthropic, "Claude de Ana")
        try await until { server.asked.count == 1 }
        desk.leave()
        desk.connect(.openai, "ChatGPT de Ana")
        #expect(server.asked.count == 1)
        try await server.ok("connectAiAccount", #"{"id":"s1","signIn":\#(waiting())}"#)
        try await until { server.count("cancelAiAccount") == 1 }
        #expect(server.last("cancelAiAccount") == ["id": .string("s1"), "attempt": .string("t1")])
        #expect(server.count("connectAiAccount") == 1)
        try await server.fail("cancelAiAccount", offline: true)
        try await until { server.count("connectAiAccount") == 2 }
        #expect(server.last("connectAiAccount") == ["provider": .string("openai"), "name": .string("ChatGPT de Ana")])
        server.close()
    }

    @Test("signing in again starts from the account there is") func again() async throws {
        let server = Server()
        let desk = SignInDesk(server, every: .milliseconds(2))
        desk.again(id: "s9", .xai, name: "Grok de Ana")
        try await until { server.asked.count == 1 }
        #expect(server.last("signInAiAccount") == ["id": .string("s9")] && desk.provider == .xai && desk.name == "Grok de Ana")
        try await server.fail("signInAiAccount", offline: false)
        try await until { desk.step == .refused("não") }
        desk.retry()
        try await until { server.count("signInAiAccount") == 2 }
        server.close()
    }
}
