import Foundation
import Network
import Testing
@testable import TucanoCore

/// A server that takes connections and never says a word: a path that swallows the line.
private final class Silent: @unchecked Sendable {
    let listener: NWListener
    private let lock = NSLock()
    private var taken = 0
    private var held: [NWConnection] = []
    var connections: Int { lock.withLock { taken } }

    init() throws {
        listener = try NWListener(using: .tcp, on: .any)
        listener.newConnectionHandler = { [weak self] c in
            guard let self else { return }
            self.lock.withLock { self.taken += 1; self.held.append(c) }
            c.start(queue: .global())
        }
    }

    func start() async throws -> URL {
        try await withCheckedThrowingContinuation { (done: CheckedContinuation<URL, Error>) in
            listener.stateUpdateHandler = { [listener] state in
                switch state {
                case .ready: done.resume(returning: URL(string: "http://127.0.0.1:\(listener.port!.rawValue)")!)
                case .failed(let e): done.resume(throwing: e)
                default: break
                }
            }
            listener.start(queue: .global())
        }
    }

    func stop() { listener.cancel(); lock.withLock { held.forEach { $0.cancel() }; held = [] } }
}

/// A server that opens the line, takes what is asked, and says only what the test tells it to.
private final class Talking: @unchecked Sendable {
    let listener: NWListener
    private let lock = NSLock()
    private var line: NWConnection?
    private var taken = 0
    var asked: Int { lock.withLock { taken } }
    private var refusing = 0
    /// The next requests find their line gone (410).
    func gone(_ times: Int) { lock.withLock { refusing = times } }

    init() throws {
        listener = try NWListener(using: .tcp, on: .any)
        listener.newConnectionHandler = { [weak self] c in
            c.start(queue: .global())
            self?.read(c, Data())
        }
    }

    private func read(_ c: NWConnection, _ before: Data) {
        c.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, _, error in
            guard let self, let data, error == nil else { return }
            let all = before + data
            let text = String(decoding: all, as: UTF8.self)
            guard let end = text.range(of: "\r\n\r\n") else { return self.read(c, all) }
            if text.hasPrefix("GET") {
                self.lock.withLock { self.line = c }
                self.push("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\nevent: hello\ndata: c1\n\n")
                return
            }
            let length = text.lowercased().range(of: #"content-length: \d+"#, options: .regularExpression).flatMap { Int(text.lowercased()[$0].dropFirst(16)) } ?? 0
            guard text[end.upperBound...].utf8.count >= length else { return self.read(c, all) }
            let gone = self.lock.withLock {
                self.taken += 1
                self.refusing -= 1
                return self.refusing >= 0
            }
            c.send(content: Data("HTTP/1.1 \(gone ? "410 Gone" : "204 No Content")\r\nConnection: close\r\n\r\n".utf8), completion: .contentProcessed { _ in c.cancel() })
        }
    }

    func push(_ text: String) { lock.withLock { line }?.send(content: Data(text.utf8), completion: .contentProcessed { _ in }) }

    func start() async throws -> URL {
        try await withCheckedThrowingContinuation { (done: CheckedContinuation<URL, Error>) in
            listener.stateUpdateHandler = { [listener] state in
                switch state {
                case .ready: done.resume(returning: URL(string: "http://127.0.0.1:\(listener.port!.rawValue)")!)
                case .failed(let e): done.resume(throwing: e)
                default: break
                }
            }
            listener.start(queue: .global())
        }
    }

    func stop() { listener.cancel(); lock.withLock { line }?.cancel() }
}

/// A line that is open, with calls that wait 0.4 s for their answer.
private func opened(_ server: Talking) async throws -> (Link, Task<Void, Never>) {
    let link = Link(origin: try await server.start(), token: "k", answer: 0.4)
    let incoming = await link.incoming()
    return (link, Task { for await _ in incoming {} })
}

/// What a call failed with (nil when it didn't).
private func failure(_ call: Task<JSON?, Error>) async -> Link.Failure? {
    do { _ = try await call.value; return nil } catch { return error as? Link.Failure }
}

