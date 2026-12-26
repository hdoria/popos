import Foundation
import Testing
@testable import TucanoCore

/// What stays of a conversation or of a permission this person no longer has. The Android Store's tests
/// (Leaving.test.ts) go through the same cases with the whole Store.
@Suite("What leaves with an access")
struct HistoryTests {
    private func make<T: Decodable>(_ type: T.Type, _ json: String) throws -> T { try JSONDecoder().decode(type, from: Data(json.utf8)) }
    private func message(_ id: String, _ conversation: String = "c", at: Double, _ more: String = "") throws -> Message {
        try make(Message.self, #"{"id":"\#(id)","conversationId":"\#(conversation)","text":"\#(id)","at":\#(at)\#(more)}"#)
    }
    private func conversation(_ id: String, _ kind: String = "channel", _ more: String = "") throws -> Conversation {
        try make(Conversation.self, #"{"id":"\#(id)","kind":"\#(kind)","name":"\#(id)"\#(more)}"#)
    }
    private let opening = #"{"conversations":[{"id":"c","kind":"channel"},{"id":"d","kind":"channel"}],"since":{"c":10,"d":10},"messages":[{"id":"c1","conversationId":"c","at":11},{"id":"c2","conversationId":"c","at":12,"threadId":"c1"},{"id":"d1","conversationId":"d","at":13}]}"#
    private func opened() throws -> History {
        var h = History()
        let asked = h.asking()
        h.open(try make(Snapshot.self, opening), asked: asked, keep: false)
        return h
    }
    private func older(_ h: inout History, _ id: String) throws -> History.Page {
        let page = h.older(id)
        return try #require(page)
    }
    private func ids(_ h: History) -> [String] { h.messages.keys.sorted() }

    @Test("a conversation takes its messages, and news of it that comes late brings nothing")
    func leaves() throws {
        var h = try opened()
        let left = h.leave("c")
        #expect(left == ["c1", "c2"])
        #expect(ids(h) == ["d1"] && h.index.thread("c1").isEmpty && h.gone("c") && !h.gone("d") && !h.gone(nil))
        h.heard(try message("c3", at: 14))
        let late = h.changed(try message("c1", at: 11))
        #expect(!late)
        #expect(ids(h) == ["d1"])
        h.told(try conversation("c"))
        h.heard(try message("c4", at: 15))
        #expect(ids(h) == ["c4", "d1"] && !h.gone("c"))
    }

    @Test("a conversation that comes back is read from its end, not from where it was before it went")
    func backFromTheEnd() throws {
        var h = try opened()
        let page = try older(&h, "c")
        try h.join(page, [], since: 5)
        for whole in [false, true] {
            if whole { try h.join(older(&h, "c"), [], since: 0) }
            #expect(h.whole.contains("c") == whole)
            h.leave("c")
            h.told(try conversation("c"))
            let again = try older(&h, "c")
            #expect(again.before == 9_007_199_254_740_991 && !h.whole.contains("c"))
        }
        #expect(String(decoding: try JSONEncoder().encode(JSON.number(older(&h, "c").before)), as: UTF8.self) == "9007199254740991")
        let last = try older(&h, "c")
        try h.join(last, [message("c1", at: 11)], since: 0)
        #expect(ids(h) == ["c1", "d1"] && h.whole.contains("c"))
    }

    @Test("a whole state from before does not undo what changed while it was on its way")
    func lateSnapshotAndChanges() throws {
        var h = try opened()
        let asked = h.asking()
        h.changed(try message("c1", at: 11))
        h.removed(["c2"])
        h.open(try make(Snapshot.self, opening), asked: asked, keep: true)
        #expect(h.messages["c1"]?.text == "c1" && ids(h) == ["c1", "d1"])
    }

    @Test("a page asked for before it went is dropped, also when it came back meanwhile")
    func latePage() throws {
        var h = try opened()
        let lost = try older(&h, "c"), kept = try older(&h, "d")
        #expect(lost.before == 10 && h.counts(lost))
        h.leave("c")
        #expect(!h.counts(lost) && h.counts(kept))
        h.told(try conversation("c"))
        #expect(!h.counts(lost))
        let again = try older(&h, "c")
        #expect(h.counts(again))
        // A new whole state, or another session: what was asked for before it is from before it.
        h.open(try make(Snapshot.self, opening), asked: h.asking(), keep: true)
        #expect(!h.counts(kept))
        let before = try older(&h, "d")
        h.clear()
        #expect(!h.counts(before) && h.messages.isEmpty)
    }

    @Test("a page does not undo what changed while it was on its way, and brings what changed before")
    func pageAndChanges() throws {
        var h = try opened()
        h.changed(try message("o0", at: 4, #","threadId":"x""#))
        let page = try older(&h, "c")
        var better = try message("o1", at: 5)
        better.text = "better"
        h.changed(better)
        h.changed(try message("o2", at: 6, #","deletedAt":9"#))
        h.removed(["o3"])
        let read = try [message("o0", at: 4), message("o1", at: 5), message("o2", at: 6), message("o3", at: 7), message("o4", at: 8)]
        try h.join(page, read, since: 0)
        #expect(ids(h) == ["c1", "c2", "d1", "o0", "o1", "o2", "o4"])
        #expect(h.messages["o1"]?.text == "better" && h.messages["o2"]?.deleted == true && h.messages["o0"]?.threadId == nil)
        let more = h.older("c")
        #expect(h.whole == ["c"] && more == nil)
        let stuck = try older(&h, "d")
        #expect(throws: History.WrongPage.self) { try h.join(stuck, [], since: 10) }
    }

    @Test("a page brings a thread's summary written while it was on its way, unless it was undone since")
    func pageAndSummaries() throws {
        func summary(_ text: String, _ at: Int) -> String { #","threadSummary":{"text":"\#(text)","until":1,"at":\#(at)}"# }
        var h = try opened()
        let page = try older(&h, "c")
        h.summed("o1", "new", at: 10)
        h.changed(try message("o2", at: 6, summary("old", 9)))
        h.summed("o2", "new", at: 10)
        h.summed("o3", "new", at: 10)
        h.changed(try message("o3", at: 7))
        h.summed("o4", "new", at: 10)
        try h.join(page, [message("o1", at: 5, summary("old", 9)), message("o2", at: 6), message("o3", at: 7), message("o4", at: 8, summary("newest", 11))], since: 4)
        #expect(["o1", "o2", "o3", "o4"].map { h.messages[$0]?.threadSummary } == ["new", "new", nil, "newest"])
    }

    @Test("a whole state from before a conversation went does not bring it back, and a later one does")
    func lateSnapshot() throws {
        var h = try opened()
        let asked = h.asking()
        h.leave("c")
        h.open(try make(Snapshot.self, opening), asked: asked, keep: true)
        #expect(ids(h) == ["d1"] && h.gone("c") && !h.whole.contains("c"))
        h.open(try make(Snapshot.self, opening), asked: h.asking(), keep: true)
        #expect(ids(h) == ["c1", "c2", "d1"] && !h.gone("c"))
    }

    @Test("pages read before a new whole state stay when the two meet")
    func pagesStay() throws {
        var h = try opened()
        let page = try older(&h, "c")
        try h.join(page, [try message("c0", at: 5)], since: 5)
        h.open(try make(Snapshot.self, opening), asked: h.asking(), keep: true)
        let next = try older(&h, "c")
        #expect(ids(h).contains("c0") && next.before == 5)
    }

    @Test("a thread's summary from before people came in shows only in a direct conversation")
    func summaries() throws {
        let said = #","threadSummary":{"text":"Said","until":1,"at":9}"#
        var h = History()
        let json = #"{"conversations":[{"id":"c","kind":"channel"},{"id":"dm","kind":"dm"}],"messages":[{"id":"early","conversationId":"c","at":6\#(said)},{"id":"later","conversationId":"c","at":30\#(said)},{"id":"ours","conversationId":"dm","at":6\#(said)}],"postgres":{"methods":[],"summaryFloor":20}}"#
        h.open(try make(Snapshot.self, json), asked: h.asking(), keep: false)
        #expect(["early", "later", "ours"].map { h.messages[$0]?.threadSummary } == [nil, "Said", "Said"])
        let summed = [h.summed("early", "Again", at: 10), h.summed("later", "Again", at: 10), h.summed("later", "Old", at: 9)]
        #expect(summed == [false, true, false])
        h.changed(try message("early", at: 6, said))
        #expect(h.messages["early"]?.threadSummary == nil)
        #expect(try h.hidesSummary(message("x", at: 1)))
        h.invited(40)
        #expect(h.messages["later"]?.threadSummary == nil && h.messages["ours"]?.threadSummary == "Said")
        if case .event(.invites(let floor))? = Incoming.parse(event: "message", data: #"{"event":{"type":"invites","summaryFloor":20}}"#) { #expect(floor == 20) } else { Issue.record("invites") }
    }

    @Test("a conversation's files and drafts go with it, and only its own")
    func filesAndDrafts() throws {
        let files = try make([Artifact].self, #"[{"id":"1","name":"a","conversationId":"c"},{"id":"2","name":"b","messageId":"c1"},{"id":"3","name":"c","conversationId":"d","messageId":"d1"},{"id":"4","name":"d"}]"#)
        #expect(Access.files(files, without: "c", ["c1"]).map(\.id) == ["3", "4"])
        #expect(Access.drafts(["c|", "c|c1", "cc|", "d|c"], of: "c") == ["c|", "c|c1"])
        #expect(["c|", "c|c1"].map(Access.conversation(ofDraft:)) == ["c", "c"])
    }

    @Test("without managing agents, the ones in test go with their direct conversations, and the others lose their instructions")
    func withoutManaging() throws {
        let agents = try make([Agent].self, #"[{"id":"a","name":"Ana","instructions":"Be brief","ai":{"provider":"x"}},{"id":"t","name":"Teo","instructions":"Plan","testing":true}]"#)
        let conversations = try [make(Conversation.self, #"{"id":"dt","kind":"dm","name":"t"}"#), make(Conversation.self, #"{"id":"da","kind":"dm","name":"a"}"#), make(Conversation.self, #"{"id":"c","kind":"channel","name":"t"}"#)]
        let left = Access.withoutManaging(agents, conversations)
        #expect(left.lost == ["dt"] && left.agents.map(\.id) == ["a"])
        #expect(left.agents[0].raw["instructions"] == .string("") && left.agents[0].raw["ai"] == nil && left.agents[0].name == "Ana")
    }

    @Test("an agent deleted for good stays so, and a channel that is new or back is news for the inbox")
    func comesAndGoes() throws {
        let gone = try make(Agent.self, #"{"id":"a","name":"Ana","archived":true,"deleted":true}"#), here = Agent(id: "a", name: "Ana")
        #expect(Access.revives(gone, here) && !Access.revives(gone, gone) && !Access.revives(here, here) && !Access.revives(nil, here))
        let c = try conversation("c"), away = try conversation("c", "channel", #","archived":true"#)
        #expect(Access.comesBack(nil, c) && Access.comesBack(away, c))
        #expect(!Access.comesBack(c, c) && !Access.comesBack(c, away) && !Access.comesBack(nil, away))
        #expect(try !Access.comesBack(nil, conversation("d", "dm")))
    }

    @Test("news says whose content it brings")
    func content() {
        func of(_ json: String) -> String? { if case .event(let e)? = Incoming.parse(event: "message", data: #"{"event":\#(json)}"#) { e.content } else { "none" } }
        for type in ["message", "message_changed"] { #expect(of(#"{"type":"\#(type)","message":{"id":"m","conversationId":"c","at":1}}"#) == "c") }
        #expect(of(#"{"type":"artifact","artifact":{"id":"f","name":"f","conversationId":"c"}}"#) == "c")
        #expect(of(#"{"type":"agent_replies","conversationId":"c","replies":[]}"#) == "c")
        #expect(of(#"{"type":"agent_draft","conversationId":"c","replyId":"r","draft":""}"#) == "c")
        #expect(of(#"{"type":"conversation_removed","id":"c"}"#) == nil)
    }
}
