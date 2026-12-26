import Foundation
import Testing
@testable import TucanoCore

/// The server, answering each call only when the test says so.
@MainActor
private final class FakeServer: SourcesServer {
    struct Lost: Error {}
    var routines: [Routine] = []
    var served = true
    private(set) var calls: [(method: String, params: [String: JSON])] = []
    private var waiting: [Int: CheckedContinuation<JSON?, Error>] = [:]

    var servesSources: Bool { served }
    func request(_ method: String, _ params: [String: JSON]) async throws -> JSON? {
        calls.append((method, params))
        let n = calls.count - 1
        return try await withCheckedThrowingContinuation { waiting[n] = $0 }
    }
    /// The nth call went out.
    func sent(_ n: Int) async { for _ in 0..<1000 where waiting[n] == nil { await Task.yield() } }
    private func call(_ n: Int) async throws -> CheckedContinuation<JSON?, Error> {
        await sent(n)
        let call = waiting.removeValue(forKey: n)
        return try #require(call)
    }
    func answer(_ n: Int, _ json: String?) async throws {
        let value = try json.map { try JSONDecoder().decode(JSON.self, from: Data($0.utf8)) }
        try await call(n).resume(returning: value)
        await settle()
    }
    func lose(_ n: Int) async throws {
        try await call(n).resume(throwing: Lost())
        await settle()
    }
}

/// Whatever had to run has run.
@MainActor private func settle() async { for _ in 0..<100 { await Task.yield() } }

private func read<T: Decodable>(_ json: String, as type: T.Type = T.self) throws -> T { try JSONDecoder().decode(T.self, from: Data(json.utf8)) }

/// What a routine can look up by itself, as whoever opens it reads it (RoutineSources.test.ts).
@Suite("What a routine can look up, in words")
struct RoutineSourcesWordsTests {
    private let pt = Locale(identifier: "pt-BR")
    private func said(_ json: String, shared: Bool = false) throws -> RoutineSources.Said { try read(json, as: RoutineSources.self).said(shared: shared, locale: pt) }

