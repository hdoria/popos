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
        let early = b.reading
        b.heard("c", [try reply("r1", "done")])
        b.read("c", since: early, [try reply("r1", "running")])
        #expect(b.going("c", thread: nil).isEmpty)
        b.read("c", since: b.reading, [try reply("r2", "running")])
        #expect(b.going("c", thread: nil).map(\.id) == ["r2"])
        let late = b.reading
        b.forget("c")
        b.read("c", since: late, [try reply("r3", "running")])
        #expect(b.going("c", thread: nil).isEmpty)
        let old = b.reading
        b.open(ReplyAccess(available: true, paused: false))
        b.read("c", since: old, [try reply("r4", "running")])
        #expect(b.going("c", thread: nil).isEmpty)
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
        if case .event(.agentAccess(let available))? = Incoming.parse(event: "message", data: #"{"event":{"type":"agent_access","access":{"service":"unavailable","manage":false}}}"#) {
            #expect(!available)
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
        let since = b.reading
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
        b.read("c", since: b.reading, [try reply("r1", "running", #""draft":"Bom dia, Ana. Tudo""#)])
        _ = b.wrote("c", "r1", "Bom dia, Ana. Tudo certo?")
        #expect(b.words("c", "r1") == "Bom dia, Ana. Tudo certo?")
    }

    @Test("one that ended while the connection was down is at work nowhere")
    func endedAway() throws {
        var b = book(try reply("r1", "running"))
        _ = b.wrote("c", "r1", "Bom")
        b.open(ReplyAccess(available: true, paused: false), [])
        #expect(b.working.isEmpty)
        b.read("c", since: b.reading, [try reply("r1", "done")])
        let shown5 = b.wrote("c", "r1", "Bom dia")
        #expect(!shown5)
        #expect(b.going("c", thread: nil).isEmpty && b.working.isEmpty)
    }

    @Test("the agent's message takes the place of the reply it ends, before the news of it")
    func answered() throws {
        var b = book(try reply("r2", "running"), try reply("r1", "running", #""threadId":"t""#))
        _ = b.wrote("c", "r2", "Bom dia ")
        let early = b.reading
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

    @Test("a whole answer is not the note left in place of one, nor a question")
    func isAnswer() throws {
        #expect(try message("Pronto.").isAnswer)
        #expect(try !message("Não consegui.", #""failed":true"#).isAnswer)
        #expect(try !message("Qual prazo?", #""asked":true"#).isAnswer)
        #expect(try !message("").isAnswer)
        #expect(try !JSONDecoder().decode(Message.self, from: Data(#"{"id":"m","author":{"kind":"person","id":"p"},"text":"Oi"}"#.utf8)).isAnswer)
    }
}
