import Foundation
import Testing
@testable import TucanoCore

/// What a change of a summary sends. (Store.test.ts, on Android)
@Suite("A summary open on screen")
struct SummariesTests {
    private func channel(_ json: String) throws -> OpenSummary {
        .channel("c", try JSONDecoder().decode(ChannelSummary.self, from: Data(json.utf8)))
    }

    @Test("a channel's goes with the time it was read at, and with 0 when there was none")
    func channels() throws {
        let open = try channel(#"{"text":"So far","updatedAt":7,"until":3,"canEdit":true}"#)
        #expect(open.text == "So far" && open.canEdit && !open.isThread)
        #expect(open.changed("Better") == ["conversationId": .string("c"), "text": .string("Better"), "expectedAt": .number(7)])
        #expect(open.redone == ["conversationId": .string("c"), "expectedAt": .number(7)])
        let none = try channel(#"{"text":"","updatedAt":null,"until":null,"canEdit":false}"#)
        #expect(!none.canEdit && none.changed("First")["expectedAt"] == .number(0))
        #expect(throws: (any Error).self) { try channel("{}") }
    }

    @Test("a thread's goes by its first message, and having it redone sends nothing else")
    func threads() {
        let open = OpenSummary.thread("m1", text: "Said", at: 9)
        #expect(open.isThread && open.changed("Better") == ["rootId": .string("m1"), "text": .string("Better"), "expectedAt": .number(9)])
        #expect(open.redone == ["rootId": .string("m1")])
    }

    @Test("a direct conversation's has only one person to change it")
    func direct() {
        let open = OpenSummary.direct("dm", text: "Ours")
        #expect(open.changed("Mine") == ["conversationId": .string("dm"), "text": .string("Mine")])
        #expect(open.redone == ["conversationId": .string("dm")])
    }
}
