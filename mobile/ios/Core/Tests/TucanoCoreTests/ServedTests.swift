import Foundation
import Testing
@testable import TucanoCore

struct ServedTests {
    private func served(_ json: String) throws -> Served {
        try JSONDecoder().decode(Snapshot.self, from: Data(json.utf8)).served
    }

    @Test func aServerWithNoListAnswersEverything() throws {
        #expect(try served("{}").all(["saveAgent"]))
        #expect(Served().all(["saveAgent", "addConnector"]))
    }

    @Test func theListSaysWhatIsAnswered() throws {
        let some = try served(#"{"postgres":{"methods":["send","saveRoutine"]}}"#)
        #expect(some.all(["send"]))
        #expect(some.all(["send", "saveRoutine"]))
        #expect(!some.all(["saveAgent"]))
        #expect(!some.all(["send", "saveAgent"]))
    }

    /// It says that it has a list, and the list can't be read: nothing is offered on a guess.
    @Test(arguments: [#"{"postgres":{}}"#, #"{"postgres":{"methods":[]}}"#, #"{"postgres":{"methods":"send"}}"#, #"{"postgres":true}"#])
    func anUnreadableListAnswersNothing(_ json: String) throws {
        #expect(try !served(json).all(["send"]))
    }

    @Test func aNullListIsNoList() throws {
        #expect(try served(#"{"postgres":null}"#).all(["send"]))
    }
}
