import Foundation
import Testing
@testable import TucanoCore

/// The line of the invites' tests, with the team of the person.
@MainActor private final class TransferServer: TransferLine {
    let line = InviteServer()
    var agents: [Agent] = [agent("a1", "Ana"), agent("a2", "Bento"), agent("a3", "Caio", archived: true)]
    /// What the team is once read again.
    var after: [Agent]?
    private(set) var reloads = 0
    func request(_ method: String, _ params: [String: JSON]) async throws -> JSON? { try await line.request(method, params) }
    func reload() async -> Bool {
        reloads += 1
        agents = after ?? agents
        return true
    }
}

private func agent(_ id: String, _ name: String, archived: Bool = false) -> Agent { Agent(id: id, name: name, archived: archived) }
private func bytes(_ text: String) -> @Sendable () async throws -> Data { { Data(text.utf8) } }

private let written = #"{"agents":["Ana"],"findings":[{"kind":"secret","text":"senha: ••••","where":"Ana"}],"more":true,"skills":["contas"],"text":"{\"segredo\":1}"}"#
private func preview(_ name: String, was: String? = nil, once: Bool = false) -> String {
    let taken = was.map { #","was":"\#($0)""# } ?? ""
    return #"{\#(once ? #""once":true,"# : "")"agents":[{"effort":"low","handle":"\#(name.lowercased())","instructions":"Responda.","look":{"color":"teal"},"name":"\#(name)","role":"Suporte","skills":["contas"]\#(taken)}],"left":["models","skills"],"skills":[{"body":"1. Some.","description":"Quando pedirem.","name":"contas"}]}"#
}

@MainActor @Suite("Agents taken out in a file")
struct AgentExportTests {
    @Test("starts with the agent of the page, and two taps ask for the file once") func once() async throws {
        let server = TransferServer()
        let desk = ExportDesk(server, first: "a1")
        #expect(desk.choices.map(\.id) == ["a1", "a2"])
        async let first: Void = desk.prepare()
        _ = try await server.line.call(0)
        try await desk.prepare()
        #expect(server.line.methods == ["exportAgents"])
        #expect(server.line.asked[0].params == ["agentIds": .array([.string("a1")])])
        try await server.line.ok(0, written)
        try await first
        let file = try #require(desk.file)
        #expect(file.name == "agent-ana.json" && file.agents == ["Ana"] && file.skills == ["contas"] && file.more)
        #expect(file.text == #"{"segredo":1}"# && file.findings.map(\.text) == ["senha: ••••"] && file.findings[0].kind == "secret")
        #expect(!"\(file)".contains("segredo") && !String(reflecting: file).contains("senha"))
    }

    @Test("says why it is off: no one chosen, or too many") func blocked() async throws {
        let server = TransferServer()
        server.agents = (0...AgentFileLimits.agents).map { agent("b\($0)", "B\($0)") }
        let desk = ExportDesk(server, first: "b0")
        #expect(desk.blocked == nil)
        desk.toggle("b0")
        #expect(desk.blocked == ExportDesk.Block.none)
        for a in server.agents { desk.toggle(a.id) }
        #expect(desk.blocked == .many)
        try await desk.prepare()
        #expect(server.line.asked.isEmpty)
    }

    @Test("an agent archived meanwhile does not go") func archived() async throws {
        let server = TransferServer()
        let desk = ExportDesk(server, first: "a1")
        desk.toggle("a2")
        server.agents = [agent("a1", "Ana", archived: true), agent("a2", "Bento")]
        async let sent: Void = desk.prepare()
        #expect(try await server.line.call(0).params == ["agentIds": .array([.string("a2")])])
        try await server.line.ok(0, written)
        try await sent
    }

    @Test("another choice drops the file, and the answer to the one before") func older() async throws {
        let server = TransferServer()
        let desk = ExportDesk(server, first: "a1")
        async let old: Void = desk.prepare()
        _ = try await server.line.call(0)
        desk.toggle("a2")
        #expect(!desk.preparing)
        async let both: Void = desk.prepare()
        try await server.line.ok(1, written.replacingOccurrences(of: #"["Ana"]"#, with: #"["Ana","Bento"]"#))
        try await both
        try await server.line.ok(0, written)
        try await old
        #expect(desk.file?.name == "agents.json" && desk.file?.agents == ["Ana", "Bento"])
        desk.toggle("a2")
        #expect(desk.file == nil)
    }

    @Test("the server's no goes up and lets go; one after the desk closed goes nowhere") func refusedAndClosed() async throws {
        let server = TransferServer()
        let desk = ExportDesk(server, first: "a1")
        let first = Task { try await desk.prepare() }
        try await server.line.fail(0, offline: false)
        await #expect(throws: No.self) { try await first.value }
        #expect(!desk.preparing)
        let second = Task { try await desk.prepare() }
        _ = try await server.line.call(1)
        desk.close()
        try await server.line.fail(1, offline: true)
        try await second.value
        try await desk.prepare()
        #expect(server.line.asked.count == 2 && desk.file == nil && !desk.preparing)
    }

    @Test("the name follows the page, and never brings a path") func names() {
        #expect(AgentFile.fileName(["ana"]) == "agent-ana.json")
        for handles in [["ana", "bento"], ["../x"], [""]] { #expect(AgentFile.fileName(handles) == "agents.json") }
    }
}

@MainActor @Suite("Agents brought in from a file")
struct AgentImportTests {
    private func previewed(_ server: TransferServer = TransferServer(), once: Bool = false) async throws -> (TransferServer, ImportDesk) {
        let desk = ImportDesk(server)
        async let reading: Void = desk.pick(size: 7, bytes(#"{"a":1}"#))
        try await server.line.ok(0, preview("Faro", was: "Fado", once: once))
        try await reading
        return (server, desk)
    }

    @Test("shows all that comes and what stays out, and saves nothing by itself") func shows() async throws {
        let (server, desk) = try await previewed()
        #expect(server.line.methods == ["previewAgentFile"] && server.line.asked[0].params == ["text": .string(#"{"a":1}"#)])
        let brings = try #require(desk.preview)
        let a = try #require(brings.agents.first)
        #expect(a.name == "Faro" && a.handle == "faro" && a.role == "Suporte" && a.effort == "low" && a.instructions == "Responda.")
        #expect(a.skills == ["contas"] && a.was == "Fado" && a.face.color == "teal")
        #expect(brings.skills.map(\.body) == ["1. Some."] && brings.skills[0].about == "Quando pedirem." && brings.skills[0].was == nil)
        #expect(brings.left == ["models", "skills"])
        #expect(!String(reflecting: a).contains("Responda") && !"\(brings)".contains("Responda") && !"\(brings.skills[0])".contains("Some"))
    }

    @Test("two taps import the same text once, and it says who came") func once() async throws {
        let (server, desk) = try await previewed()
        async let first: Void = desk.confirm()
        let params = try await server.line.call(1).params
        #expect(params["text"] == .string(#"{"a":1}"#) && Set(params.keys) == ["clientId", "text"])
        #expect(params["clientId"]?.text?.wholeMatch(of: /[\x21-\x7e]{1,100}/) != nil)
        try await desk.confirm()
        try await server.line.ok(1, #"{"agents":[{"id":"n1","name":"Faro"}],"skills":1}"#)
        try await first
        #expect(desk.done?.map(\.id) == ["n1"])
        try await desk.confirm()
        #expect(server.line.methods == ["previewAgentFile", "importAgentFile"])
    }

    @Test("another file drops the preview at once, and the older answer comes to nothing") func older() async throws {
        let (server, desk) = try await previewed()
        async let second: Void = desk.pick(size: nil, bytes("segundo"))
        _ = try await server.line.call(1)
        #expect(desk.preview == nil && desk.reading)
        try await desk.confirm()
        async let third: Void = desk.pick(size: nil, bytes("terceiro"))
        try await server.line.ok(2, preview("Terceiro"))
        try await third
        try await server.line.fail(1, offline: false)
        try await second
        #expect(desk.preview?.agents[0].name == "Terceiro" && !desk.reading)
        async let sent: Void = desk.confirm()
        #expect(try await server.line.call(3).params["text"] == .string("terceiro"))
        try await server.line.ok(3, #"{"agents":[],"skills":0}"#)
        try await sent
    }

    @Test("an older preview that comes well after the newer one changes nothing") func olderSucceeds() async throws {
        let server = TransferServer()
        let desk = ImportDesk(server)
        async let first: Void = desk.pick(size: nil, bytes("velho"))
        _ = try await server.line.call(0)
        async let second: Void = desk.pick(size: nil, bytes("novo"))
        _ = try await server.line.call(1)
        try await server.line.ok(0, preview("Velho"))
        try await first
        #expect(desk.preview == nil && desk.reading)
        try await server.line.ok(1, preview("Novo"))
        try await second
        async let third: Void = desk.pick(size: nil, bytes("velho"))
        _ = try await server.line.call(2)
        async let last: Void = desk.pick(size: nil, bytes("novo"))
        try await server.line.ok(3, preview("Novo"))
        try await last
        try await server.line.ok(2, preview("Velho"))
        try await third
        #expect(desk.preview?.agents[0].name == "Novo" && !desk.reading)
        async let sent: Void = desk.confirm()
        #expect(try await server.line.call(4).params["text"] == .string("novo"))
        try await server.line.ok(4, #"{"agents":[],"skills":0}"#)
        try await sent
    }

    @Test("nothing is imported while a preview is on its way, and no file is picked while an import is") func oneAtATime() async throws {
        let (server, desk) = try await previewed()
        async let again: Void = desk.recheck()
        _ = try await server.line.call(1)
        let early = Task { try await desk.confirm() }
        for _ in 0..<50 { await Task.yield() }
        #expect(server.line.methods == ["previewAgentFile", "previewAgentFile"])
        try await server.line.ok(1, preview("Faro"))
        try await again
        try await early.value
        async let sent: Void = desk.confirm()
        _ = try await server.line.call(2)
        let other = Task { try await desk.pick(size: nil, bytes("outro")) }
        for _ in 0..<50 { await Task.yield() }
        #expect(server.line.methods == ["previewAgentFile", "previewAgentFile", "importAgentFile"])
        #expect(desk.sending && desk.preview?.agents[0].name == "Faro")
        try await server.line.ok(2, #"{"agents":[{"id":"n1","name":"Faro"}],"skills":1}"#)
        try await sent
        try await other.value
        #expect(desk.done?.map(\.id) == ["n1"])
    }

    @Test("a file too big is not even read, nor one with too much text sent") func tooBig() async throws {
        let server = TransferServer()
        let desk = ImportDesk(server)
        await #expect(throws: FileProblem.long) { try await desk.pick(size: AgentFileLimits.bytes + 1) { throw FileProblem.unread } }
        await #expect(throws: FileProblem.long) { try await desk.pick(size: nil, bytes(String(repeating: "a", count: AgentFileLimits.text + 1))) }
        await #expect(throws: FileProblem.unread) { try await desk.pick(size: nil) { throw URLError(.cannotOpenFile) } }
        #expect(server.line.asked.isEmpty && !desk.reading)
    }

    @Test("the server's reason goes up, and another file can be picked") func bad() async throws {
        let server = TransferServer()
        let desk = ImportDesk(server)
        let bad = Task { try await desk.pick(size: nil, bytes("\u{FEFF}corrompido")) }
        #expect(try await server.line.call(0).params == ["text": .string("corrompido")])
        try await server.line.fail(0, offline: false)
        await #expect(throws: No.self) { try await bad.value }
        #expect(desk.preview == nil && !desk.reading)
    }

    @Test("the server's no to the import leaves the preview, to try again") func refusedImport() async throws {
        let (server, desk) = try await previewed()
        let first = Task { try await desk.confirm() }
        try await server.line.fail(1, offline: false)
        await #expect(throws: No.self) { try await first.value }
        #expect(!desk.sending && !desk.unsure && desk.preview != nil)
        async let again: Void = desk.confirm()
        try await server.line.ok(2, #"{"agents":[{"id":"n1","name":"Faro"}],"skills":0}"#)
        try await again
        #expect(desk.done != nil)
    }

    @Test("an answer lost after it came in: the team says so") func lostButDone() async throws {
        let (server, desk) = try await previewed()
        server.after = server.agents + [agent("n1", "Faro")]
        async let sent: Void = desk.confirm()
        try await server.line.fail(1, offline: true)
        try await sent
        #expect(server.reloads == 1 && desk.done?.map(\.id) == ["n1"] && !desk.unsure)
    }

    @Test("an answer that no one can read, and a team that does not say: nothing goes again until a new preview") func doubt() async throws {
        let (server, desk) = try await previewed()
        async let sent: Void = desk.confirm()
        try await server.line.ok(1, #""?""#)
        try await sent
        #expect(desk.unsure && !desk.sending && desk.done == nil)
        try await desk.confirm()
        #expect(server.line.asked.count == 2)
        // Asking again fails: the doubt stays.
        let lost = Task { try await desk.recheck() }
        try await server.line.fail(2, offline: true)
        await #expect(throws: No.self) { try await lost.value }
        #expect(desk.unsure && desk.preview != nil)
        async let again: Void = desk.recheck()
        _ = try await server.line.call(3)
        try await desk.recheck()
        #expect(server.line.asked.count == 4)
        try await server.line.ok(3, preview("Faro 2", was: "Faro"))
        try await again
        #expect(!desk.unsure && desk.preview?.agents[0].was == "Faro")
    }

    @Test("an import asked again carries the same id, until it is answered") func again() async throws {
        let (server, desk) = try await previewed(once: true)
        let id = try await lost(server, desk, 1)
        #expect(desk.unsure && desk.repeats && desk.done == nil)
        async let second: Void = desk.confirm()
        #expect(try await server.line.call(2).params == ["clientId": id, "text": .string(#"{"a":1}"#)])
        try await desk.confirm()
        #expect(server.line.asked.count == 3 && desk.sending)
        try await server.line.ok(2, #"{"agents":[{"id":"n1","name":"Faro"}],"skills":1}"#)
        try await second
        #expect(!desk.unsure && desk.done?.map(\.id) == ["n1"])
    }

    @Test("asked again and refused, it still may have come in the first time") func againRefused() async throws {
        let (server, desk) = try await previewed(once: true)
        _ = try await lost(server, desk, 1)
        let second = Task { try await desk.confirm() }
        try await server.line.fail(2, offline: false)
        await #expect(throws: No.self) { try await second.value }
        #expect(desk.unsure && !desk.sending && desk.done == nil)
        // What the team shows settles it, and who was there before the first try still does not.
        server.agents.append(agent("n1", "Faro"))
        desk.look()
        #expect(desk.done?.map(\.id) == ["n1"])
    }

    @Test("the team that came between two tries settles it too") func between() async throws {
        let (server, desk) = try await previewed(once: true)
        _ = try await lost(server, desk, 1)
        server.agents.append(agent("n1", "Faro"))
        _ = try await lost(server, desk, 2)
        #expect(desk.done?.map(\.id) == ["n1"])
    }

    @Test("a server that fails leaves it in doubt, and one that explains is a no") func failed() async throws {
        let (server, desk) = try await previewed(once: true)
        async let sent: Void = desk.confirm()
        try await server.line.fail(1, offline: false, code: "failed")
        try await sent
        #expect(desk.unsure && !desk.sending && server.reloads == 1)
        let (other, refusing) = try await previewed()
        let explained = Task { try await refusing.confirm() }
        try await other.line.fail(1, offline: false, code: "limit")
        await #expect(throws: No.self) { try await explained.value }
        #expect(!refusing.unsure)
    }

    @Test("the same file picked again in the doubt is the same import, unless its names are taken by now",
          arguments: [(#"{"a":1}"#, "Faro", true), (#"{"a":1}"#, "Faro 2", false), (#"{"b":1}"#, "Faro", false)])
    func pickedAgain(_ text: String, _ name: String, _ same: Bool) async throws {
        let (server, desk) = try await previewed(once: true)
        let id = try await lost(server, desk, 1)
        async let picking: Void = desk.pick(size: nil, bytes(text))
        try await server.line.ok(2, preview(name, once: true))
        try await picking
        #expect(!desk.unsure)
        let next = try await lost(server, desk, 3)
        #expect((next == id) == same)
    }

    @Test("a no after the same file was picked again does not let it in twice") func pickedAndRefused() async throws {
        let (server, desk) = try await previewed(once: true)
        let id = try await lost(server, desk, 1)
        async let picking: Void = desk.pick(size: nil, bytes(#"{"a":1}"#))
        try await server.line.ok(2, preview("Faro", once: true))
        try await picking
        // The server was too busy to even look at it.
        let second = Task { try await desk.confirm() }
        try await server.line.fail(3, offline: false)
        await #expect(throws: No.self) { try await second.value }
        let next = try await lost(server, desk, 4)
        #expect(next == id)
    }

    @Test("two imports have two ids") func twoIds() async throws {
        let (one, first) = try await previewed()
        let (two, second) = try await previewed()
        let (a, b) = (try await lost(one, first, 1), try await lost(two, second, 1))
        #expect(a != nil && a != b)
    }

    /// Asks for the import, the nth call, and loses its answer. The id it went with.
    private func lost(_ server: TransferServer, _ desk: ImportDesk, _ n: Int) async throws -> JSON? {
        async let sent: Void = desk.confirm()
        let id = try await server.line.call(n).params["clientId"]
        try await server.line.fail(n, offline: true)
        try await sent
        return id
    }

    @Test("the team arrives later and settles the doubt; one who was there before does not") func later() async throws {
        let server = TransferServer()
        server.agents = [agent("old", "Faro")]
        let (_, desk) = try await previewed(server)
        async let sent: Void = desk.confirm()
        try await server.line.fail(1, offline: true)
        try await sent
        desk.look()
        #expect(desk.unsure && desk.done == nil)
        server.agents.append(agent("n1", "Faro"))
        desk.look()
        #expect(!desk.unsure && desk.done?.map(\.id) == ["n1"])
    }

    @Test("only some of them in the team is not an import done") func some() async throws {
        let server = TransferServer()
        let desk = ImportDesk(server)
        async let reading: Void = desk.pick(size: nil, bytes("dois"))
        let row = { (name: String) in #"{"effort":"low","handle":"\#(name.lowercased())","instructions":"","look":{},"name":"\#(name)","role":"","skills":[]}"# }
        try await server.line.ok(0, #"{"agents":[\#(row("Faro")),\#(row("Gil"))],"left":[],"skills":[]}"#)
        try await reading
        server.after = server.agents + [agent("n1", "Faro")]
        async let sent: Void = desk.confirm()
        try await server.line.fail(1, offline: true)
        try await sent
        #expect(desk.unsure && desk.done == nil)
        server.agents.append(agent("n2", "Gil"))
        desk.look()
        #expect(desk.done?.map(\.id) == ["n1", "n2"])
    }

    @Test("closed (signed out, or no longer allowed), nothing stays and nothing comes back") func closed() async throws {
        let (server, desk) = try await previewed()
        async let sent: Void = desk.confirm()
        _ = try await server.line.call(1)
        desk.close()
        #expect(desk.preview == nil && !desk.sending && !desk.unsure)
        try await server.line.ok(1, #"{"agents":[{"id":"n1","name":"Faro"}],"skills":0}"#)
        try await sent
        #expect(desk.done == nil)
        try await desk.pick(size: nil, bytes("x"))
        #expect(server.line.asked.count == 2)
    }
}

@Suite("The words of a file on screen")
struct AgentFileTextTests {
    @Test("a name can not pass for a line of the app") func oneLineOnly() {
        #expect(oneLine("  Faro\n\n Nada foi salvo\t ainda ") == "Faro Nada foi salvo ainda")
    }

    @Test("what is cut says there is more, and the whole comes in pieces") func cut() {
        #expect(excerpt("curto") == Excerpt(text: "curto", more: false))
        #expect(excerpt("1\n2\n3", lines: 2) == Excerpt(text: "1\n2", more: true))
        #expect(excerpt("ab😀cd", lines: 9, length: 3) == Excerpt(text: "ab", more: true))
        let text = String(repeating: "palavra ", count: 400) + "\n" + String(repeating: "😀", count: 1500) + "\nfim"
        let parts = pieces(text, size: 1000)
        #expect(parts.joined() == text && parts.allSatisfy { $0.utf16.count <= 1000 } && pieces("").isEmpty)
    }

    @Test("a cut inside what is drawn as one letter loses nothing", arguments: ["👩‍👩‍👧‍👦👩‍👩‍👧‍👦", "🇧🇷🇧🇷🇧🇷", "e\u{301}\u{302}\u{303}a", "a\r\nb\r\n", "👍🏽👍🏽", "नमस्ते", "\u{1112}\u{1161}\u{11AB}\u{1100}", "ab😀cd"])
    func composed(_ text: String) {
        for size in 2...text.utf16.count {
            let start = excerpt(text, lines: 99, length: size).text
            #expect(start.utf16.count <= size && Array(text.utf16).starts(with: Array(start.utf16)))
            let parts = pieces(text, size: size)
            #expect(parts.allSatisfy { $0.utf16.count <= size } && parts.flatMap { Array($0.utf16) } == Array(text.utf16))
        }
    }

    @Test("one letter with accents without end is cut like any long text") func accents() {
        let text = "a" + String(repeating: "\u{301}", count: 900_000)
        let start = excerpt(text)
        #expect(start.more && start.text.utf16.count == 700)
        let parts = pieces(text)
        #expect(parts.allSatisfy { $0.utf16.count <= 2000 })
        #expect(parts.reduce(0) { $0 + $1.utf16.count } == 900_001)
    }
}

@Suite("The files of agents on this phone")
struct AgentFilesOnDiskTests {
    private func names(_ folder: URL) -> [String] { (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? [] }

    @Test("a file shared stays until its own time is over, whatever is exported meanwhile") func later() async throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let read = { (file: URL) in try? String(contentsOf: file, encoding: .utf8) }
        let first = try ExportFile.write("agent-ana.json", "um", in: folder)
        let second = try ExportFile.write("agent-ana.json", "dois", in: folder)
        #expect(first.lastPathComponent == "agent-ana.json" && second.lastPathComponent == "agent-ana.json")
        #expect(read(first) == "um" && read(second) == "dois")
        await ExportFile.erase(first, after: .zero)
        #expect(read(first) == nil && read(second) == "dois" && names(folder).count == 1)
        #expect(ExportFile.grace == .seconds(60))
    }

    @Test("signing out, or the app closed and opened, takes all of them out without waiting") func erased() async throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let files = try ["um", "dois"].map { try ExportFile.write("agents.json", $0, in: folder) }
        ExportFile.erase(folder)
        #expect(!FileManager.default.fileExists(atPath: folder.path))
        // The one whose time was still counting has nothing left to take.
        await ExportFile.erase(files[0], after: .zero)
        #expect(!FileManager.default.fileExists(atPath: folder.path))
    }

    @Test("a file is read up to the limit and one byte, which says it is too big") func limit() throws {
        let file = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: file) }
        try Data(count: AgentFileLimits.bytes + 500).write(to: file)
        #expect(try PickedFile.read(file).count == AgentFileLimits.bytes + 1)
        try Data("{}".utf8).write(to: file)
        #expect(try PickedFile.read(file) == Data("{}".utf8))
    }
}
