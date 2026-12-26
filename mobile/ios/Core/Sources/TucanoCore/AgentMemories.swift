import Foundation
import Observation

/// What an agent keeps of a conversation this person reads (src/shared/agent-memories.ts AgentMemoryView).
public struct AgentMemory: Decodable, Identifiable, Hashable, Sendable {
    /// What the server takes of its words (AGENT_MEMORY_LIMITS.text), counted as it counts them: in UTF-16.
    public static let limit = 500

    public let id: String
    public let agentId: String
    public let conversationId: String // where it was said, and the only place where it is used
    public private(set) var text: String
    public private(set) var edited: Bool // someone changed it since it was approved
    public private(set) var by: String // who changed it last, or who approved it
    public private(set) var at: Double // …and when
    public private(set) var used: Bool // the agent goes by it: everyone who reads the conversation now could read it then
    public let canEdit: Bool // this person may change it or delete it: the server says so of each one

    enum K: String, CodingKey { case id, agentId, conversationId, text, keptBy, keptAt, editedBy, editedAt, used, canEdit }
    public init(from d: Decoder) throws {
        let c = try d.container(keyedBy: K.self)
        id = try c.decode(String.self, forKey: .id)
        agentId = c.value(.agentId, "")
        conversationId = c.value(.conversationId, "")
        text = c.value(.text, "")
        let editedBy: String? = c.maybe(.editedBy)
        edited = editedBy != nil
        by = editedBy ?? c.value(.keptBy, "")
        at = c.maybe(.editedAt) ?? c.value(.keptAt, 0)
        used = c.value(.used, true)
        canEdit = c.value(.canEdit, false)
    }

    /// Its words on one line, to tell it from another by ear.
    public var brief: String { text.brief }

    /// As the server has it once this person saved these words: in use again, for whoever reads the conversation now.
    mutating func saved(_ words: String, by you: String?) {
        text = words
        edited = true
        by = you ?? by
        at = Date().timeIntervalSince1970 * 1000
        used = true
    }
}

public struct AgentMemoryList: Decodable, Sendable {
    public internal(set) var memories: [AgentMemory]
    public let more: Bool // there are older ones than these

    enum K: String, CodingKey { case memories, more }
    public init(from d: Decoder) throws {
        let c = try d.container(keyedBy: K.self)
        memories = try c.decode([AgentMemory].self, forKey: .memories)
        more = c.value(.more, false)
    }
}

@MainActor
public protocol MemoryServer: AnyObject {
    var you: String? { get } // the person this phone is
    @discardableResult
    func request(_ method: String, _ params: [String: JSON]) async throws -> JSON?
}

/// The memories a screen shows, of every agent or of one: read from the server, changed there and read again. Kept only
/// while the screen is open, never on the phone's disk.
@MainActor @Observable
public final class MemoryShelf {
    /// Nil until the first read.
    public private(set) var list: AgentMemoryList?
    /// The last read didn't come: what shows may be old.
    public private(set) var failed = false
    private let server: any MemoryServer
    private let agentId: String?
    private let turns = Turns()
    /// The one whose words are being changed, and the one asked about before it goes for good.
    public var editing: AgentMemory?
    public var removing: AgentMemory?
    @ObservationIgnored private var reads = Reread()
    @ObservationIgnored private var forgotten = 0
    @ObservationIgnored private var reading: Task<Void, Never>?

    public init(_ server: any MemoryServer, agentId: String? = nil) {
        self.server = server
        self.agentId = agentId
    }

    /// That one has a change on its way.
    public func busy(_ id: String) -> Bool { turns.has(id) }

    /// This phone was signed out: nothing read stays, nor comes in with an answer still on its way.
    public func forget() {
        forgotten += 1
        reads = Reread()
        list = nil
        failed = false
        editing = nil
        removing = nil
    }

    /// This person reads that conversation no more: what is from there goes at once, and the server says what is left.
    public func left(_ conversationId: String) async {
        if editing?.conversationId == conversationId { editing = nil }
        if removing?.conversationId == conversationId { removing = nil }
        if var now = list {
            now.memories.removeAll { $0.conversationId == conversationId }
            list = now
        }
        reads.told()
        await load()
    }

    /// Read from the server: over when nothing is left to read, for everyone who asked meanwhile. A read is shared, so
    /// a screen that goes away doesn't stop it.
    public func load() async {
        if reads.ask() { reading = Task { await read() } }
        await reading?.value
    }

    private func read() async {
        let before = forgotten
        let answer = try? await server.request("agentMemories", ["agentId": agentId.map(JSON.string) ?? .null])
        let read = try? answer?.decode(AgentMemoryList.self)
        guard before == forgotten else { return }
        let (keep, again) = reads.ended()
        if keep, let read { list = read }
        if !again { failed = read == nil }
        if again, reads.ask() { await self.read() }
    }

    /// New words for it: from then on it is for whoever reads the conversation now.
    public func edit(_ memory: AgentMemory, _ text: String) async throws -> Bool {
        try await change(memory.id) {
            try await server.request("editAgentMemory", ["id": .string(memory.id), "text": .string(text)])
        } done: { all in
            for i in all.indices where all[i].id == memory.id { all[i].saved(text, by: server.you) }
        }
    }

    /// Gone for good.
    public func remove(_ memory: AgentMemory) async throws -> Bool {
        try await change(memory.id) {
            try await server.request("removeAgentMemory", ["id": .string(memory.id)])
        } done: { all in all.removeAll { $0.id == memory.id } }
    }

    /// False when that one has a change on its way already. Throws what the server refused. Either way the list is read
    /// again before it lets go.
    private func change(_ id: String, _ ask: @MainActor () async throws -> Void, done: (inout [AgentMemory]) -> Void) async throws -> Bool {
        let went = try await turns.run(id) {
            let before = forgotten
            var refused: Error?
            do {
                try await ask()
                if var now = list {
                    done(&now.memories)
                    list = now
                }
            } catch { refused = error }
            if before == forgotten {
                reads.told()
                await load()
            }
            if let refused { throw refused }
            return true
        }
        return went == true
    }
}
