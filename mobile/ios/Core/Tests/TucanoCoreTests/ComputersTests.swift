import Foundation
import Testing
@testable import TucanoCore

/// A server that answers when the test says.
@MainActor private final class ComputerServer: ComputerLine {
    struct Asked { let method: String; let params: [String: JSON]; let answer: CheckedContinuation<JSON?, any Error> }
    /// A no in the server's own words, and an answer that never came: what the Store throws.
    struct Failure: InviteFailure { let offline: Bool }

    var isAdmin = true
    var methods: Set<String> = ["agentComputers", "agentsWithComputer", "setComputerAccess"]
    private(set) var asked: [Asked] = []
    var names: [String] { asked.map(\.method) }

    func serves(_ need: String...) -> Bool { methods.isSuperset(of: need) }
    func request(_ method: String, _ params: [String: JSON]) async throws -> JSON? {
        try await withCheckedThrowingContinuation { asked.append(Asked(method: method, params: params, answer: $0)) }
    }
    /// The nth thing asked, once it was.
    func sent(_ n: Int) async throws -> Asked {
        for _ in 0..<2000 where asked.count < n { await Task.yield() }
        try #require(asked.count >= n)
        return asked[n - 1]
    }
    /// Time for whatever would still happen.
    func settle() async { for _ in 0..<200 { await Task.yield() } }
    func say(_ n: Int, _ json: String?) async throws {
        let answer = try json.map { try JSONDecoder().decode(JSON.self, from: Data($0.utf8)) }
        try await sent(n).answer.resume(returning: answer)
        await settle()
    }
    func fail(_ n: Int, offline: Bool) async throws {
        try await sent(n).answer.resume(throwing: Failure(offline: offline))
        await settle()
    }
}

private func runner(_ id: String = "r", connected: Bool = true, ready: Int = 2, refused: Int = 0, silent: Int = 0) -> String {
    #"{"id":"\#(id)","name":"Main","connected":\#(connected),"ready":\#(ready),"refused":\#(refused),"silent":\#(silent)}"#
}

private func view(_ agents: [String], _ runners: String...) -> String {
    #"{"agents":[\#(agents.map { "\"\($0)\"" }.joined(separator: ","))],"reaches":true,"runners":[\#(runners.joined(separator: ","))],"server":"https://example.test"}"#
}

@Suite("A computer, as the page says it")
struct RunnerTests {
    private func read(_ json: String) throws -> ComputersView { try JSONDecoder().decode(ComputersView.self, from: Data(json.utf8)) }

    @Test("says whether it is there, isolated, and of use", arguments: [
        (runner(), Runner.Standing.on, true),
        (runner(ready: 1, refused: 1), .on, true),
        (runner(ready: 0, silent: 2), .on, false),
        (runner(ready: 0, refused: 2), .refused, false),
        (runner(connected: false, ready: 0), .off, false),
    ])
    func standing(_ json: String, _ standing: Runner.Standing, _ well: Bool) throws {
        let found = try #require(try read(view([], json)).runners.first)
        #expect(found.standing == standing && found.well == well)
    }

