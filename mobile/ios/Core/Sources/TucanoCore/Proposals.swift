import Foundation

/// What an agent proposes, for whoever asked to decide (src/shared/tool-approvals.ts ToolProposalView): exactly what
/// would be made, saved or sent. Approving runs it, so the card has to show all of it. One with anything this phone
/// doesn't know is not read at all: it waits, and is decided on the computer.
public enum Proposed: Hashable, Sendable {
    case createChannel(name: String, topic: String?)
    case createTask(title: String, notes: String?, due: String?, byAgent: Bool)
    case createRoutine(name: String, prompt: String, times: RoutineTimes)
    case createWikiPage(title: String, body: String)
    case editWikiPage(title: String, before: String, after: String)
    case createDocument(name: String, content: String, folder: String?, waits: Bool)
    case remember(text: String)
    case servicePropose(service: String, call: String, sent: String, ranCode: Bool, readOutside: Bool)
}

/// A field of the card: which one says what this app calls it, and the rest is the agent's.
public enum CardField: Hashable, Sendable {
    public enum Kind: Sendable {
        case channel, topic, task, details, routine, request, page, pageText, before, after
        case document, folder, documentText, memory, service, action, sent
    }
    case text(Kind, String)
    case due(String)
    case when(RoutineTimes)
}

private extension CardField {
    var brief: String { if case .text(_, let text) = self { text.brief } else { "" } }
}

extension String {
    /// Its beginning on one line, to tell what has it from another by ear.
    var brief: String {
        let signs = oneLine.unicodeScalars
        return signs.count > 80 ? String(signs.prefix(80)) + "…" : String(signs)
    }
}

/// What this app says of it before it is decided.
public enum CardNote: Sendable {
    case channelOnlyYou, taskByAgent, taskUnassigned, taskOnlyYou, routineHere, routineOnlyYou, pageRest, pageEveryone
    case documentNoFolder, documentWaits, documentReaders, memoryHere, serviceAccount, serviceExactly, serviceAfterCode, serviceAfterReading, serviceAfterBoth
}

public struct ProposalCard: Hashable, Sendable {
    public let fields: [CardField]
    public let notes: [CardNote]
    /// Too long to read at a glance: it is opened whole before it can be approved.
    public let long: Bool
    /// All its fields as one text, byte by byte: another one means that what was read is no longer what it would do.
    public let words: Data
    /// Its first field on one line, to tell it from another by ear.
    public let brief: String
}

/// How much of a proposal is on screen: the lines each text is cut to, if any. A cut one is never approved.
public struct ProposalSight: Equatable, Sendable {
    public let lines: Int?
    public let approve: Bool
}

/// How it ended, in the words of what it would do.
public enum Ending: Sendable {
    case channelDone, taskDone, routineDone, pageDone, documentDone, documentDoneWaits, memoryDone, serviceDone
    case channelFailed, taskFailed, routineFailed, pageFailed, pageEditFailed, documentFailed, memoryFailed, serviceFailed
    case refusedCreated, refusedSaved, refusedKept, refusedSent
    case expiredCreated, expiredSaved, expiredKept, expiredSent
    case revokedCreated, revokedSaved, revokedKept, revokedSent
    case pageChanged, documentChanged, serviceChanged, serviceRunning, serviceUnknown, serviceReconnected, serviceBlocked
    case unseen // this phone can't say how
}

public struct ToolProposal: Decodable, Identifiable, Hashable, Sendable {
    public let id: String
    public let tool: String
    public let status: String // pending | done | refused | expired | revoked | failed | running | changed | unknown | reconnected | blocked
    public let createdAt: Double
    public let edited: Bool // whoever asked changed its words before approving
    public internal(set) var what: Proposed? // nil when this phone can't show all of it
    let editable: JSON? // what the server takes other words for, as it sent it

    public init(from d: Decoder) throws {
        let o: [String: JSON] = if case .object(let o) = try JSON(from: d) { o } else { [:] }
        var f = Fields(o)
        id = o["id"]?.string ?? ""
        tool = o["tool"]?.string ?? ""
        status = o["status"]?.string ?? ""
        if case .number(let at)? = o["createdAt"] { createdAt = at } else { createdAt = 0 }
        edited = o["edited"] == .bool(true)
        editable = o["editable"]
        f.skip("id", "tool", "status", "state", "result", "createdAt", "expiresAt", "decidedAt", "edited", "editable")
        let read = proposed(o["tool"]?.string ?? "", &f)
        what = f.whole ? read : nil
    }

