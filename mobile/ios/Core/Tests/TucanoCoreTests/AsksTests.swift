import Foundation
import Testing
@testable import TucanoCore

struct AsksTests {
    @Test("reads the work one agent handed another, as the server sends it")
    func wire() throws {
        let m = try JSONDecoder().decode(Message.self, from: Data(#"{"id":"m","conversationId":"dm","author":{"kind":"agent","id":"lia"},"text":"Pedi.","at":1,"run":{"status":"done","steps":[],"delegations":[{"id":"d1","to":"theo","conversationId":"dados","rootId":"r1"}]}}"#.utf8))
        #expect(m.run?.asks.first?.rootId == "r1" && m.run?.ask == nil)
        let back = try JSONDecoder().decode(Message.self, from: Data(#"{"id":"m2","conversationId":"dm","author":{"kind":"agent","id":"theo"},"text":"Sobre o pedido em #dados:\n\nFeito.","at":2,"run":{"status":"done","steps":[],"delegation":{"id":"d1","to":"theo","conversationId":"dados","rootId":"r1","back":"result"}}}"#.utf8))
        #expect(back.run?.ask?.back == "result")
        let event = #"{"event":{"type":"delegations","delegations":[{"id":"d1","from":"lia","to":"theo","conversationId":"dados","rootId":"r1","text":"veja a conversão","state":"open","createdAt":5,"asking":"m9"}]}}"#
        if case .event(.asks(let list))? = Incoming.parse(event: "message", data: event) {
            #expect(list.count == 1 && list[0].isOpen && list[0].asking == "m9" && list[0].from == "lia")
        } else { Issue.record("asks") }
        let old = try JSONDecoder().decode(Snapshot.self, from: Data("{}".utf8))
        #expect(old.asks.isEmpty)
    }
}
