import Foundation
import Testing
@testable import TucanoCore

/// The server, answering each call only when the test says so.
@MainActor
private final class FakeServer: MemoryServer {
    struct Refused: Error, Equatable { let why: String }
    let you: String? = "me"
    private(set) var calls: [(method: String, params: [String: JSON])] = []
    private var waiting: [Int: CheckedContinuation<JSON, Error>] = [:]

    func request(_ method: String, _ params: [String: JSON]) async throws -> JSON? {
        calls.append((method, params))
        let n = calls.count - 1
        return try await withCheckedThrowingContinuation { waiting[n] = $0 }
    }
    var names: [String] { calls.map(\.method) }

    private func call(_ n: Int) async -> CheckedContinuation<JSON, Error>? {
        for _ in 0..<1000 where waiting[n] == nil { await Task.yield() }
        return waiting.removeValue(forKey: n)
    }
    func answer(_ n: Int, _ json: String = "null") async throws {
        let value = try JSONDecoder().decode(JSON.self, from: Data(json.utf8))
        try #require(await call(n)).resume(returning: value)
    }
    func refuse(_ n: Int, _ why: String) async throws {
        try #require(await call(n)).resume(throwing: Refused(why: why))
    }
    /// The nth call went out.
    func sent(_ n: Int) async { for _ in 0..<1000 where waiting[n] == nil { await Task.yield() } }
}

