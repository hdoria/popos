import Foundation
import Testing
@testable import TucanoCore

/// A memory an agent's answer proposed (src/shared/tool-approvals.ts ToolProposalView), for whoever asked to decide.
@Suite("A memory an agent proposes")
struct ProposalsTests {
    private func proposing(_ id: String, _ status: String = "pending", tool: String = "remember", at: Int = 1, thread: String? = nil) throws -> AgentReply {
        let place = thread.map { #""threadId":"\#($0)","# } ?? ""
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
        #expect(b.proposed().first?.proposal?.text == "words of p1a")
    }

    @Test("only a memory: this phone has no card for the other tools")
    func others() throws {
        #expect(book(try proposing("p", tool: "create_task")).proposed().isEmpty)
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

    @Test("may be approved only once all its words were in view")
    func inView() {
        #expect(!allInView(nil, room: 150))
        #expect(!allInView(151, room: 150))
        #expect(allInView(150, room: 150))
        #expect(allInView(nil, room: nil))
    }

    @Test("one the server refused to decide still waits")
    func stillThere() throws {
        var b = book(try proposing("p"))
        b.decided("c", reply: nil)
        #expect(ids(b.proposed()) == ["p"])
    }

    @Test("the opening says where one waits, once for each conversation")
    func opening() throws {
        let snapshot = try JSONDecoder().decode(Snapshot.self, from: Data(#"{"postgres":{"boardReplies":[{"conversationId":"c","approvalUntil":9},{"conversationId":"c","approvalUntil":8},{"conversationId":"d","approvalUntil":null},{"conversationId":"e"}]}}"#.utf8))
        #expect(snapshot.proposedIn == ["c"])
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
