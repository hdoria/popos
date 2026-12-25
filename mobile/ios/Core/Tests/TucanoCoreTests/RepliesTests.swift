import Foundation
import Testing
@testable import TucanoCore

/// The replies this person asked for (src/shared/agents.ts AgentReplyView), and what the phone offers on each.
@Suite("Replies this person asked for")
struct RepliesTests {
    private func reply(_ id: String, _ status: String, _ more: String = "", request: String = "m1") throws -> AgentReply {
        try JSONDecoder().decode(AgentReply.self, from: Data(#"{"id":"\#(id)","agentId":"a","conversationId":"c","requestId":"\#(request)","status":"\#(status)","createdAt":1\#(more.isEmpty ? "" : "," + more)}"#.utf8))
    }
    private func book(_ list: AgentReply...) -> ReplyBook {
        var b = ReplyBook()
        b.open(ReplyAccess(available: true, paused: false))
        b.heard("c", list)
        return b
    }
    private func none(_: String) -> Bool { false }

    @Test("one waiting or being written can be stopped, the latest last; one that ended cannot")
    func going() throws {
        let b = book(try reply("r4", "pending"), try reply("r3", "running"), try reply("r2", "done"), try reply("r1", "cancelled"))
        #expect(b.going("c", thread: nil).map(\.id) == ["r3", "r4"])
        #expect(b.going("other", thread: nil).isEmpty)
    }

    @Test("a thread has its own; the conversation has them all")
    func threads() throws {
        let b = book(try reply("r2", "running", #""threadId":"t""#), try reply("r1", "running"))
        #expect(b.going("c", thread: nil).map(\.id) == ["r1", "r2"])
        #expect(b.going("c", thread: "t").map(\.id) == ["r2"])
        #expect(b.going("c", thread: "u").isEmpty)
        let ended = book(try reply("r2", "failed", #""threadId":"t""#), try reply("r1", "cancelled"))
        #expect(ended.attempts("c", thread: "t", archived: none).map(\.id) == ["r2"])
        #expect(ended.attempts("c", thread: nil, archived: none).map(\.id) == ["r2", "r1"])
    }

    @Test("failed or stopped tries again, cut short goes on, anything else has nothing to do")
    func attempt() throws {
        #expect(try reply("r", "failed", #""reason":"timeout""#).attempt == .retry)
        #expect(try reply("r", "cancelled").attempt == .retry)
        #expect(try reply("r", "done", #""truncated":true"#).attempt == .goOn)
        #expect(try reply("r", "done").attempt == nil)
        #expect(try reply("r", "refused", #""reason":"revoked""#).attempt == nil)
        #expect(try reply("r", "failed", #""reason":"revoked""#).attempt == nil)
        #expect(try reply("r", "running").attempt == nil)
        #expect(try reply("r", "something-new").attempt == nil)
    }

    @Test("one the server would refuse to do again offers nothing")
    func unavailable() throws {
        #expect(try reply("r", "failed", #""attemptUnavailable":true"#).attempt == nil)
        #expect(try reply("r", "done", #""truncated":true,"attemptUnavailable":true"#).attempt == nil)
    }

    @Test("only the latest request, with each agent it called")
    func latest() throws {
        let b = book(try reply("r3", "failed", request: "m2"), try reply("r2", "cancelled", request: "m2"), try reply("r1", "failed"))
        #expect(b.attempts("c", thread: nil, archived: none).map(\.id) == ["r3", "r2"])
        let answered = book(try reply("r2", "done", request: "m2"), try reply("r1", "failed"))
        #expect(answered.attempts("c", thread: nil, archived: none).isEmpty)
    }

    @Test("a lead still reading a message nobody asked it for takes no place")
    func reading() throws {
        let b = book(try reply("r2", "running", #""picked":"lead","reading":true"#, request: "m2"), try reply("r1", "failed"))
        #expect(b.attempts("c", thread: nil, archived: none).map(\.id) == ["r1"])
        #expect(b.going("c", thread: nil).map(\.id) == ["r2"])
    }

    @Test("why a lead did not answer is not a reply of this person")
    func leadOut() throws {
        #expect(book(try reply("r1", "failed", #""leadOut":true"#)).attempts("c", thread: nil, archived: none).isEmpty)
    }

    @Test("an archived agent is not asked again, unless the choice held it")
    func archived() throws {
        let b = book(try reply("r2", "failed", #""picked":"choosing""#), try reply("r1", "failed"))
        #expect(b.attempts("c", thread: nil, archived: { $0 == "a" }).map(\.id) == ["r2"])
    }

    @Test("nothing while agents are paused, without an AI service, or before the server says it has one")
    func closed() throws {
        var b = book(try reply("r2", "running"), try reply("r1", "failed"))
        b.access.paused = true
        #expect(b.going("c", thread: nil).isEmpty)
        #expect(b.attempts("c", thread: nil, archived: none).isEmpty)
        b.access = ReplyAccess(available: false, paused: false)
        #expect(b.going("c", thread: nil).isEmpty)
        b.access.available = true
        #expect(b.going("c", thread: nil).map(\.id) == ["r2"])
        var silent = ReplyBook()
        silent.heard("c", [try reply("r1", "running")])
        #expect(silent.going("c", thread: nil).isEmpty)
    }

    @Test("a read that started before the news is older than it")
    func staleReads() throws {
        var b = book()
        let early = b.reading()
        b.heard("c", [try reply("r1", "done")])
        b.read("c", since: early, [try reply("r1", "running")])
        #expect(b.going("c", thread: nil).isEmpty)
        let next = b.reading()
        b.read("c", since: next, [try reply("r2", "running")])
        #expect(b.going("c", thread: nil).map(\.id) == ["r2"])
        let late = b.reading()
        b.forget("c")
        b.read("c", since: late, [try reply("r3", "running")])
        #expect(b.going("c", thread: nil).isEmpty)
        let old = b.reading()
        b.open(ReplyAccess(available: true, paused: false))
        b.read("c", since: old, [try reply("r4", "running")])
        #expect(b.going("c", thread: nil).isEmpty)
    }

    @Test("a new snapshot takes away the replies from before it")
    func reopening() throws {
        var b = book(try reply("r2", "running"), try reply("r1", "failed"))
        b.open(ReplyAccess(available: true, paused: false))
        #expect(b.going("c", thread: nil).isEmpty)
        #expect(b.attempts("c", thread: nil, archived: none).isEmpty)
    }

    @Test("one without the message that asked for it is still read")
    func bare() throws {
        let r = try JSONDecoder().decode(AgentReply.self, from: Data(#"{"id":"r","status":"running"}"#.utf8))
        #expect(r.requestId == "")
        #expect(book(r).going("c", thread: nil).map(\.id) == ["r"])
    }

    @Test("one the server cancelled is said, with nothing to try, unless nobody asked for it")
    func refused() throws {
        let b = book(try reply("r2", "refused", #""reason":"revoked","threadId":"t""#, request: "m2"), try reply("r1", "failed"))
        #expect(b.over("c", thread: nil, archived: none)?.id == "r2")
        #expect(b.over("c", thread: "t", archived: none)?.id == "r2")
        #expect(b.over("c", thread: "u", archived: none) == nil)
        #expect(b.attempts("c", thread: nil, archived: none).isEmpty)
        #expect(book(try reply("r1", "refused", #""picked":"lead""#)).over("c", thread: nil, archived: none) == nil)
        #expect(book(try reply("r2", "done"), try reply("r1", "refused")).over("c", thread: nil, archived: none) == nil)
        #expect(book(try reply("r2", "running", #""picked":"lead","reading":true"#), try reply("r1", "refused")).over("c", thread: nil, archived: none)?.id == "r1")
    }

    @Test("one that failed and takes no other go is still said: access changed, or its agent was archived")
    func over() throws {
        let late = #""reason":"timeout""#
        let shut = book(try reply("r1", "failed", late + #","attemptUnavailable":true"#))
        #expect(shut.attempts("c", thread: nil, archived: none).isEmpty)
        #expect(shut.over("c", thread: nil, archived: none)?.id == "r1")
        let put = book(try reply("r1", "failed", late))
        #expect(put.over("c", thread: nil, archived: none) == nil)
        #expect(put.attempts("c", thread: nil, archived: { _ in true }).isEmpty)
        #expect(put.over("c", thread: nil, archived: { _ in true })?.id == "r1")
        // The choice held that agent, and there may be others to choose: it still has its go.
        #expect(book(try reply("r1", "failed", late + #","picked":"choosing""#)).over("c", thread: nil, archived: { _ in true }) == nil)
        #expect(book(try reply("r1", "failed", #""reason":"revoked""#)).over("c", thread: nil, archived: none) == nil)
        #expect(book(try reply("r1", "cancelled", #""attemptUnavailable":true"#)).over("c", thread: nil, archived: none) == nil)
    }

    @Test("a failure someone has to see to is told from one that passes")
    func lasting() throws {
        for reason in ["not-configured", "rejected", "provider-unavailable", "signed-out", "plan-limit", "program-missing", "account-managed", "account-private", "spending-limit"] {
            #expect(try reply("r", "failed", #""reason":"\#(reason)""#).lasting)
        }
        for reason in ["timeout", "empty", "interrupted", "something-new"] { #expect(try !reply("r", "failed", #""reason":"\#(reason)""#).lasting) }
        #expect(try !reply("r", "failed").lasting)
    }

    @Test("one already repeated, or that takes no other go, is gone; before the replies are read, nothing says so")
    func gone() throws {
        let open = try reply("r1", "failed")
        var b = book(open)
        #expect(!b.gone(open))
        b.heard("c", [try reply("r1", "failed", #""attemptUnavailable":true"#)])
        #expect(b.gone(open))
        b.heard("c", [try reply("r2", "pending")])
        #expect(b.gone(open))
        b.open(ReplyAccess(available: true, paused: false))
        #expect(!b.gone(open))
    }

    @Test("news says whether more moved than what each one reads or writes now")
    func steps() throws {
        var b = ReplyBook()
        let step = #""step":{"kind":"wiki"}"#
        let first = b.heard("c", [try reply("r1", "running")])
        let reads = b.heard("c", [try reply("r1", "running", step)])
        let writes = b.heard("c", [try reply("r1", "running", step + #","draft":"So""#)])
        #expect(first && !reads && !writes)
        // The same again: what changed isn't in the replies.
        let same = b.heard("c", [try reply("r1", "running", step + #","draft":"So""#)])
        let asks = b.heard("c", [try reply("r1", "done", #""question":{"state":"open"}"#)])
        let closed = b.heard("c", [try reply("r1", "done", #""question":{"state":"closed"}"#)])
        let other = b.heard("d", [try reply("r1", "running", step)])
        #expect(same && asks && closed && other)
    }

    @Test("what goes up names the reply by its id, the direction trimmed, and the question by its message")
    func parameters() throws {
        let r = try reply("r1", "failed")
        #expect(r.named == ["id": .string("r1")])
        #expect(r.again("  shorter ") == ["id": .string("r1"), "note": .string("shorter")])
        #expect(r.again(" \n") == ["id": .string("r1")])
        let q = try JSONDecoder().decode(Question.self, from: Data(#"{"id":"m9"}"#.utf8))
        #expect(q.dismissal == ["messageId": .string("m9")])
    }

    @Test("a direction is measured as the server does, in UTF-16, and never cut inside a character")
    func directionLimit() {
        let whole = String(repeating: "a", count: 1000)
        #expect(AgentReply.fit(whole) == whole)
        #expect(AgentReply.fit(whole + "b") == whole)
        let faces = String(repeating: "\u{1F600}", count: 600) // two units each
        #expect(AgentReply.fit(faces).count == 500)
        #expect(AgentReply.fit("a" + faces).utf16.count == 999)
    }

    @Test("a read asked for before signing out does not reach the next session")
    func signingOut() throws {
        var b = book()
        for _ in 0..<5 { _ = b.reading() }
        let before = b.reading()
        b.open(ReplyAccess(available: false, paused: false))
        b.open(ReplyAccess(available: true, paused: false))
        b.read("c", since: before, [try reply("old", "running")])
        #expect(b.going("c", thread: nil).isEmpty)
        let after = b.reading()
        b.read("c", since: after, [try reply("new", "running")])
        b.read("c", since: before, [try reply("old", "running")])
        #expect(b.going("c", thread: nil).map(\.id) == ["new"])
    }

    @Test("of two reads on their way, the one that went out last stands")
    func overlappingReads() throws {
        var b = book()
        let first = b.reading()
        let second = b.reading()
        b.read("c", since: second, [try reply("r2", "running")])
        b.read("c", since: first, [try reply("r1", "running")])
        #expect(b.going("c", thread: nil).map(\.id) == ["r2"])
    }

    @Test("who is in a conversation or answers there changed: its replies are read again; only what is unread did: they are not")
    func rereads() throws {
        func chat(members: String = #"["a","b"]"#, answers: String = #""lead""#, lead: String = #""a""#, more: String = #""unread":1"#) throws -> Conversation {
            try JSONDecoder().decode(Conversation.self, from: Data(#"{"id":"c","kind":"channel","name":"team","members":\#(members),"answers":\#(answers),"lead":\#(lead),\#(more)}"#.utf8))
        }
        let before = try chat()
        #expect(before.answersLike(try chat(more: #""unread":4,"topic":"Launch","summary":"So far""#)))
        #expect(!before.answersLike(try chat(members: #"["a"]"#)))
        #expect(!before.answersLike(try chat(answers: #""auto""#)))
        #expect(!before.answersLike(try chat(answers: "null", lead: "null")))
        #expect(!before.answersLike(try chat(lead: #""b""#)))
        #expect(!before.answersLike(try chat(more: #""unread":1,"archived":true"#)))
    }

    @Test("the opening says whether agents answer here and whether they are paused")
    func opening() throws {
        func replies(_ json: String) throws -> ReplyAccess { try JSONDecoder().decode(Snapshot.self, from: Data(json.utf8)).replies }
        #expect(try replies(#"{"settings":{"paused":true},"postgres":{"methods":[],"agents":{"service":"available","manage":false}}}"#) == ReplyAccess(available: true, paused: true))
        #expect(try replies(#"{"postgres":{"methods":[],"agents":{"service":"unavailable","manage":true}}}"#) == ReplyAccess(available: false, paused: false))
        #expect(try replies("{}") == ReplyAccess(available: false, paused: false))
    }

    @Test("their news comes down the stream")
    func events() {
        if case .event(.agentReplies(let c, let list))? = Incoming.parse(event: "message", data: #"{"event":{"type":"agent_replies","conversationId":"c","replies":[{"id":"r","agentId":"a","conversationId":"c","requestId":"m","status":"running","threadId":"t","createdAt":2}]}}"#) {
            #expect(c == "c" && list.first?.id == "r" && list.first?.requestId == "m" && list.first?.threadId == "t" && list.first?.status == "running")
        } else { Issue.record("agent_replies") }
        if case .event(.inbox(let inbox))? = Incoming.parse(event: "message", data: #"{"event":{"type":"inbox"}}"#) {
            #expect(inbox == nil)
        } else { Issue.record("inbox") }
        if case .event(.agentAccess(let access))? = Incoming.parse(event: "message", data: #"{"event":{"type":"agent_access","access":{"service":"unavailable","manage":false}}}"#) {
            #expect(!access.answers)
        } else { Issue.record("agent_access") }
        if case .event(.agentsPaused(let paused))? = Incoming.parse(event: "message", data: #"{"event":{"type":"agents_paused","paused":true}}"#) {
            #expect(paused)
        } else { Issue.record("agents_paused") }
    }
}