@Suite("The line, coming back to the app")
struct LinkTests {
    @Test("a line is taken for dead after more than a moment away, or a beat without a word")
    func stale() {
        #expect(!Link.stale(away: 0, quiet: 3))
        #expect(!Link.stale(away: 4, quiet: 24))
        #expect(Link.stale(away: 6, quiet: 1)) // frozen by the system: quiet says nothing yet
        #expect(Link.stale(away: 0, quiet: 26))
        #expect(Link.stale(away: 0, quiet: .infinity)) // no line at all
    }

    @Test("an attempt to open the line that gets no answer is dropped and made again")
    func opening() async throws {
        let server = try Silent()
        let origin = try await server.start()
        defer { server.stop() }
        let link = Link(origin: origin, token: "k", opening: 0.3)
        var down = false
        let started = Date()
        for await incoming in await link.incoming() {
            if case .down = incoming { down = true }
            // Dropped (down), and a second attempt reached the server: not one attempt held for good.
            if down && server.connections >= 2 { break }
            if Date().timeIntervalSince(started) > 20 { break }
        }
        await link.stop()
        #expect(down)
        #expect(server.connections >= 2)
        #expect(Date().timeIntervalSince(started) < 20)
    }

    @Test("a large answer that keeps coming is waited for, however long it takes, and the line counts as alive")
    func slowAnswer() async throws {
        let server = try Talking()
        defer { server.stop() }
        let (link, reader) = try await opened(server)
        let snapshot = Task { try await link.call("snapshot") }
        while server.asked < 1 { try await Task.sleep(nanoseconds: 10_000_000) }
        // Asked behind it: its answer can only come after.
        let behind = Task { try await link.call("x") }
        while server.asked < 2 { try await Task.sleep(nanoseconds: 10_000_000) }
        server.push(#"data: {"id":1,"result":""#)
        for _ in 0..<10 {
            server.push(String(repeating: "a", count: 20 * 1024))
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        #expect(await link.quiet() < 0.4) // not one whole event in a second
        server.push("\"}\n\ndata: {\"id\":2,\"result\":true}\n\n")
        #expect(try await snapshot.value?.plain?.count == 200 * 1024)
        #expect(try await behind.value == .bool(true))
        reader.cancel()
        await link.stop()
    }

    @Test("a snapshot that waits its turn on the server is waited for, and nothing else is")
    func waitsItsTurn() async throws {
        let server = try Talking()
        defer { server.stop() }
        let (link, reader) = try await opened(server)
        let snapshot = Task { try await link.call("snapshot") }
        while server.asked < 1 { try await Task.sleep(nanoseconds: 10_000_000) }
        let other = Task { try await link.call("x") }
        for _ in 0..<10 {
            server.push("event: wait\ndata: \n\n")
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        #expect(await failure(other) == .timeout)
        server.push("data: {\"id\":1,\"result\":true}\n\n")
        #expect(try await snapshot.value == .bool(true))
        reader.cancel()
        await link.stop()
    }

    @Test("a draft is waited for as long as the server may take to write it")
    func waitsForADraft() async throws {
        let server = try Talking()
        defer { server.stop() }
        let (link, reader) = try await opened(server)
        let draft = Task { try await link.call("draftAgent", ["job": .string("x")]) }
        while server.asked < 1 { try await Task.sleep(nanoseconds: 10_000_000) }
        #expect(await failure(Task { try await link.call("x") }) == .timeout)
        server.push("data: {\"id\":1,\"result\":true}\n\n")
        #expect(try await draft.value == .bool(true))
        reader.cancel()
        await link.stop()
    }

    /// A call, answered with this once it reached the server.
    private func answered(_ link: Link, _ server: Talking, _ method: String, _ result: String) async throws -> JSON? {
        let before = server.asked
        let call = Task { try await link.call(method) }
        for _ in 0..<500 where server.asked == before { try await Task.sleep(nanoseconds: 10_000_000) }
        server.push("data: {\"id\":\(before + 1),\"result\":\(result)}\n\n")
        return try await call.value
    }

    @Test("what the server's last state doesn't list is refused here, without asking")
    func notListed() async throws {
        let server = try Talking()
        defer { server.stop() }
        let (link, reader) = try await opened(server)
        let refused = Link.Failure.refused("Isso ainda não está disponível neste servidor.")
        // Nothing is known before the first state: the server itself says.
        #expect(try await answered(link, server, "saveSkill", "true") == .bool(true))
        _ = try await answered(link, server, "snapshot", #"{"postgres":{"methods":["wiki"]}}"#)
        #expect(try await answered(link, server, "wiki", "true") == .bool(true))
        #expect(await failure(Task { try await link.call("saveSkill") }) == refused)
        #expect(server.asked == 3)
        // In the language the app speaks.
        Words.come(from: { WordsTests.spoken ?? .main })
        let english = try WordsTests.language("en", ["Isso ainda não está disponível neste servidor.": "Not here yet"])
        await WordsTests.$spoken.withValue(english) {
            #expect(await failure(Task { try await link.call("saveSkill") }) == .refused("Not here yet"))
        }

        // The list changed, and so does what goes. The state itself is always asked for.
        _ = try await answered(link, server, "snapshot", #"{"postgres":{"methods":["saveSkill"]}}"#)
        #expect(try await answered(link, server, "saveSkill", "true") == .bool(true))
        #expect(await failure(Task { try await link.call("wiki") }) == refused)
        _ = try await answered(link, server, "snapshot", "{}")
        #expect(try await answered(link, server, "wiki", "true") == .bool(true))
        #expect(await failure(Task { try await link.call("agentMemories") }) == refused)
        #expect(server.asked == 7)

        // A new line may lead to another version: what the last one listed is not held against it.
        await link.reconnect()
        #expect(try await answered(link, server, "agentMemories", "true") == .bool(true))
        reader.cancel()
        await link.stop()
    }

    @Test("an answer nothing says is on its way is given up, though the line is alive")
    func noAnswer() async throws {
        let server = try Talking()
        defer { server.stop() }
        let (link, reader) = try await opened(server)
        let started = Date()
        let snapshot = Task { try await link.call("snapshot") }
        let beat = Task { while !Task.isCancelled { server.push("event: ping\ndata: \n\n"); try await Task.sleep(nanoseconds: 50_000_000) } }
        #expect(await failure(snapshot) == .timeout)
        #expect(Date().timeIntervalSince(started) < 5)
        beat.cancel()
        reader.cancel()
        await link.stop()
    }

    @Test("files a person let an agent have go only on the line they were checked on, and anything else goes once more")
    func gone() async throws {
        let server = try Talking()
        let (link, reading) = try await opened(server)
        defer { reading.cancel(); server.stop() }
        for _ in 0..<500 where await link.quiet() == .infinity { try await Task.sleep(nanoseconds: 10_000_000) }
        server.gone(1)
        let files = Task { try await link.call("sendMessage", ["text": .string("read"), "shareFiles": .bool(true)]) }
        #expect(await failure(files) == .gone)
        #expect(server.asked == 1)
        server.gone(1)
        let words = Task { try await link.call("sendMessage", ["text": .string("hi")]) }
        for _ in 0..<500 where server.asked < 3 { try await Task.sleep(nanoseconds: 10_000_000) }
        #expect(server.asked == 3)
        words.cancel()
        await link.stop()
    }

    @Test("with no line, files a person let an agent have don't wait for the next one, and anything else does")
    func filesWithoutALine() async throws {
        let server = try Talking()
        let link = Link(origin: try await server.start(), token: "k", answer: 0.4)
        defer { server.stop() }
        let words = Task { try await link.call("sendMessage", ["text": .string("hi")]) }
        let asked = Date()
        let files = Task { try await link.call("sendMessage", ["text": .string("read"), "shareFiles": .bool(true)]) }
        #expect(await failure(files) == .gone)
        #expect(Date().timeIntervalSince(asked) < 1)
        let incoming = await link.incoming()
        let reading = Task { for await _ in incoming {} }
        defer { reading.cancel() }
        for _ in 0..<500 where server.asked < 1 { try await Task.sleep(nanoseconds: 10_000_000) }
        #expect(server.asked == 1)
        words.cancel()
        await link.stop()
    }

    @Test("with no line, there is nothing to tell the server, and viewing says so")
    func viewingWithoutALine() async {
        let link = Link(origin: URL(string: "http://127.0.0.1:1")!, token: "k")
        #expect(await link.viewing("c1", timeout: 1) == false)
    }
}
