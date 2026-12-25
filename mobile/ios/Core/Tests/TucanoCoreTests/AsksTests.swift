import Foundation
import Testing
@testable import TucanoCore

struct AsksTests {
    @Test("reads the work one agent handed another, as the server sends it")
    func wire() throws {
        let event = #"{"event":{"type":"delegations","delegations":[{"id":"d1","from":"lia","to":"theo","conversationId":"dados","rootId":"r1","text":"veja a conversão","state":"open","createdAt":5,"asking":"m9"}]}}"#
        if case .event(.asks(let list))? = Incoming.parse(event: "message", data: event) {
            #expect(list.count == 1 && list[0].isOpen && list[0].asking == "m9" && list[0].from == "lia")
        } else { Issue.record("asks") }
        let old = try JSONDecoder().decode(Snapshot.self, from: Data("{}".utf8))
        #expect(old.asks.isEmpty)
    }
}
