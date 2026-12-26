import Foundation


/// One call to the server: its name, and what it reads (src/shared/rpc-shapes.ts). The Store sends it and says how it
/// went; what goes in it is decided here, where it has tests.
public struct ServerCall: Hashable, Sendable {
    public let method: String
    public let params: [String: JSON]
    init(_ method: String, _ params: [String: JSON] = [:]) { self.method = method; self.params = params }
}

extension Link {
    @discardableResult
    public func call(_ c: ServerCall) async throws -> JSON? { try await call(c.method, c.params) }
    public func call<T: Decodable>(_ c: ServerCall, as type: T.Type) async throws -> T { try await call(c.method, c.params, as: type) }
}

// messages
extension ServerCall {
    public static func sendMessage(_ text: String, to conversationId: String, thread: String?) -> Self {
        var p: [String: JSON] = ["conversationId": .string(conversationId), "text": .string(text)]
        if let thread { p["threadId"] = .string(thread) }
        return ServerCall("sendMessage", p)
    }
    /// One that was waiting, with its files.
    public static func sendMessage(_ waiting: PendingSend) -> Self { ServerCall("sendMessage", waiting.params) }
    /// The ones before a moment. `through`: back to this message, however many that is.
    public static func olderMessages(_ conversationId: String, before: Double, through: String?) -> Self {
        var p: [String: JSON] = ["conversationId": .string(conversationId), "before": .number(before)]
        if let through { p["through"] = .string(through) }
        return ServerCall("olderMessages", p)
    }
    public static func markRead(_ conversationId: String) -> Self { ServerCall("markRead", ["conversationId": .string(conversationId)]) }
    public static func searchMessages(_ q: String) -> Self { ServerCall("searchMessages", ["q": .string(q)]) }
}

// channels
extension ServerCall {
    public static func createChannel(_ name: String) -> Self { ServerCall("createChannel", ["name": .string(name)]) }
    public static func renameChannel(_ id: String, _ name: String) -> Self { ServerCall("renameChannel", ["id": .string(id), "name": .string(name)]) }
    public static func setTopic(_ id: String, _ topic: String) -> Self { ServerCall("setTopic", ["id": .string(id), "topic": .string(topic)]) }
    /// The agents in it, all of them.
    public static func setChannelMembers(_ id: String, _ agents: [String]) -> Self {
        ServerCall("setChannelMembers", ["id": .string(id), "agentIds": .array(agents.map(JSON.string))])
    }
    public static func deleteConversation(_ id: String) -> Self { ServerCall("deleteConversation", ["id": .string(id)]) }
    public static func channelSummary(_ conversationId: String) -> Self { ServerCall("channelSummary", ["conversationId": .string(conversationId)]) }
}

// people
extension ServerCall {
    /// This person's direct conversation with an agent, made if there is none.
    public static func openDm(_ agentId: String) -> Self { ServerCall("openDm", ["agentId": .string(agentId)]) }
    /// Without `about`, what they said they do stays as it is.
    public static func setMyName(_ name: String, about: String?) -> Self {
        var p: [String: JSON] = ["name": .string(name)]
        if let about { p["about"] = .string(about) }
        return ServerCall("setMyName", p)
    }
    public static let leave = ServerCall("leave")
    public static func removePerson(_ id: String) -> Self { ServerCall("removePerson", ["id": .string(id)]) }
    public static func answerQuestion(_ q: Question, _ text: String) -> Self { ServerCall("answerQuestion", ["id": .string(q.id), "text": .string(text)]) }
    /// Closes the question without an answer: the agent isn't woken.
    public static func cancelQuestion(_ q: Question) -> Self { ServerCall("cancelQuestion", ["messageId": .string(q.id)]) }
    /// Nil clears it.
    public static func answerDecision(_ messageId: String, _ index: Int, _ answer: Answer?) -> Self {
        ServerCall("answerDecision", ["messageId": .string(messageId), "index": .number(Double(index)), "answer": answer?.json ?? .null])
    }
    public static func submitDecisions(_ messageId: String) -> Self { ServerCall("submitDecisions", ["messageId": .string(messageId)]) }
}