/// What agents keep (src/shared/agent-memories.ts), as a screen reads and changes it.
@MainActor
@Suite("What agents keep of the conversations")
struct AgentMemoriesTests {
    private func memory(_ id: String, _ more: String = #""used":true,"canEdit":true"#, in conversation: String = "c") -> String {
        #"{"id":"\#(id)","agentId":"a","conversationId":"\#(conversation)","text":"words of \#(id)","keptBy":"ana","keptAt":1,\#(more)}"#
    }
    private func list(_ memories: String...) -> String { #"{"memories":[\#(memories.joined(separator: ","))],"more":false}"# }
    private func ids(_ shelf: MemoryShelf) -> [String]? { shelf.list?.memories.map(\.id) }

    /// A shelf already read, with these on it: the next call to the server is the second, number 1.
    private func shelf(_ memories: String...) async throws -> (FakeServer, MemoryShelf) {
        let server = FakeServer()
        let shelf = MemoryShelf(server)
        let read = Task { await shelf.load() }
        try await server.answer(0, #"{"memories":[\#(memories.joined(separator: ","))],"more":false}"#)
        await read.value
        return (server, shelf)
    }
    private func one(_ shelf: MemoryShelf, _ id: String) throws -> AgentMemory { try #require(shelf.list?.memories.first { $0.id == id }) }

    @Test("all of them, or one agent's, as the server lists them")
    func lists() async throws {
        let server = FakeServer()
        let all = MemoryShelf(server)
        let reading = Task { await all.load() }
        await server.sent(0)
        #expect(all.list == nil)
        let vera = MemoryShelf(server, agentId: "vera")
        let other = Task { await vera.load() }
        await server.sent(1)
        #expect(server.names == ["agentMemories", "agentMemories"])
        #expect(server.calls.map(\.params) == [["agentId": .null], ["agentId": .string("vera")]])
        try await server.answer(0, #"{"more":true,"memories":[\#(memory("m2", #""editedBy":"bia","editedAt":9,"used":false,"canEdit":false"#)),\#(memory("m1"))]}"#)
        await reading.value
        let list = try #require(all.list)
        #expect(list.more)
        #expect(list.memories.map(\.id) == ["m2", "m1"])
        #expect(list.memories.map(\.edited) == [true, false])
        #expect(list.memories.map(\.by) == ["bia", "ana"])
        #expect(list.memories.map(\.at) == [9, 1])
        #expect(list.memories.map(\.used) == [false, true])
        #expect(list.memories.map(\.canEdit) == [false, true])
        try await server.answer(1, self.list())
        await other.value
    }

    @Test("nobody is offered a change the server did not say they may make")
    func mayChange() async throws {
        let (_, shelf) = try await shelf(#"{"id":"m","text":"x"}"#)
        #expect(try !one(shelf, "m").canEdit)
    }

    @Test("asked for again while a read is on its way, one more follows, and its answer stands for all")
    func order() async throws {
        let (server, shelf) = try await shelf()
        let first = Task { await shelf.load() }
        await server.sent(1)
        let others = [Task { await shelf.load() }, Task { await shelf.load() }]
        for _ in 0..<20 { await Task.yield() }
        #expect(server.calls.count == 2)
        // Its failure says nothing while another one follows it.
        try await server.refuse(1, "offline")
        await server.sent(2)
        #expect(!shelf.failed)
        try await server.answer(2, list(memory("new")))
        await first.value
        for other in others { await other.value }
        #expect(ids(shelf) == ["new"])
        #expect(!shelf.failed)
        #expect(server.calls.count == 3)
    }

    @Test("a screen that goes away doesn't stop a read, nor calls it a failure")
    func leaving() async throws {
        let (server, shelf) = try await shelf(memory("m"))
        let left = Task { await shelf.load() }
        await server.sent(1)
        left.cancel()
        try await server.answer(1, list())
        await left.value
        #expect(!shelf.failed)
        #expect(ids(shelf) == [])
    }

    @Test("a read that fails says so and keeps what was there; the next one clears it")
    func failing() async throws {
        let (server, shelf) = try await shelf(memory("m"))
        let failing = Task { await shelf.load() }
        try await server.refuse(1, "offline")
        await failing.value
        #expect(shelf.failed)
        #expect(ids(shelf) == ["m"])
        let again = Task { await shelf.load() }
        try await server.answer(2, list())
        await again.value
        #expect(!shelf.failed)
        #expect(ids(shelf) == [])
    }

    @Test("a read from before a change never brings the deleted one back")
    func deleting() async throws {
        let (server, shelf) = try await shelf(memory("m1"), memory("m2"))
        let before = Task { await shelf.load() }
        await server.sent(1)
        let m1 = try one(shelf, "m1")
        let removing = Task { try await shelf.remove(m1) }
        try await server.answer(2)
        #expect(server.names.last == "removeAgentMemory")
        #expect(server.calls[2].params == ["id": .string("m1")])
        for _ in 0..<1000 where ids(shelf) != ["m2"] { await Task.yield() }
        try await server.answer(1, list(memory("m1"), memory("m2")))
        await server.sent(3)
        #expect(server.names.last == "agentMemories")
        #expect(ids(shelf) == ["m2"])
        try await server.answer(3, list(memory("m2"), memory("m3")))
        #expect(try await removing.value)
        await before.value
        #expect(ids(shelf) == ["m2", "m3"])
    }

    @Test("new words go to the server, and show even when the list cannot be read again")
    func editing() async throws {
        let (server, shelf) = try await shelf(memory("m1", #""used":false,"canEdit":true"#))
        let m1 = try one(shelf, "m1")
        let editing = Task { try await shelf.edit(m1, "other words") }
        try await server.answer(1)
        try await server.refuse(2, "offline")
        _ = try await editing.value
        #expect(server.calls[1].method == "editAgentMemory")
        #expect(server.calls[1].params == ["id": .string("m1"), "text": .string("other words")])
        // As the server has it now: changed by this person, and in use again.
        let changed = try one(shelf, "m1")
        #expect(changed.text == "other words")
        #expect(changed.edited && changed.used)
        #expect(changed.by == "me")
        #expect(changed.at > 1)
    }

    @Test("only the one changed gets the new words")
    func editingOne() async throws {
        let (server, shelf) = try await shelf(memory("m1"), memory("m2"))
        let m2 = try one(shelf, "m2")
        let editing = Task { try await shelf.edit(m2, "other words") }
        try await server.answer(1)
        try await server.refuse(2, "offline")
        _ = try await editing.value
        #expect(shelf.list?.memories.map(\.text) == ["words of m1", "other words"])
        #expect(shelf.list?.memories.map(\.edited) == [false, true])
    }

    @Test("each is told from another by its words, on one line")
    func brief() async throws {
        let long = String(repeating: "x", count: 81)
        let (_, shelf) = try await shelf(#"{"id":"m1","text":"We open\n  at nine "}"#, #"{"id":"m2","text":"\#(long)"}"#)
        #expect(shelf.list?.memories.map(\.brief) == ["We open at nine", long.dropLast() + "…"])
    }

    @Test("what the server refuses is said, and the list goes back to what it has")
    func refused() async throws {
        let (server, shelf) = try await shelf(memory("m1"), memory("m2"))
        let m1 = try one(shelf, "m1")
        let removing = Task { try await shelf.remove(m1) }
        try await server.refuse(1, "not yours")
        try await server.answer(2, list(memory("m1", #""canEdit":false"#)))
        await #expect(throws: FakeServer.Refused(why: "not yours")) { try await removing.value }
        #expect(ids(shelf) == ["m1"])
        #expect(try !one(shelf, "m1").canEdit)
        #expect(!shelf.busy("m1"))
    }

    @Test("signed out, nothing read stays, and what was on its way brings nothing back")
    func forgetting() async throws {
        let (server, shelf) = try await shelf(memory("m1"), memory("m2"))
        let (m1, m2) = (try one(shelf, "m1"), try one(shelf, "m2"))
        shelf.editing = m1
        let removing = Task { try await shelf.remove(m2) }
        await server.sent(1)
        let reading = Task { await shelf.load() }
        await server.sent(2)
        shelf.forget()
        #expect(shelf.list == nil)
        #expect(shelf.editing == nil)
        try await server.answer(2, list(memory("m1"), memory("m2")))
        try await server.answer(1)
        await reading.value
        _ = try await removing.value
        #expect(shelf.list == nil)
        #expect(!shelf.failed)
        #expect(server.calls.count == 3)
    }

    @Test("out of a conversation, its memories go at once, with the one being changed, and the rest is read again")
    func leavingAConversation() async throws {
        let (server, shelf) = try await shelf(memory("m1", in: "closed"), memory("m2"))
        shelf.editing = try one(shelf, "m1")
        shelf.removing = try one(shelf, "m2")
        let before = Task { await shelf.load() }
        await server.sent(1)
        let leaving = Task { await shelf.left("closed") }
        for _ in 0..<1000 where ids(shelf) != ["m2"] { await Task.yield() }
        #expect(ids(shelf) == ["m2"])
        #expect(shelf.editing == nil)
        #expect(shelf.removing?.id == "m2")
        try await server.answer(1, list(memory("m1", in: "closed"), memory("m2")))
        await server.sent(2)
        #expect(ids(shelf) == ["m2"])
        try await server.answer(2, list(memory("m2"), memory("m3")))
        await before.value
        await leaving.value
        #expect(ids(shelf) == ["m2", "m3"])
    }

    @Test("two quick taps ask once, and one that fails lets go only of its own")
    func turns() async throws {
        let (server, shelf) = try await shelf(memory("m1"), memory("m2"))
        let (m1, m2) = (try one(shelf, "m1"), try one(shelf, "m2"))
        let first = Task { try await shelf.remove(m1) }
        await server.sent(1)
        let second = Task { try await shelf.remove(m2) }
        await server.sent(2)
        #expect(try await !shelf.remove(m1))
        #expect(try await !shelf.edit(m1, "x"))
        #expect(server.calls.count == 3)
        try await server.refuse(1, "no")
        try await server.answer(3, list(memory("m1"), memory("m2")))
        await #expect(throws: FakeServer.Refused.self) { try await first.value }
        #expect(!shelf.busy("m1"))
        #expect(shelf.busy("m2"))
        #expect(try await !shelf.remove(m2))
        try await server.answer(2)
        try await server.answer(4, list(memory("m1")))
        #expect(try await second.value)
        #expect(ids(shelf) == ["m1"])
    }
}