    /// It waits for this person, whether or not this phone can show it.
    public var waits: Bool { status == "pending" }

    /// It can be approved or refused here: all it would do is on the card.
    public var decidable: Bool { waits && what != nil && !id.isEmpty }

    /// What deciding it sends up; `texts` are the words approved in place of the agent's. Nil when it isn't for deciding here.
    public func decision(approve: Bool, texts: [String: String]) -> [String: JSON]? {
        guard decidable else { return nil }
        var p: [String: JSON] = ["id": .string(id), "decision": .string(approve ? "approved" : "refused")]
        if approve, !texts.isEmpty { p["texts"] = .object(texts.mapValues(JSON.string)) }
        return p
    }

    public var ending: Ending? {
        if waits { return nil }
        guard let what else { return .unseen }
        switch (status, what) {
        case ("done", .createChannel): return .channelDone
        case ("done", .createTask): return .taskDone
        case ("done", .createRoutine): return .routineDone
        case ("done", .createWikiPage), ("done", .editWikiPage): return .pageDone
        case ("done", .createDocument(_, _, _, let waits)): return waits ? .documentDoneWaits : .documentDone
        case ("done", .remember): return .memoryDone
        case ("done", .servicePropose): return .serviceDone
        case ("failed", .createChannel): return .channelFailed
        case ("failed", .createTask): return .taskFailed
        case ("failed", .createRoutine): return .routineFailed
        case ("failed", .createWikiPage): return .pageFailed
        case ("failed", .editWikiPage): return .pageEditFailed
        case ("failed", .createDocument): return .documentFailed
        case ("failed", .remember): return .memoryFailed
        case ("failed", .servicePropose): return .serviceFailed
        case ("refused", _): return what.nothing(.refusedCreated, .refusedSaved, .refusedKept, .refusedSent)
        case ("expired", _): return what.nothing(.expiredCreated, .expiredSaved, .expiredKept, .expiredSent)
        case ("revoked", _): return what.nothing(.revokedCreated, .revokedSaved, .revokedKept, .revokedSent)
        case ("changed", .editWikiPage): return .pageChanged
        case ("changed", .createDocument): return .documentChanged
        case ("changed", .servicePropose): return .serviceChanged
        case ("running", .servicePropose): return .serviceRunning
        case ("unknown", .servicePropose): return .serviceUnknown
        case ("reconnected", .servicePropose): return .serviceReconnected
        case ("blocked", .servicePropose): return .serviceBlocked
        default: return .unseen
        }
    }

    /// All a card shows of what it would do. Nil when this phone can't show all of it.
    public var card: ProposalCard? {
        guard let (fields, notes) = what?.shown else { return nil }
        let said = fields.map { if case .text(_, let text) = $0 { text } else { "" } }.joined(separator: "\n")
        return ProposalCard(fields: fields, notes: waits ? notes : [], long: said.utf16.count > 280 || said.utf8.count { $0 == 0x0A } > 6, words: Data(String(reflecting: fields).utf8), brief: fields.first?.brief ?? "")
    }

    /// What a card may show and offer. `opened`: the words of the one this person opened whole, if any (ProposalCard.words).
    public func sight(opened: Data?) -> ProposalSight {
        let cut = card.map { $0.long && $0.words != opened } ?? false
        return ProposalSight(lines: cut ? 3 : nil, approve: decidable && !cut)
    }
}

private extension Proposed {
    /// What didn't happen, by what it would have done.
    func nothing(_ created: Ending, _ saved: Ending, _ kept: Ending, _ sent: Ending) -> Ending {
        switch self {
        case .createChannel, .createTask, .createRoutine: created
        case .createWikiPage, .editWikiPage, .createDocument: saved
        case .remember: kept
        case .servicePropose: sent
        }
    }