    @Test("each kind in the order the server gives, and the services apart: a run reads one or the other")
    func words() throws {
        let all = try said(#"{"kinds":["wiki","documents","skills","threads","services"],"services":["Agenda","Tracker"]}"#)
        #expect(all.text == "Sozinha, ela pode consultar a wiki, documentos, skills e threads anteriores daqui ou um dos serviços Agenda e Tracker.")
        #expect(all.note == "Só lê, e o acesso é conferido a cada execução.")
        #expect(all.whole == "\(all.text) \(all.note ?? "")")
        #expect(try said(#"{"kinds":["services"],"services":["Agenda"]}"#).text == "Sozinha, ela pode consultar o serviço Agenda.")
        #expect(try said(#"{"kinds":["wiki","services"]}"#).text == "Sozinha, ela pode consultar a wiki ou um serviço conectado.")
        #expect(try said(#"{"kinds":["services"],"services":[]}"#).text == "Sozinha, ela pode consultar um serviço conectado.")
    }

    @Test("none, a review of the team's and a review of their own are three texts")
    func three() throws {
        let none = try said(#"{"kinds":[]}"#), teams = try said(#"{"kinds":[],"review":true}"#, shared: true), own = try said(#"{"kinds":[],"review":true}"#)
        #expect(none == .init(text: "Ela não tem nenhuma fonte para consultar sozinha."))
        #expect(teams == .init(text: "Quem salvou esta rotina por último não pode mais rodá-la. Um administrador precisa revisar e salvar."))
        #expect(own == .init(text: "Você não tem mais permissão para chamar este agente aqui, e a rotina não roda sem ela."))
    }

    @Test("a kind this app doesn't know is said, once, and hides none of the others")
    func unknown() throws {
        #expect(try said(#"{"kinds":["wiki","calendar","weather","services"]}"#).text == "Sozinha, ela pode consultar a wiki e outra fonte que este app ainda não conhece ou um serviço conectado.")
    }
}

@MainActor
@Suite("What a routine can look up, read from the server")
struct RoutineSourcesTests {
    private let wiki = #"{"kinds":["wiki"]}"#
    private let documents = #"{"kinds":["documents"]}"#

    private func routine(_ more: String = #""agentId":"cedar","conversationId":"garden","scope":"channel""#) throws -> Routine { try read(#"{"id":"weekly",\#(more)}"#) }
    private func event(_ json: String) throws -> Event {
        guard case .event(let e)? = Incoming.parse(event: "message", data: #"{"event":\#(json)}"#) else { throw FakeServer.Lost() }
        return e
    }
    private func garden(_ more: String = "") throws -> Conversation { try read(#"{"id":"garden","kind":"channel","name":"garden","members":["cedar"]\#(more)}"#) }

    /// Open, with its first read on the way.
    private func opened() async throws -> (FakeServer, SourcesShelf) {
        let server = FakeServer()
        server.routines = [try routine()]
        let shelf = SourcesShelf(server, server.routines[0])
        Task { await shelf.load() }
        await server.sent(0)
        return (server, shelf)
    }
    private func shelf(with answer: String) async throws -> (FakeServer, SourcesShelf) {
        let (server, shelf) = try await opened()
        try await server.answer(0, answer)
        return (server, shelf)
    }

    @Test("by the routine's id, and waits until it answers")
    func reads() async throws {
        let (server, shelf) = try await opened()
        #expect(server.calls.map(\.method) == ["routineSources"] && server.calls[0].params == ["id": .string("weekly")])
        #expect(shelf.sources == nil && !shelf.failed)
        try await server.answer(0, #"{"kinds":["wiki","services"],"services":["Agenda"]}"#)
        #expect(shelf.sources?.kinds == ["wiki", "services"] && shelf.sources?.services == ["Agenda"] && shelf.sources?.review == false)
    }

    @Test("nothing is asked of a server that doesn't answer it")
    func unserved() async throws {
        let server = FakeServer()
        server.served = false
        let shelf = SourcesShelf(server, try routine())
        await shelf.load()
        shelf.heard(.routinesChanged, before: nil)
        await settle()
        #expect(server.calls.isEmpty && shelf.sources == nil && !shelf.failed)
    }

    @Test("an answer that says nothing isn't none", arguments: [nil, "{}", #"{"kinds":"wiki"}"#, "[]"])
    func unreadable(_ answer: String?) async throws {
        let (server, shelf) = try await opened()
        try await server.answer(0, answer)
        #expect(shelf.sources == nil && shelf.failed)
    }

    @Test("a failure takes away what was said before, and trying again brings it")
    func fails() async throws {
        let (server, shelf) = try await shelf(with: wiki)
        shelf.heard(.routinesChanged, before: nil)
        await server.sent(1)
        #expect(shelf.sources?.kinds == ["wiki"]) // the last answer stays while the next one is on its way
        try await server.lose(1)
        #expect(shelf.sources == nil && shelf.failed)
        Task { await shelf.load() }
        try await server.answer(2, #"{"kinds":[]}"#)
        #expect(shelf.sources?.kinds == [] && !shelf.failed)
    }

    @Test("news while a read is on its way: its answer is old, and one more read brings the last")
    func overlapping() async throws {
        let (server, shelf) = try await opened()
        for _ in 0..<5 { shelf.heard(.routinesChanged, before: nil) }
        try await server.answer(0, wiki)
        #expect(shelf.sources == nil && server.calls.count == 2)
        try await server.answer(1, documents)
        #expect(shelf.sources?.kinds == ["documents"] && server.calls.count == 2)
    }

    @Test("a new line reads at once, whatever a read from before does")
    func reconnected() async throws {
        let (server, shelf) = try await opened()
        Task { await shelf.load() }
        try await server.answer(1, documents)
        try await server.answer(0, wiki)
        #expect(shelf.sources?.kinds == ["documents"])
    }

    @Test("the line comes back without the routine: what was read goes before the server answers")
    func lostMeanwhile() async throws {
        let (server, shelf) = try await shelf(with: wiki)
        Task { await shelf.load() }
        await server.sent(1)
        #expect(shelf.sources?.kinds == ["wiki"])
        server.routines = []
        Task { await shelf.load() }
        await server.sent(2)
        #expect(shelf.sources == nil && !shelf.failed)
    }

    @Test("signed out, nothing stays, nor comes with an answer still on its way")
    func signedOut() async throws {
        let (server, shelf) = try await shelf(with: wiki)
        shelf.heard(.docs, before: nil)
        await server.sent(1)
        shelf.forget()
        #expect(shelf.sources == nil && !shelf.failed)
        try await server.answer(1, documents)
        #expect(shelf.sources == nil && !shelf.failed)
        // A read asked just before the sign-out, and not sent yet, doesn't go.
        shelf.heard(.docs, before: nil)
        shelf.forget()
        await settle()
        #expect(server.calls.count == 2)
        // Nor does a read that never ended keep the next session from reading.
        Task { await shelf.load() }
        try await server.answer(2, wiki)
        #expect(shelf.sources?.kinds == ["wiki"])
    }

    @Test("the review is of the team's or of their own, as the list has the routine now")
    func shared() async throws {
        let (server, shelf) = try await shelf(with: #"{"kinds":[],"review":true}"#)
        #expect(shelf.shared)
        server.routines = [try routine(#""agentId":"cedar","conversationId":"garden","scope":"me""#)]
        #expect(!shelf.shared)
        server.routines = []
        #expect(!shelf.shared)
    }

    @Test("a routine, a service, a folder, the skills or its agent changed: read again, with the last answer in view",
          arguments: [#"{"type":"routines_changed"}"#, #"{"type":"connections"}"#, #"{"type":"docs"}"#, #"{"type":"skills_changed"}"#, #"{"type":"agent","agent":{"id":"cedar","name":"cedar"}}"#,
                      #"{"type":"routine","routine":{"id":"weekly","agentId":"cedar","conversationId":"garden","scope":"channel"}}"#])
    func again(_ news: String) async throws {
        let (server, shelf) = try await shelf(with: wiki)
        shelf.heard(try event(news), before: nil)
        await settle()
        #expect(shelf.sources?.kinds == ["wiki"] && server.calls.count == 2)
    }

    @Test("their access may have changed: what was read goes at once, and the server says what is left",
          arguments: [#"{"type":"people","people":[]}"#, #"{"type":"agent_access","access":{}}"#, #"{"type":"conversation_removed","id":"garden"}"#,
                      #"{"type":"conversation","conversation":{"id":"garden","kind":"channel","name":"garden","members":["cedar"],"people":[{"id":"a","since":2}]}}"#,
                      #"{"type":"agent","agent":{"id":"cedar","name":"cedar","archived":true}}"#, #"{"type":"agent","agent":{"id":"cedar","name":"cedar","deleted":true}}"#, #"{"type":"routine_removed","id":"weekly"}"#])
    func withdrawn(_ news: String) async throws {
        let (server, shelf) = try await shelf(with: wiki)
        shelf.heard(try event(news), before: try garden(#","people":[{"id":"a","since":1}]"#))
        #expect(shelf.sources == nil && !shelf.failed)
        try await server.lose(1) // whoever lost it gets the refusal of the page: not "none"
        #expect(shelf.sources == nil && shelf.failed && server.calls.count == 2)
    }

    @Test("another reader of its channel is any change of these",
          arguments: [#""kind":"dm""#, #""name":"orchard""#, #""owner":"ana""#, #""archived":true"#, #""pair":true"#, #""createdBy":"ana""#, #""members":["cedar","fern"]"#, #""people":[{"id":"a","since":1}]"#])
    func audience(_ change: String) async throws {
        let key = change.prefix { $0 != ":" }
        let same = [#""kind":"channel""#, #""name":"garden""#, #""members":["cedar"]"#].filter { !$0.hasPrefix(key) }
        let changed = #"{"type":"conversation","conversation":{"id":"garden",\#((same + [change]).joined(separator: ","))}}"#
        let (server, shelf) = try await shelf(with: wiki)
        shelf.heard(try event(changed), before: try garden())
        await settle()
        #expect(shelf.sources == nil && server.calls.count == 2)
    }

    @Test("an answer from before the access changed doesn't come back")
    func stale() async throws {
        let (server, shelf) = try await shelf(with: wiki)
        shelf.heard(.routinesChanged, before: nil)
        await server.sent(1)
        shelf.heard(try event(#"{"type":"people","people":[]}"#), before: nil)
        try await server.answer(1, wiki)
        #expect(shelf.sources == nil && server.calls.count == 3)
    }

    @Test("a message counted in its channel, and what is of others: nothing is asked",
          arguments: [#"{"type":"conversation","conversation":{"id":"garden","kind":"channel","name":"garden","members":["cedar"],"unread":3}}"#,
                      #"{"type":"agent","agent":{"id":"fern","name":"fern"}}"#, #"{"type":"conversation_removed","id":"other"}"#, #"{"type":"routine_removed","id":"later"}"#])
    func others(_ news: String) async throws {
        let (server, shelf) = try await shelf(with: wiki)
        shelf.heard(try event(news), before: try garden())
        await settle()
        #expect(shelf.sources?.kinds == ["wiki"] && server.calls.count == 1)
    }
}

/// The app around it has no test of its own: these hold its source to what the shelf counts on.
@Suite("What a routine can look up, in the app")
struct RoutineSourcesAppTests {
    private func source(_ name: String) throws -> String {
        try String(contentsOf: URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../../Tucano/\(name)").standardizedFileURL, encoding: .utf8)
    }
    /// These, one after the other.
    private func inOrder(_ text: String, _ parts: String...) -> Bool {
        var rest = text[...]
        for part in parts {
            guard let found = rest.range(of: part) else { return false }
            rest = rest[found.upperBound...]
        }
        return true
    }

    @Test("the Store asks only a server that lists it, and tells the shelf of the sign-out, the line and the news")
    func store() throws {
        let store = try source("Store.swift")
        #expect(store.contains("private var onPostgres: Bool { served.methods != nil }"))
        #expect(store.contains(#"var servesSources: Bool { onPostgres && serves("routineSources") }"#))
        #expect(inOrder(store, "var phase", "didSet", "for shelf in sources.allObjects { shelf.forget() }", "conversations = []"))
        #expect(inOrder(store, "phase = .live", "for shelf in sources.allObjects { Task { await shelf.load() } }", "offline.cache(snap)"))
        #expect(inOrder(store, "private func apply(_ e: Event) {", "for shelf in sources.allObjects { if case .conversation(let c) = e { shelf.heard(e, before: conversation(c.id)) } else { shelf.heard(e, before: nil) } }", "switch e {"))
        #expect(inOrder(store, "func sourcesShelf(", "sources.add(shelf)", "if phase == .live { Task { await shelf.load() } }", "return shelf"))
    }

    @Test("the screen says a failure before anything else, and only whoever may change a routine gets its form")
    func screens() throws {
        let part = try source("RoutineSources.swift")
        #expect(part.contains("func opens(_ r: Routine) -> Bool { canEdit(r) || servesSources }"))
        #expect(inOrder(part, "if let shelf, store.servesSources {", "if shelf.failed {", "Não consegui carregar esta parte.", "} else if let said"))
        #expect(part.contains("if edits ?? store.canEdit(routine) { RoutineEditor(existing: routine) } else { RoutineSourcesSheet(routine: routine) }"))
        #expect(part.contains("shelf = store.sourcesShelf(routine)"))
        let lists = try source("Screens.swift")
        #expect(!lists.contains("RoutineEditor(existing: $0)"))
        #expect(lists.components(separatedBy: "OpenRoutine(routine: $0)").count == 3 && lists.components(separatedBy: "if store.opens(r) {").count == 3)
        #expect(try source("RoutineEditor.swift").contains(".routineSources($sources, of: existing)"))
    }
}
