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
    private func message(_ text: String, agent: String = "a", _ more: String = "") throws -> Message {
        try JSONDecoder().decode(Message.self, from: Data(#"{"id":"m9","conversationId":"c","author":{"kind":"agent","id":"\#(agent)"},"text":"\#(text)","at":9\#(more.isEmpty ? "" : "," + more)}"#.utf8))
    }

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

    @Test("why the server cancelled one is said only when it gave a reason this app knows")
    func refusal() throws {
        #expect(try reply("r", "refused", #""reason":"interrupted""#).refusal == .routine)
        #expect(try reply("r", "refused", #""reason":"revoked""#).refusal == .access)
        for reason in ["something-new", "timeout", ""] { #expect(try reply("r", "refused", #""reason":"\#(reason)""#).refusal == .unknown) }
        #expect(try reply("r", "refused").refusal == .unknown)
        // The server stopped halfway: no routine changed.
        #expect(try reply("r", "failed", #""reason":"interrupted""#).refusal == nil)
        #expect(try reply("r", "cancelled").refusal == nil)
    }

    @Test("another go that a change took away doesn't come back with a read from before it")
    func lateRead() throws {
        let late = #""reason":"timeout""#, cut = #""truncated":true"#, shut = #","attemptUnavailable":true"#
        let open = [try reply("r2", "failed", late), try reply("r1", "done", cut)]
        var b = book()
        b.heard("c", open)
        let before = b.reading()
        let after = b.reading()
        b.read("c", since: after, [try reply("r2", "failed", late + shut), try reply("r1", "done", cut + shut)])
        #expect(b.attempts("c", thread: nil, archived: none).isEmpty)
        #expect(b.over("c", thread: nil, archived: none)?.id == "r2")
        b.read("c", since: before, open)
        #expect(b.attempts("c", thread: nil, archived: none).isEmpty)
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

    @Test("the words show as they are written, each time all of them so far")
    func words() throws {
        var b = book(try reply("r1", "running", #""draft":"Bom""#))
        #expect(b.words("c", "r1") == "Bom")
        let shown1 = b.wrote("c", "r1", "Bom dia")
        #expect(shown1)
        let shown2 = b.wrote("c", "r1", "Bom dia, Ana")
        #expect(shown2)
        #expect(b.words("c", "r1") == "Bom dia, Ana")
        // The model was asked again from the start.
        let shown3 = b.wrote("c", "r1", "")
        #expect(shown3)
        #expect(b.words("c", "r1").isEmpty)
    }

    @Test("news of the replies keeps the last words heard, over the older ones it brings")
    func newsKeepsWords() throws {
        var b = book(try reply("r1", "running"))
        _ = b.wrote("c", "r1", "Bom dia, Ana")
        b.heard("c", [try reply("r1", "running", #""draft":"Bom","step":{"kind":"web"}"#)])
        #expect(b.words("c", "r1") == "Bom dia, Ana")
        // Read without words: they may not be this person's to read any more.
        b.heard("c", [try reply("r1", "running")])
        #expect(b.words("c", "r1").isEmpty)
    }

    @Test("words heard before their reply is known wait for the read that brings it")
    func earlyWords() throws {
        var b = ReplyBook()
        b.open(ReplyAccess(available: true, paused: false))
        let since = b.reading()
        let shown4 = b.wrote("c", "r1", "Bom dia, Ana")
        #expect(!shown4)
        b.read("c", since: since, [try reply("r1", "running", #""draft":"Bom""#)])
        #expect(b.words("c", "r1") == "Bom dia, Ana")
    }

    @Test("after a lost connection the words are the ones the server reads back, whole")
    func reconnected() throws {
        var b = book(try reply("r1", "running"))
        _ = b.wrote("c", "r1", "Bom")
        b.open(ReplyAccess(available: true, paused: false))
        #expect(b.going("c", thread: nil).isEmpty && b.words("c", "r1").isEmpty)
        let since = b.reading()
        b.read("c", since: since, [try reply("r1", "running", #""draft":"Bom dia, Ana. Tudo""#)])
        _ = b.wrote("c", "r1", "Bom dia, Ana. Tudo certo?")
        #expect(b.words("c", "r1") == "Bom dia, Ana. Tudo certo?")
    }

    @Test("one that ended while the connection was down is at work nowhere")
    func endedAway() throws {
        var b = book(try reply("r1", "running"))
        _ = b.wrote("c", "r1", "Bom")
        b.open(ReplyAccess(available: true, paused: false), [])
        #expect(b.working.isEmpty)
        let since = b.reading()
        b.read("c", since: since, [try reply("r1", "done")])
        let shown5 = b.wrote("c", "r1", "Bom dia")
        #expect(!shown5)
        #expect(b.going("c", thread: nil).isEmpty && b.working.isEmpty)
    }

    @Test("the agent's message takes the place of the reply it ends, before the news of it")
    func answered() throws {
        var b = book(try reply("r2", "running"), try reply("r1", "running", #""threadId":"t""#))
        _ = b.wrote("c", "r2", "Bom dia ")
        let early = b.reading()
        let went6 = try b.answered(message("Bom dia, Ana."))
        #expect(went6)
        #expect(b.going("c", thread: nil).map(\.id) == ["r1"])
        // What was asked before the message came would bring it back.
        b.read("c", since: early, [try reply("r2", "running", #""draft":"Bom""#)])
        #expect(b.going("c", thread: nil).map(\.id) == ["r1"])
        // Late words of it don't either.
        let shown7 = b.wrote("c", "r2", "Bom dia, Ana")
        #expect(!shown7)
        #expect(b.going("c", thread: nil).map(\.id) == ["r1"])
    }

    @Test("a message that isn't its answer leaves the reply going")
    func notItsAnswer() throws {
        func writing() throws -> ReplyBook {
            var b = book(try reply("r1", "running", #""threadId":"t""#))
            _ = b.wrote("c", "r1", "Bom dia")
            return b
        }
        var b = try writing()
        let went8 = try b.answered(message("Outra coisa", #""threadId":"t""#))
        #expect(!went8)
        let went9 = try b.answered(message("Bom dia, Ana."))
        #expect(!went9)
        let went10 = try b.answered(message("Bom dia, Ana.", agent: "b", #""threadId":"t""#))
        #expect(!went10)
        let went11 = try b.answered(message("Bom dia, Ana.", #""threadId":"t""#))
        #expect(went11)
        var choosing = book(try reply("r1", "running", #""picked":"choosing""#))
        let went12 = try choosing.answered(message("Oi"))
        #expect(!went12)
        var empty = ReplyBook()
        let went13 = try empty.answered(message("Oi"))
        #expect(!went13)
    }

    @Test("with two at work, the message ends the one whose words it goes on from")
    func answeredAmongTwo() throws {
        var b = book(try reply("r3", "running"), try reply("r2", "running"), try reply("r1", "pending"))
        _ = b.wrote("c", "r3", "Bom")
        let went14 = try b.answered(message("Bom dia"))
        #expect(went14)
        #expect(b.going("c", thread: nil).map(\.id) == ["r1", "r2"])
        let went15 = try b.answered(message("Já vi"))
        #expect(went15)
        #expect(b.going("c", thread: nil).map(\.id) == ["r1"])
    }

    @Test("the words that became a message are not shown again, even if their reply is still at work")
    func wordsGone() throws {
        var b = book(try reply("r1", "running"))
        _ = b.wrote("c", "r1", "Bom dia")
        let went = try b.answered(message("Bom dia, Ana."))
        #expect(went)
        // It answered someone else: this one goes on.
        let since = b.reading()
        b.read("c", since: since, [try reply("r1", "running", #""draft":"Bom dia""#)])
        #expect(b.going("c", thread: nil).map(\.id) == ["r1"])
        #expect(b.words("c", "r1").isEmpty)
    }

    @Test("the message ends a reply still said to be waiting")
    func answeredWaiting() throws {
        var b = book(try reply("r1", "pending"))
        let went = try b.answered(message("Bom dia, Ana."))
        #expect(went)
        #expect(b.going("c", thread: nil).isEmpty)
    }

    @Test("words of a conversation this person left are not kept for when they come back")
    func wordsLeft() throws {
        var b = book(try reply("r1", "running"))
        _ = b.wrote("c", "r1", "De antes")
        b.forget("c")
        let since = b.reading()
        b.read("c", since: since, [try reply("r1", "running", #""draft":"De agora""#)])
        #expect(b.words("c", "r1") == "De agora")
    }

    @Test("a proposal goes with its conversation: it waits no more, a read from before doesn't bring it, and it doesn't say how it ended")
    func proposalsLeft() throws {
        func asks(_ id: String, _ status: String = "pending") throws -> AgentReply {
            try reply("r\(id)", "done", #""proposal":{"id":"\#(id)","tool":"remember","status":"\#(status)","state":"\#(status)","text":"t","createdAt":1,"expiresAt":9}"#)
        }
        var b = book(try asks("p1"), try asks("p2", "done"))
        b.heard("d", [try asks("p3")])
        let early = b.reading()
        // Also after a new snapshot, which empties the lists but not what was written over them.
        b.open(ReplyAccess(available: true, paused: false))
        b.heard("d", [try asks("p3")])
        let gone = b.forget("c")
        #expect(Set(gone) == ["p1", "p2"])
        b.read("c", since: early, [try asks("p1")])
        #expect(b.proposed().map(\.id) == ["rp3"])
        // Back in it, nothing says how one it saw waiting ended while it was away.
        b.heard("c", [try asks("p1", "done")])
        #expect(b.ended("c") == nil)
        b.heard("d", [try asks("p3", "done")])
        #expect(b.ended("d")?.id == "rp3")
        let rest = [b.forget("d"), b.forget("d")]
        #expect(rest == [["p3"], []])
    }

    @Test("who is at work, wherever it is: from the opening, then from the news")
    func working() throws {
        let opening = try JSONDecoder().decode(Snapshot.self, from: Data(#"""
        {"conversations":[{"id":"dm","kind":"dm","name":"z"},{"id":"dm2","kind":"dm","name":"y"}],
         "postgres":{"methods":[],"agents":{"service":"available","manage":false},"pendingDms":["dm","dm2","gone"],
          "boardReplies":[
            {"conversationId":"c","requestId":"m1","agentId":"a","status":"running","threadId":"t"},
            {"conversationId":"c","requestId":"m1","agentId":"b","status":"done"},
            {"conversationId":"c","requestId":"m2","agentId":"c","status":"pending","picked":"choosing"},
            {"conversationId":"dm2","requestId":"m3","agentId":"y","status":"pending","threadId":null}]}}
        """#.utf8))
        var b = ReplyBook()
        b.open(opening.replies, opening.atWork)
        func at() -> [[String?]] { b.working.map { [$0.conversationId, $0.threadId, $0.agentId] } }
        #expect(at() == [["c", "t", "a"], ["dm2", nil, "y"], ["dm", nil, "z"]])
        b.heard("c", [try reply("r2", "running", #""step":{"kind":"web"}"#), try reply("r1", "done")])
        #expect(Set(at()) == [["c", nil, "a"], ["dm2", nil, "y"], ["dm", nil, "z"]])
        #expect(b.working.first { $0.conversationId == "c" }?.searching == true)
        b.heard("c", [try reply("r2", "done")])
        b.heard("dm", [])
        b.forget("dm2")
        #expect(b.working.isEmpty)
    }

    @Test("one that may still say nothing is not at work, nor is any while agents are paused or out")
    func notWorking() throws {
        var b = book(try reply("r3", "running", #""picked":"choosing""#), try reply("r2", "running", #""picked":"lead","reading":true"#), try reply("r1", "pending"))
        #expect(b.working.count == 1)
        b.access.paused = true
        #expect(b.working.isEmpty)
        b.access = ReplyAccess(available: false, paused: false)
        #expect(b.working.isEmpty)
    }

    @Test("the words come down the stream")
    func draftEvent() {
        if case .event(.agentDraft(let c, let r, let draft))? = Incoming.parse(event: "message", data: #"{"event":{"type":"agent_draft","conversationId":"c","replyId":"r","draft":"Bom dia"}}"#) {
            #expect(c == "c" && r == "r" && draft == "Bom dia")
        } else { Issue.record("agent_draft") }
        if case .event? = Incoming.parse(event: "message", data: #"{"event":{"type":"agent_draft","conversationId":"c","replyId":"r"}}"#) { Issue.record("a draft without words") }
    }

    @Test("a whole answer is not the note left in place of one, nor a question, nor one taken back")
    func isAnswer() throws {
        #expect(try message("Pronto.").isAnswer)
        #expect(try !message("Não consegui.", #""failed":true"#).isAnswer)
        #expect(try !message("Qual prazo?", #""asked":true"#).isAnswer)
        #expect(try !message("").isAnswer)
        #expect(try !message("Pronto.", #""deletedAt":9"#).isAnswer)
        #expect(try !JSONDecoder().decode(Message.self, from: Data(#"{"id":"m","author":{"kind":"person","id":"p"},"text":"Oi"}"#.utf8)).isAnswer)
    }

    @Test("the pause is said over the field to who talks to an agent alone, and in a channel to who has a reply it stopped")
    func pausedOver() throws {
        var b = book(try reply("r1", "cancelled", #""threadId":"t""#))
        func over(_ thread: String? = nil, alone: Bool = false) -> Bool { b.pausedOver("c", thread: thread, alone: alone) }
        #expect(!over() && !over(alone: true))
        b.access.paused = true
        #expect(over() && over("t") && !over("other") && over(alone: true))
        b.heard("c", [try reply("r2", "done", request: "m2"), try reply("r1", "cancelled")])
        #expect(!over() && over(alone: true))
        // Without an AI service it isn't the pause that stops a reply there.
        b.heard("c", [try reply("r1", "cancelled")])
        b.access.available = false
        #expect(!over() && over(alone: true))
        b.access.paused = false
        #expect(!over(alone: true))
    }
}