    var shown: ([CardField], [CardNote]) {
        func texts(_ all: (CardField.Kind, String?)...) -> [CardField] { all.compactMap { kind, text in text.map { .text(kind, $0) } } }
        switch self {
        case .createChannel(let name, let topic):
            return (texts((.channel, name), (.topic, topic)), [.channelOnlyYou])
        case .createTask(let title, let notes, let due, let byAgent):
            return (texts((.task, title), (.details, notes)) + (due.map { [.due($0)] } ?? []), [byAgent ? .taskByAgent : .taskUnassigned, .taskOnlyYou])
        case .createRoutine(let name, let prompt, let times):
            return (texts((.routine, name)) + [.when(times)] + texts((.request, prompt)), [.routineHere, .routineOnlyYou])
        case .createWikiPage(let title, let body):
            return (texts((.page, title), (.pageText, body)), [.pageEveryone])
        case .editWikiPage(let title, let before, let after):
            return (texts((.page, title), (.before, before), (.after, after)), [.pageRest, .pageEveryone])
        case .createDocument(let name, let content, let folder, let waits):
            return (texts((.document, name), (.folder, folder), (.documentText, content)), (folder == nil ? [.documentNoFolder] : []) + (waits ? [.documentWaits] : []) + [.documentReaders])
        case .remember(let text):
            return (texts((.memory, text)), [.memoryHere])
        case .servicePropose(let service, let call, let sent, let ranCode, let readOutside):
            return (texts((.service, service), (.action, call), (.sent, sent)), [.serviceAccount, .serviceExactly] + cameBefore(ranCode: ranCode, readOutside: readOutside))
        }
    }
}

/// What was read before a service's call that may have shaped it, in one sentence, whatever it was.
private func cameBefore(ranCode: Bool, readOutside: Bool) -> [CardNote] {
    if ranCode { return [readOutside ? .serviceAfterBoth : .serviceAfterCode] }
    return readOutside ? [.serviceAfterReading] : []
}

/// The fields of a proposal, one by one. Whole only when each was there, of its kind, and none was left unread.
private struct Fields {
    private let o: [String: JSON]
    private var left: Set<String>
    private var good = true
    init(_ o: [String: JSON]) { self.o = o; left = Set(o.keys) }

    /// What says how the proposal is, not what it would do.
    mutating func skip(_ keys: String...) { left.subtract(keys) }

    mutating func json(_ key: String) -> JSON? {
        left.remove(key)
        return o[key] == .null ? nil : o[key]
    }

    mutating func text(_ key: String) -> String {
        let v = json(key)?.string
        return need(v, "")
    }

    /// One with nothing to read in it says as little as none.
    mutating func words(_ key: String) -> String {
        let v = text(key)
        if v.isBlank { good = false }
        return v
    }

    mutating func maybe(_ key: String) -> String? { json(key) == nil ? nil : text(key) }

    mutating func flag(_ key: String) -> Bool {
        switch json(key) {
        case nil: return false
        case .bool(let on): return on
        default: good = false; return false
        }
    }

    mutating func need<T>(_ v: T?, _ otherwise: T) -> T {
        if v == nil { good = false }
        return v ?? otherwise
    }

    var whole: Bool { good && left.isEmpty }
}

private func proposed(_ tool: String, _ f: inout Fields) -> Proposed? {
    switch tool {
    case "create_channel":
        f.skip("channelId")
        return .createChannel(name: f.words("channelName"), topic: f.maybe("channelTopic"))
    case "create_task":
        let due = f.maybe("due")
        if let due { _ = f.need(RoutineTimes.isDate(due) ? due : nil, "") }
        return .createTask(title: f.words("title"), notes: f.maybe("notes"), due: due, byAgent: f.flag("byAgent"))
    case "create_routine":
        let times = RoutineTimes(f.json("schedule"))
        return .createRoutine(name: f.words("name"), prompt: f.words("prompt"), times: f.need(times, RoutineTimes(on: .everyDay, at: [])))
    case "create_wiki_page":
        return .createWikiPage(title: f.words("title"), body: f.words("body"))
    case "edit_wiki_page":
        return .editWikiPage(title: f.words("title"), before: f.words("before"), after: f.text("after"))
    case "create_document":
        f.skip("folderId")
        return .createDocument(name: f.words("name"), content: f.words("content"), folder: f.maybe("folder"), waits: f.flag("waits"))
    case "remember":
        return .remember(text: f.words("text"))
    case "service_propose":
        return .servicePropose(service: f.words("service"), call: f.words("call"), sent: f.words("arguments"), ranCode: f.flag("ranCode"), readOutside: f.flag("readOutside"))
    default:
        return nil
    }
}

extension JSON {
    var string: String? { if case .string(let s) = self { s } else { nil } }
}

/// The conversations where a proposal waits for this person when the line opens (src/shared/rpc.ts Snapshot.postgres).
func proposedAtOpening(_ postgres: JSON?) -> [String] {
    guard case .object(let o)? = postgres, case .array(let replies)? = o["boardReplies"] else { return [] }
    var ids: [String] = []
    for case .object(let r) in replies {
        guard case .string(let id)? = r["conversationId"], case .number? = r["approvalUntil"], !ids.contains(id) else { continue }
        ids.append(id)
    }
    return ids
}
