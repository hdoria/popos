import Foundation
import Testing
@testable import TucanoCore

@MainActor
@Suite("How a decided proposal is read back")
struct DecisionTests {
    private struct Read: Equatable {
        let known: Bool
        let status: String?
        let reads: Int
    }

    /// Each read as it comes out, and how the proposal is after it.
    private func reading(accepted: Bool, _ steps: (Reading, String?)...) async throws -> Read {
        let states = try steps.map { step in try step.1.map { try JSONDecoder().decode(ToolProposal.self, from: Data(#"{"id":"p","tool":"remember","status":"\#($0)","text":"x"}"#.utf8)) } }
        var reads = 0
        let end = await readBack(accepted: accepted) {
            reads += 1
            return steps[reads - 1].0
        } now: { states[reads - 1] }
        return Read(known: end.known, status: end.proposal?.status, reads: reads)
    }

    @Test func oneReadSaysHowItEnded() async throws {
        #expect(try await reading(accepted: true, (.taken, "done")) == Read(known: true, status: "done", reads: 1))
        #expect(try await reading(accepted: false, (.taken, "done")) == Read(known: true, status: "done", reads: 1))
    }

    @Test func overtakenBySomethingNewerThatSaysItNoOtherReadIsNeeded() async throws {
        #expect(try await reading(accepted: true, (.overtaken, "done")) == Read(known: true, status: "done", reads: 1))
    }

    @Test func overtakenBySomethingThatSaysNothingOfItReadsAgain() async throws {
        #expect(try await reading(accepted: true, (.overtaken, nil), (.overtaken, nil), (.overtaken, "pending"), (.taken, "refused")) == Read(known: true, status: "refused", reads: 4))
        #expect(try await reading(accepted: false, (.overtaken, "pending"), (.taken, "done")) == Read(known: true, status: "done", reads: 2))
    }

    @Test func oneThatMayNeverHaveArrivedIsBelievedWhenItStillWaits() async throws {
        #expect(try await reading(accepted: false, (.taken, "pending")) == Read(known: true, status: "pending", reads: 1))
    }

    @Test func takenByTheServerAndStillWaitingItIsReadThreeTimesAtMost() async throws {
        #expect(try await reading(accepted: true, (.taken, "pending"), (.taken, "pending"), (.taken, "pending")) == Read(known: false, status: "pending", reads: 3))
    }

    @Test func goneFromTheAnswerOrWithoutOneNothingSaysHowItEnded() async throws {
        #expect(try await reading(accepted: true, (.taken, nil)) == Read(known: true, status: nil, reads: 1))
        #expect(try await reading(accepted: true, (.failed, nil)) == Read(known: false, status: nil, reads: 1))
    }

    @Test func overtakenEveryTimeItStopsAllTheSame() async {
        var reads = 0
        let end = await readBack(accepted: true) { reads += 1; return .overtaken } now: { nil }
        #expect(!end.known && end.proposal == nil && reads == 30)
    }
}

@Suite("What a bar says of the decisions that ended")
struct ToldTests {
    @Test func theLastOneTakesThePlaceOfTheOneBefore() {
        var told = Told()
        let said = [told.next(nil, "One.", lost: false), told.next("One.", "Two.", lost: false)]
        #expect(said == ["One.", "Two."])
    }

    @Test func oneWhoseAnswerWasLostSharesItWithWhateverComesWhileItShows() {
        var told = Told()
        let said = [
            told.next(nil, "Lost.", lost: true), told.next("Lost.", "One.", lost: false), told.next("Lost. One.", "Two.", lost: false),
            told.next(nil, "Three.", lost: false), told.next("Three.", "Lost.", lost: true),
        ]
        #expect(said == ["Lost.", "Lost. One.", "Lost. One. Two.", "Three.", "Three. Lost."])
    }

    @Test func theSameWordsAreSaidOnceAndOtherWordsInTheBarAreNotKept() {
        var told = Told()
        let said = [told.next(nil, "Lost.", lost: true), told.next("Lost.", "Lost.", lost: false), told.next("Something else", "One.", lost: false)]
        #expect(said == ["Lost.", "Lost.", "One."])
    }
}