    @Test("an answer without its lists is not one that says there is nothing", arguments: ["null", "{}", #"{"runners":[]}"#, #"{"agents":[]}"#, #"{"agents":[],"runners":[{"id":"r"}]}"#])
    func unread(_ json: String) { #expect(throws: (any Error).self) { try read(json) } }
}

@Test("any agent at work may be given a computer, the one that builds the others too, as on the page")
func givenComputers() {
    let all = [Agent(id: "vera", name: "Vera"), Agent(id: "tuca", name: "Tuca", kind: "tuca"), Agent(id: "old", name: "Old", archived: true)]
    #expect(ComputersView.mayBeGiven(all).map(\.id) == ["vera", "tuca"])
}

@MainActor @Suite("The agents' computers, kept as the server has them", .timeLimit(.minutes(1)))
struct ComputerBookTests {
    private let server = ComputerServer()
    private let book: ComputerBook
    private let vera = Agent(id: "vera", name: "Vera")

    init() { book = ComputerBook(server) }

    private func open(_ json: String) async throws {
        let n = server.asked.count + 1
        Task { [book] in await book.read() }
        try await server.say(n, json)
    }
    /// A change, already on its way.
    private func change(_ id: String, _ allowed: Bool) async throws -> Task<ComputerChange, Never> {
        let n = server.asked.count + 1
        let tap = Task { [book] in await book.allow(id, allowed) }
        _ = try await server.sent(n)
        return tap
    }
    private func isBusy(_ id: String, _ allowed: Bool) async throws -> Bool {
        let sent = server.asked.count
        let tap = Task { [book] in await book.allow(id, allowed) }
        await server.settle()
        try #require(server.asked.count == sent)
        if case .busy = await tap.value { return true }
        return false
    }

    @Test("nothing is asked until a screen needs it")
    func idle() async {
        book.news()
        book.doubt()
        await server.settle()
        #expect(server.asked.isEmpty)
    }

    @Test("the computers and who may use them; the news brings them again")
    func reads() async throws {
        #expect(book.view == nil)
        try await open(view(["vera"], runner()))
        #expect(book.view?.runners.map(\.name) == ["Main"])
        #expect(book.allows("vera") && !book.allows("nico"))
        book.news()
        try await server.say(2, view([]))
        #expect(!book.allows("vera"))
        #expect(server.names == ["agentComputers", "agentComputers"])
    }

    @Test("a reading that failed keeps the last one and says so; the next one clears it")
    func failed() async throws {
        Task { [book] in await book.read() }
        try await server.fail(1, offline: true)
        #expect(book.view == nil && book.lost)
        try await open(view(["vera"]))
        #expect(book.allows("vera") && !book.lost)
        book.news()
        try await server.fail(3, offline: true)
        #expect(book.allows("vera") && book.lost)
    }

    @Test("an answer that cannot be read is a failure, not an empty list")
    func unread() async throws {
        try await open(view(["vera"], runner()))
        book.news()
        try await server.say(2, nil)
        #expect(book.allows("vera") && book.lost)
    }

    @Test("refused, nothing stays")
    func refused() async throws {
        try await open(view(["vera"], runner()))
        book.news()
        try await server.fail(2, offline: false)
        #expect(book.view == nil && book.lost)
    }

    @Test("no longer an administrator, it goes at once, and so does the answer on its way")
    func demoted() async throws {
        try await open(view(["vera"], runner()))
        book.news()
        _ = try await server.sent(2)
        server.isAdmin = false
        book.doubt()
        #expect(book.view == nil)
        try await server.say(2, view(["vera"], runner()))
        #expect(book.view == nil && book.standing(vera) == nil)
        #expect(server.names == ["agentComputers", "agentComputers", "agentsWithComputer"])
    }

    @Test("news during a reading brings one more, and the last answer stands")
    func overlap() async throws {
        Task { [book] in await book.read() }
        _ = try await server.sent(1)
        book.news()
        book.news()
        try await server.say(1, view(["old"]))
        try await server.say(2, view(["new"]))
        #expect(!book.allows("old") && book.allows("new"))
        #expect(server.asked.count == 2)
    }

    @Test("after another snapshot, a reading from before it does not count")
    func reopened() async throws {
        Task { [book] in await book.read() }
        _ = try await server.sent(1)
        book.doubt()
        try await server.say(1, view(["old"]))
        #expect(book.view == nil)
        try await server.say(2, view(["new"]))
        #expect(book.allows("new"))
    }

    @Test("a server without them is not asked")
    func unserved() async {
        server.methods = []
        await book.read()
        #expect(server.asked.isEmpty && book.view == nil && !book.lost)
    }

    @Test("how it stands for one agent", arguments: [
        (view([], runner()), nil as ComputerStanding?),
        (view(["vera"], runner(connected: false, ready: 0), runner("q")), .ready),
        (view(["vera"]), .off),
        (view(["vera"], runner(connected: false, ready: 0)), .off),
        (view(["vera"], runner(ready: 0, refused: 1)), .refused),
        (view(["vera"], runner(ready: 0, silent: 1)), .empty),
    ])
    func standing(_ json: String, _ standing: ComputerStanding?) async throws {
        try await open(json)
        #expect(book.standing(vera) == standing)
        #expect(book.standing(Agent(id: "vera", name: "Vera", archived: true)) == nil)
    }

    @Test("for anyone else, only the ones they may have use it")
    func member() async throws {
        server.isAdmin = false
        try await open(#"["vera"]"#)
        #expect(book.view == nil && book.standing(vera) == .ready && book.standing(Agent(id: "nico", name: "Nico")) == nil)
        // Their permission may have gone: nothing stays while the server is asked.
        book.doubt()
        #expect(book.standing(vera) == nil)
        try await server.fail(2, offline: true)
        #expect(book.standing(vera) == nil)
    }

    @Test("made an administrator, what was here does not pass for the whole")
    func promoted() async throws {
        server.isAdmin = false
        try await open(#"["vera"]"#)
        server.isAdmin = true
        #expect(book.view == nil && book.standing(vera) == nil)
    }

    @Test("a change says which agent and what, shows it at once and keeps it")
    func allow() async throws {
        try await open(view(["vera"], runner()))
        let on = try await change("nico", true)
        #expect(server.asked[1].method == "setComputerAccess")
        #expect(server.asked[1].params == ["agentId": .string("nico"), "allowed": .bool(true)])
        #expect(book.allows("nico") && book.holds("nico") && !book.holds("vera"))
        try await server.say(2, nil)
        guard case .done = await on.value else { Issue.record("not done"); return }
        #expect(book.allows("nico") && !book.holds("nico"))
        #expect(server.asked.count == 2)
        let off = try await change("vera", false)
        #expect(server.asked[2].params == ["agentId": .string("vera"), "allowed": .bool(false)])
        try await server.say(3, nil)
        _ = await off.value
        #expect(!book.allows("vera"))
    }

    @Test("two quick taps send one, and the failure of one agent lets go of that one alone")
    func lock() async throws {
        try await open(view(["vera"], runner()))
        let first = try await change("nico", true)
        let other = try await change("vera", false)
        let second = try await isBusy("nico", false)
        #expect(second)
        try await server.fail(3, offline: false)
        guard case .failed = await other.value else { Issue.record("the refusal was lost"); return }
        #expect(!book.holds("vera") && book.holds("nico"))
        #expect(book.allows("vera")) // back to what it was
        let still = try await isBusy("nico", false)
        #expect(still)
        #expect(server.names.last == "agentComputers") // and the list is read again
        try await server.say(2, nil)
        _ = await first.value
        #expect(!book.holds("nico"))
    }

    @Test("a reading from before the change does not undo it")
    func late() async throws {
        try await open(view(["vera"], runner()))
        book.news()
        _ = try await server.sent(2)
        let tap = try await change("nico", true)
        try await server.say(3, nil)
        _ = await tap.value
        try await server.say(2, view(["vera"], runner()))
        #expect(book.allows("nico"))
        try await server.say(4, view(["vera", "nico"], runner()))
        #expect(book.allows("nico"))
    }

    @Test("nothing is sent by who may not, nor before the list is here")
    func unasked() async throws {
        try await open(view(["vera"], runner()))
        server.isAdmin = false
        let member = try await isBusy("nico", true)
        #expect(member)
        server.isAdmin = true
        book.left()
        let early = try await isBusy("nico", true)
        #expect(early)
    }

    @Test("signed out, nothing stays, and what is on its way comes to nothing")
    func signedOut() async throws {
        try await open(view(["vera"], runner()))
        let tap = try await change("nico", true)
        book.news()
        _ = try await server.sent(3)
        book.left()
        #expect(book.view == nil && book.standing(vera) == nil && !book.holds("nico"))
        try await server.say(3, view(["vera"], runner()))
        try await server.fail(2, offline: false)
        guard case .stale = await tap.value else { Issue.record("told someone who left"); return }
        #expect(book.view == nil && !book.lost)
        #expect(server.asked.count == 3)
    }

    @Test("a reading that never ends does not hold the next session")
    func nextSession() async throws {
        Task { [book] in await book.read() }
        _ = try await server.sent(1)
        book.left()
        try await open(view(["new"]))
        #expect(book.allows("new"))
        try await server.say(1, view(["old"]))
        #expect(book.allows("new") && !book.allows("old"))
    }

    @Test("nor does a change that never ends, and its end lets go of nothing of the next")
    func nextChange() async throws {
        try await open(view([], runner()))
        let old = try await change("vera", true)
        book.left()
        try await open(view([], runner()))
        let now = try await change("vera", true)
        try await server.say(2, nil)
        guard case .stale = await old.value else { Issue.record("the old one ended here"); return }
        #expect(book.holds("vera"))
        try await server.say(4, nil)
        guard case .done = await now.value else { Issue.record("not done"); return }
        #expect(!book.holds("vera"))
    }
}