// routines
extension ServerCall {
    public static let listRoutines = ServerCall("listRoutines")
    /// The whole routine: what is left out of it is gone.
    public static func saveRoutine(_ routine: [String: JSON]) -> Self { ServerCall("saveRoutine", ["routine": .object(routine)]) }
    public static func runRoutine(_ id: String) -> Self { ServerCall("runRoutine", ["id": .string(id)]) }
    public static func watchRoutine(_ id: String, _ on: Bool) -> Self { ServerCall("watchRoutine", ["id": .string(id), "on": .bool(on)]) }
    public static func removeRoutine(_ id: String) -> Self { ServerCall("removeRoutine", ["id": .string(id)]) }
    public static func checkTrigger(_ trigger: JSON) -> Self { ServerCall("checkTrigger", ["trigger": trigger]) }
}

// the wiki
extension ServerCall {
    public static let wiki = ServerCall("wiki")
    public static func wikiPage(_ title: String) -> Self { ServerCall("wikiPage", ["title": .string(title)]) }
    public static func wikiSearch(_ q: String) -> Self { ServerCall("wikiSearch", ["q": .string(q)]) }
    /// `expectedHash`: of the page as it was read, for a save on an older copy to be refused.
    public static func wikiSave(_ title: String, body: String, kind: String?, expectedHash: String?) -> Self {
        var p: [String: JSON] = ["title": .string(title), "body": .string(body)]
        if let kind, !kind.isEmpty { p["kind"] = .string(kind) }
        if let expectedHash, !expectedHash.isEmpty { p["expectedHash"] = .string(expectedHash) }
        return ServerCall("wikiSave", p)
    }
    /// Refused when the page isn't the one `seen` any more.
    public static func wikiRemove(_ seen: WikiPage) -> Self { ServerCall("wikiRemove", ["title": .string(seen.title), "expectedHash": .string(seen.hash)]) }
    public static func wikiHistory(_ title: String) -> Self { ServerCall("wikiHistory", ["title": .string(title)]) }
    /// The same. `seen`: nil when the page was gone, which the server reads in an empty one.
    public static func wikiRestore(_ version: WikiVersion, over seen: WikiPage?) -> Self {
        ServerCall("wikiRestore", ["id": .number(Double(version.id)), "expectedHash": .string(seen?.hash ?? "")])
    }

    /// `state`: pending, applied, conflict.
    public static func wikiChanges(_ state: String) -> Self { ServerCall("wikiChanges", ["state": .string(state)]) }
    public static func wikiChange(_ id: String) -> Self { ServerCall("wikiChange", ["id": .string(id)]) }
    public static func wikiApplyChange(_ id: String) -> Self { ServerCall("wikiApplyChange", ["id": .string(id)]) }
    public static func wikiRefuseChange(_ id: String) -> Self { ServerCall("wikiRefuseChange", ["id": .string(id)]) }
    public static func wikiUndoChange(_ id: String) -> Self { ServerCall("wikiUndoChange", ["id": .string(id)]) }
    public static func wikiRedoChange(_ id: String) -> Self { ServerCall("wikiRedoChange", ["id": .string(id)]) }

    public static func wikiAddNote(_ text: String, title: String) -> Self {
        ServerCall("wikiAddNote", title.isEmpty ? ["text": .string(text)] : ["text": .string(text), "title": .string(title)])
    }
    public static func wikiAddLink(_ url: String) -> Self { ServerCall("wikiAddLink", ["url": .string(url.trimmingCharacters(in: .whitespaces))]) }
    public static func wikiAddFile(_ name: String, _ data: Data) -> Self {
        ServerCall("wikiAddFile", ["name": .string(name), "data": .string(data.base64EncodedString())])
    }
    public static let wikiSources = ServerCall("wikiSources")
    public static func wikiSource(_ id: String) -> Self { ServerCall("wikiSource", ["id": .string(id)]) }
    public static func wikiIngestAgain(_ id: String) -> Self { ServerCall("wikiIngestAgain", ["id": .string(id)]) }

    public static let wikiReview = ServerCall("wikiReview")
    public static let wikiRunReview = ServerCall("wikiRunReview")
    public static func wikiDismissFinding(_ id: String) -> Self { ServerCall("wikiDismissFinding", ["id": .string(id)]) }
    public static let wikiSchema = ServerCall("wikiSchema")
    public static func wikiSaveSchema(_ text: String) -> Self { ServerCall("wikiSaveSchema", ["text": .string(text)]) }
}
