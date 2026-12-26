import Foundation
import Testing
@testable import TucanoCore

@Suite("What the wiki takes of the conversations")
struct WikiMessagesTests {
    private func takes(_ conversation: String = "", _ message: String = #""author":{"kind":"person","id":"me"},"text":"We open at nine""#) throws -> Bool {
        let place = try JSONDecoder().decode(Conversation.self, from: Data(#"{"id":"c","name":"team","members":[]\#(conversation.isEmpty ? #","kind":"channel""# : ",\(conversation)")}"#.utf8))
        return try said(message).wikiTakes(in: place)
    }
    private func said(_ message: String) throws -> Message {
        try JSONDecoder().decode(Message.self, from: Data(#"{"id":"m","conversationId":"c","at":1,\#(message)}"#.utf8))
    }

    @Test("what a person or an agent said in an open channel")
    func open() throws {
        #expect(try takes())
        #expect(try takes("", #""author":{"kind":"agent","id":"a"},"text":"x""#))
    }

    @Test("nothing from a direct conversation, a closed channel, one of two people or one put away", arguments: [
        #""kind":"dm""#, #""kind":"channel","people":[{"id":"me","since":1}]"#, #""kind":"channel","pair":true"#, #""kind":"channel","archived":true"#,
    ])
    func elsewhere(_ conversation: String) throws {
        #expect(try !takes(conversation))
        #expect(try !said(#""author":{"kind":"person","id":"me"},"text":"x""#).wikiTakes(in: nil))
    }

    @Test("no failed answer, line of the app, routine or message without words", arguments: [
        #""author":{"kind":"agent","id":"a"},"text":"x","failed":true"#, #""author":{"kind":"system"},"text":"x""#,
        #""author":{"kind":"routine","id":"r"},"text":"x""#, #""author":{"kind":"person","id":"me"},"text":" \n""#,
    ])
    func others(_ message: String) throws { #expect(try !takes("", message)) }
}
