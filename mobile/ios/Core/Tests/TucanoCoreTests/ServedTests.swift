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

    @Test func aConversationIsSilencedOnlyWhereThereAreNoticesToSilence() throws {
        let push = try served(#"{"postgres":{"methods":["setPush"]}}"#)
        #expect(push.silences("a", muted: ["a"]) && !push.silences("b", muted: ["a"]))
        #expect(Served().silences("a", muted: ["a"]))
        #expect(try !served(#"{"postgres":{"methods":["sendMessage"]}}"#).silences("a", muted: ["a"]))
    }

    @Test func aNullListIsNoList() throws {
        #expect(try served(#"{"postgres":null}"#).all(["send"]))
    }

    /// The few fields the app keeps to open offline (Offline.swift, `cache`).
    @Test func whatIsKeptForOfflineSaysWhatIsAnsweredAndWhoIsGone() throws {
        let kept = #"{"messages":[],"you":null,"people":[],"conversations":[],"agents":[{"id":"gone","name":"Vera","archived":true,"deleted":true},{"id":"away","name":"Nico","archived":true}],"postgres":{"methods":["send"]}}"#
        let snap = try JSONDecoder().decode(Snapshot.self, from: Data(kept.utf8))
        #expect(snap.served.all(["send"]))
        #expect(!snap.served.all(["saveAgent"]))
        #expect(snap.agents.map(\.archived) == [true, true])
        #expect(snap.agents.map(\.deleted) == [true, false])
    }
}
