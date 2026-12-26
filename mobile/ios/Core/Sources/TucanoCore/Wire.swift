import Foundation

/// The server's event stream (src/server: GET /events), line by line, into whole events.
public struct SSEParser: Sendable {
    private var event = ""
    private var data: [String] = []
    public init() {}

    /// A line without its newline. Returns an event when a blank line ends one.
    public mutating func feed(_ line: String) -> (event: String, data: String)? {
        if line.isEmpty {
            defer { event = ""; data = [] }
            guard !data.isEmpty || !event.isEmpty else { return nil }
            return (event.isEmpty ? "message" : event, data.joined(separator: "\n"))
        }
        if line.hasPrefix(":") { return nil } // a comment
        let (field, value) = line.firstIndex(of: ":").map { (String(line[..<$0]), String(line[line.index(after: $0)...]).replacingOccurrences(of: #"^ "#, with: "", options: .regularExpression)) } ?? (line, "")
        if field == "event" { event = value } else if field == "data" { data.append(value) }
        return nil
    }
}

/// What comes down the stream.
public enum Incoming: Sendable {
    case hello(client: String) // the connection's id, for the requests that go up
    case ping // the server is still there (every 25 s)
    case response(id: Int, result: JSON?, error: String?, code: String? = nil) // `code`: which refusal it is
    case event(Event)
    case notify(title: String, body: String, conversationId: String?)
    case down // the line didn't open, or broke: the link tries again by itself (Link.run)
    /// A snapshot's answer passed, in the stream's order: what came before it is in the snapshot,
    /// what comes after isn't. Made by Link, never sent by the server.
    case synced

    public static func parse(event: String, data: String) -> Incoming? {
        switch event {
        case "hello": return .hello(client: data.trimmingCharacters(in: .whitespaces))
        case "ping": return .ping
        default: break
        }
        guard let raw = data.data(using: .utf8), case .object(let o)? = try? JSONDecoder().decode(JSON.self, from: raw) else { return nil }
        if case .object(let n)? = o["notify"] {
            return .notify(title: n["title"]?.plain ?? "", body: n["body"]?.plain ?? "", conversationId: n["conversationId"]?.plain)
        }
        if case .object? = o["event"], let e = Event.decode(o["event"]!) { return .event(e) }
        if case .number(let id)? = o["id"] {
            if case .string(let error)? = o["error"] { return .response(id: Int(id), result: nil, error: error, code: o["code"]?.text) }
            return .response(id: Int(id), result: o["result"], error: nil)
        }
        return nil
    }
}

/// The core's events the app follows (src/shared/rpc.ts CoreEvent); the rest come as .other.
public enum Event: Sendable {
    case message(Message)
    case messageChanged(Message) // one already here: edited, or taken back by whoever wrote it
    case threadSummary(root: String, text: String, at: Double)
    case agent(Agent)
    case conversation(Conversation)
    case conversationRemoved(String)
    case messagesRemoved([String])
    case approval(Approval)
    case routine(Routine)
    case routineRemoved(String)
    case routinesChanged // the list has to be read again
    case memory(Memory)
    case memoryRemoved(String)
    case connector(Connector)
    case connectorRemoved(String)
    case skillsChanged // the library changed. It says no more: each person reads their own again (listSkills)
    case artifact(Artifact)
    case agentComputers // the agents' computers changed, or who may use one: each person reads their own again
    case settings(Settings)
    case workspacePicture(String?) // the company's; nil: taken off
    case wiki
    case docs // a document changed: what waits for a yes may have
    case people([Person], former: [Person]) // someone joined, left or changed their name
    case personPicture(String, String?) // the person, and their picture; nil: taken off
    case invites(summaryFloor: Double?) // an invite was made, taken back, renewed or used. The first one says from when summaries may be read (Snapshot.summaryFloor)
    case inbox(Inbox?) // what waits on this person changed; nil: it only says so, and the inbox has to be read again
    case agentReplies(String, [AgentReply]) // the replies this person asked for in a conversation, all of them again
    case agentDraft(String, replyId: String, draft: String) // all the words so far of a reply being written, in place of the ones before
    case agentAccess(AgentAccess) // what this person may do with agents changed
    case ai // what is connected for agents to answer through changed (aiOptions)
    case connections // the connected services, or what some agent may do with them, changed (connections)
    case agentsPaused(Bool)
    case other(String)

    static func decode(_ json: JSON) -> Event? {
        guard case .object(let o) = json, case .string(let type)? = o["type"] else { return nil }
        func field<T: Decodable>(_ name: String, _ t: T.Type) -> T? { o[name].flatMap { try? $0.decode(t) } }
        switch type {
        case "message": return field("message", Message.self).map(Event.message)
        case "message_changed": return field("message", Message.self).map(Event.messageChanged)
        case "thread_summary":
            guard case .object(let summary)? = o["summary"], case .number(let at)? = summary["at"] else { return nil }
            return .threadSummary(root: o["rootId"]?.plain ?? "", text: summary["text"]?.plain ?? "", at: at)
        case "agent": return field("agent", Agent.self).map(Event.agent)
        case "conversation": return field("conversation", Conversation.self).map(Event.conversation)
        case "conversation_removed": return .conversationRemoved(o["id"]?.plain ?? "")
        case "messages_removed": return .messagesRemoved(field("ids", [String].self) ?? [])
        case "approval": return field("approval", Approval.self).map(Event.approval)
        case "routine": return field("routine", Routine.self).map(Event.routine)
        case "routine_removed": return .routineRemoved(o["id"]?.plain ?? "")
        case "routines_changed": return .routinesChanged
        case "memory": return field("memory", Memory.self).map(Event.memory)
        case "memory_removed": return .memoryRemoved(o["id"]?.plain ?? "")
        case "connector": return field("connector", Connector.self).map(Event.connector)
        case "connector_removed": return .connectorRemoved(o["id"]?.plain ?? "")
        case "skills_changed": return .skillsChanged
        case "artifact": return field("artifact", Artifact.self).map(Event.artifact)
        case "agent_computers": return .agentComputers
        case "settings": return field("settings", Settings.self).map(Event.settings)
        case "workspace_picture": return .workspacePicture(field("picture", String.self))
        case "wiki": return .wiki
        case "docs": return .docs
        case "people": return .people(field("people", [Person].self) ?? [], former: field("former", [Person].self) ?? [])
        case "person_picture": return .personPicture(o["id"]?.plain ?? "", field("picture", String.self))
        case "invites": return .invites(summaryFloor: field("summaryFloor", Double.self))
        case "inbox": return .inbox(field("inbox", Inbox.self))
        case "agent_access": return .agentAccess(AgentAccess(o["access"]))
        case "ai": return .ai
        case "connections": return .connections
        case "agent_replies": return field("replies", [AgentReply].self).map { .agentReplies(o["conversationId"]?.plain ?? "", $0) }
        case "agent_draft":
            guard case .string(let conversation)? = o["conversationId"], case .string(let reply)? = o["replyId"], case .string(let draft)? = o["draft"] else { return nil }
            return .agentDraft(conversation, replyId: reply, draft: draft)
        case "agents_paused": return .agentsPaused(field("paused", Bool.self) ?? false)
        default: return .other(type)
        }
    }
}

extension JSON {
    /// This value as one of the app's types.
    public func decode<T: Decodable>(_ type: T.Type) throws -> T {
        try JSONDecoder().decode(T.self, from: JSONEncoder().encode(self))
    }
}

/// A request going up (POST /rpc?c=<client>): { id, method, params }.
public struct Request: Encodable, Sendable {
    public let id: Int
    public let method: String
    public let params: JSON?
    public init(id: Int, method: String, params: JSON?) { self.id = id; self.method = method; self.params = params }
}
