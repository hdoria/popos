import Foundation
import Testing
@testable import TucanoCore

/// What an agent's answer proposed (src/shared/tool-approvals.ts ToolProposalView), for whoever asked to decide.
@Suite("The proposals of a conversation")
struct ProposalsTests {
    private func proposing(_ id: String, _ status: String = "pending", tool: String = "remember", at: Int = 1, thread: String? = nil, answer: String? = nil) throws -> AgentReply {
        let place = (thread.map { #""threadId":"\#($0)","# } ?? "") + (answer.map { #""answerId":"\#($0)","# } ?? "")
        return try JSONDecoder().decode(AgentReply.self, from: Data(#"{"id":"r\#(id)","agentId":"a","conversationId":"c","requestId":"m1","status":"done",\#(place)"createdAt":1,"proposal":{"id":"\#(id)","tool":"\#(tool)","status":"\#(status)","state":"\#(status)","text":"words of \#(id)","createdAt":\#(at),"expiresAt":9}}"#.utf8))
    }
    private func book(_ list: AgentReply...) -> ReplyBook {
        var b = ReplyBook()
        b.open(ReplyAccess(available: true, paused: false))
        b.heard("c", list)
        return b
    }
    private func ids(_ list: [AgentReply]) -> [String?] { list.map { $0.proposal?.id } }

    @Test("waits with its words, the oldest first, until it is decided")
    func waiting() throws {
        let b = book(try proposing("p3", at: 3), try proposing("p2", "done"), try proposing("p1b"), try proposing("p1a"), try proposing("p0", "expired"))
        #expect(ids(b.proposed()) == ["p1a", "p1b", "p3"])
        #expect(b.proposed().first?.proposal?.what == .remember(text: "words of p1a"))
    }

    @Test("of any tool, known here or not, waits with the others", arguments: ["create_channel", "create_task", "create_routine", "create_wiki_page", "edit_wiki_page", "create_document", "service_propose", "new_tool"])
    func others(_ tool: String) throws {
        #expect(book(try proposing("p", tool: tool)).proposed().map { $0.proposal?.tool } == [tool])
    }

    @Test("one that ends anywhere changes here by the news alone, and stays until it is closed")
    func elsewhere() throws {
        var b = book(try proposing("2"), try proposing("1"))
        #expect(b.ended("c") == nil)
        b.heard("c", [try proposing("2", "expired"), try proposing("1")])
        #expect(ids(b.proposed("c")) == ["1"])
        #expect(b.ended("c")?.proposal?.ending == .expiredKept)
        b.close("2")
        #expect(b.ended("c") == nil)
    }

    @Test("one that ended is told in its own conversation and thread, and in no other")
    func endedPlaces() throws {
        var b = book(try proposing("p", thread: "t"))
        b.heard("d", [try proposing("q")])
        b.heard("c", [try proposing("p", "done", thread: "t")])
        #expect(b.ended("c")?.proposal?.id == "p" && b.ended("c", thread: "t")?.proposal?.id == "p")
        #expect(b.ended("d") == nil && b.ended("other") == nil && b.ended("c", thread: "u") == nil)
    }

    @Test("one that had ended before this phone saw it wait says nothing over the field")
    func before() throws {
        let b = book(try proposing("1", "done"))
        #expect(b.ended("c") == nil)
        #expect(ids(b.allEnded) == ["1"])
    }

    @Test("one withdrawn with its message goes")
    func withdrawn() throws {
        var b = book(try proposing("1"))
        b.heard("c", [try JSONDecoder().decode(AgentReply.self, from: Data(#"{"id":"r1","agentId":"a","conversationId":"c","status":"done"}"#.utf8))])
        #expect(b.proposed().isEmpty && b.ended("c") == nil)
    }

    @Test("of two reads on their way, the one asked for later stays")
    func reads() throws {
        var b = book(try proposing("1"))
        let older = b.reading(), newer = b.reading()
        b.read("c", since: newer, [try proposing("1", "done")])
        b.read("c", since: older, [try proposing("1")])
        #expect(b.proposed().isEmpty)
    }

    @Test("shows in its conversation, and in a thread only when it is from there")
    func places() throws {
        let b = book(try proposing("p2", thread: "t"), try proposing("p1"))
        #expect(ids(b.proposed("c")) == ["p1", "p2"])
        #expect(ids(b.proposed("c", thread: "t")) == ["p2"])
        #expect(b.proposed("other").isEmpty)
    }

    @Test("can still be refused while agents are paused")
    func paused() throws {
        var b = book(try proposing("p"))
        b.access.paused = true
        #expect(ids(b.proposed()) == ["p"])
    }

    @Test("a read from before a decision never brings it back")
    func decided() throws {
        var b = book(try proposing("p"))
        let since = b.reading()
        b.decided("c", reply: "rp")
        #expect(b.proposed().isEmpty)
        b.read("c", since: since, [try proposing("p")])
        #expect(b.proposed().isEmpty)
        let later = b.reading()
        b.read("c", since: later, [try proposing("p", "done")])
        #expect(b.proposal("c", "p")?.status == "done")
    }

    @Test("the message it came with waits as long as its card does, and no other")
    func message() throws {
        var b = book(try proposing("p", answer: "m2"), try proposing("q"))
        #expect(b.waitsOver("m2"))
        #expect(!b.waitsOver("m1") && !b.waitsOver("rp"))
        for status in ["done", "refused", "expired"] { #expect(!book(try proposing("p", status, answer: "m2")).waitsOver("m2")) }
        b.decided("c", reply: "rp")
        #expect(!b.waitsOver("m2"))
    }

    @Test("one decided without an answer is told when its end is here, once, and not while it waits or runs")
    func doubted() throws {
        var b = book(try proposing("p"))
        b.doubt("c", "p")
        #expect(b.doubtful == ["c"] && b.cleared().isEmpty)
        b.heard("c", [try proposing("p", "running")])
        #expect(b.cleared().isEmpty)
        b.heard("c", [try proposing("p", "done")])
        #expect(b.cleared().map(\.id) == ["p"])
        #expect(b.doubtful.isEmpty && b.cleared().isEmpty)
    }

    @Test("one in doubt outlasts a new opening, and goes with its conversation, with another decision and with the person")
    func doubtEnds() throws {
        var b = book(try proposing("p"))
        b.doubt("c", "p")
        b.open(ReplyAccess(available: true, paused: false))
        b.forget("other")
        #expect(b.doubtful == ["c"])
        b.forget("c")
        #expect(b.doubtful.isEmpty)
        b.doubt("c", "p")
        let first = b.trust("p"), second = b.trust("p")
        #expect(first && !second)
        b.doubt("c", "p")
        b.left()
        b.open(ReplyAccess(available: true, paused: false))
        b.heard("c", [try proposing("p", "done")])
        #expect(b.doubtful.isEmpty && b.cleared().isEmpty && b.ended("c") == nil)
    }

    @Test("a read says whether it was taken")
    func taken() throws {
        var b = book(try proposing("p"))
        let older = b.reading(), newer = b.reading()
        let results = [b.read("c", since: newer, [try proposing("p", "done")]), b.read("c", since: older, [try proposing("p")])]
        #expect(results == [true, false])
    }

    @Test("one the server refused to decide still waits")
    func stillThere() throws {
        var b = book(try proposing("p"))
        b.decided("c", reply: nil)
        #expect(ids(b.proposed()) == ["p"])
    }

    @Test("the opening says where one waits, once for each conversation")
    func opening() throws {
        let snapshot = try JSONDecoder().decode(Snapshot.self, from: Data(#"{"postgres":{"timeZone":"America/Maceio","boardReplies":[{"conversationId":"c","approvalUntil":9},{"conversationId":"c","approvalUntil":8},{"conversationId":"d","approvalUntil":null},{"conversationId":"e"}]}}"#.utf8))
        #expect(snapshot.proposedIn == ["c"])
        #expect(snapshot.serverZone == "America/Maceio")
    }

    @MainActor @Test("two quick taps go once, and one that fails lets go only of its own")
    func turns() async throws {
        struct No: Error {}
        let turns = Turns()
        await #expect(throws: No.self) {
            try await turns.run("a") {
                let again = await turns.run("a") { "again" }
                let other = await turns.run("b") { "other" }
                #expect(again == nil)
                #expect(other == "other")
                #expect(turns.has("a"))
                #expect(!turns.has("b"))
                throw No()
            }
        }
        #expect(!turns.has("a"))
        let after = await turns.run("a") { "after" }
        #expect(after == "after")
    }
}
