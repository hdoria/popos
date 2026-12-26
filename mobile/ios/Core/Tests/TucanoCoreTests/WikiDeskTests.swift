import Foundation
import Testing
@testable import TucanoCore

/// A wiki of one page, as the server keeps it: a change on another copy than the one it has is refused.
@MainActor
private final class Wiki: WikiServer {
    struct Failure: Error, Equatable { let why: String }
    enum Next { case lostBefore, lostAfter, refused }
    var page: (body: String, hash: String)? = ("Open at 9", "h1")
    private(set) var calls: [ServerCall] = []
    /// What happens to the next change: its answer is lost before or after it lands, or the server says no.
    var next: Next?
    var down = false
    /// The line goes with the next change's answer, and no page is read until it is back.
    var cut = false
    private var made = 1

    func write(_ body: String) {
        made += 1
        page = (body, "h\(made)")
    }

    func request(_ call: ServerCall) async throws -> JSON? {
        calls.append(call)
        await Task.yield()
        if down { throw Failure(why: "offline") }
        if call.method == "wikiPage" {
            return page.map { .object(["title": .string("Hours"), "kind": .string("fact"), "body": .string($0.body), "hash": .string($0.hash)]) } ?? .null
        }
        if call.method == "wikiHistory" {
            return try JSONDecoder().decode(JSON.self, from: Data(#"[{"id":1,"at":1,"action":"create","after":"Open at 8"},{"id":2,"at":2,"action":"edit","after":"Open at 9"}]"#.utf8))
        }
        let next = next
        self.next = nil
        if next == .lostBefore { throw Failure(why: "offline") }
        if next == .refused { throw Failure(why: "not yours") }
        let gone = call.method == "wikiRemove" && page == nil
        if call.params["expectedHash"] != .string(page?.hash ?? ""), !gone { throw Failure(why: "it changed") }
        if call.method == "wikiRemove" { page = nil } else { write("Open at 8") }
        if cut { down = true }
        if next == .lostAfter || cut { throw Failure(why: "offline") }
        return nil
    }
}

@MainActor
struct WikiDeskTests {
    private let wiki = Wiki()
    private let desk: WikiDesk
    private let seen: WikiPage
    private let version: WikiVersion

    init() throws {
        desk = WikiDesk(wiki)
        seen = try JSONDecoder().decode(WikiPage.self, from: Data(#"{"title":"Hours","kind":"fact","body":"Open at 9","hash":"h1"}"#.utf8))
        version = try JSONDecoder().decode(WikiVersion.self, from: Data(#"{"id":1,"at":1,"action":"create","after":"Open at 8"}"#.utf8))
    }

    private func now(_ end: WikiEnd) -> WikiPage? { if case .changed(let page) = end { page } else { nil } }

    @Test func aPageIsDeletedOverTheCopyThatWasSeen() async throws {
        #expect(try await desk.remove(seen) == .done)
        #expect(wiki.calls == [ServerCall("wikiRemove", ["title": .string("Hours"), "expectedHash": .string("h1")])])
    }

    @Test func aPageSomeoneChangedMeanwhileIsNotDeletedAndIsAskedAboutAsItIsNow() async throws {
        wiki.write("Open at 10")
        let changed = try #require(now(try await desk.remove(seen)))
        #expect(changed.body == "Open at 10")
        #expect(wiki.page != nil)
        // Told, the person deletes it as it is now. Changed once more, they are asked once more.
        wiki.write("Open at 11")
        let again = try #require(now(try await desk.remove(changed)))
        #expect(again.body == "Open at 11")
        #expect(try await desk.remove(again) == .done)
        #expect(wiki.page == nil)
    }

    @Test func aDeleteWhoseAnswerWasLostIsDoneOnceThePageIsGone() async throws {
        wiki.next = .lostBefore
        await #expect(throws: Wiki.Failure(why: "offline")) { try await desk.remove(seen) }
        wiki.next = .lostAfter
        #expect(try await desk.remove(seen) == .done)
    }

    @Test func whatTheServerRefusesForAnotherReasonSaysThatReason() async throws {
        wiki.next = .refused
        await #expect(throws: Wiki.Failure(why: "not yours")) { try await desk.remove(seen) }
    }

    @Test func withNoLineToFindOutThereWasNoAnswerAndAnotherTryGoes() async throws {
        wiki.down = true
        await #expect(throws: Wiki.Failure(why: "offline")) { try await desk.remove(seen) }
        wiki.down = false
        #expect(try await desk.remove(seen) == .done)
    }

    @Test func twoQuickTapsDeleteOnce() async throws {
        async let first = desk.remove(seen)
        async let second = desk.remove(seen)
        #expect(Set([try await first, try await second]) == [.done, .busy])
        #expect(wiki.calls.count == 1)
    }

    @Test func aChangeFromAnotherScreenIsToldOfTheFirstAndGoesOnceThatOneFailed() async throws {
        wiki.next = .refused
        let first = Task { try await desk.remove(seen) }
        while wiki.calls.isEmpty { await Task.yield() }
        #expect(try await desk.restore("Hours", version, over: seen) == .busy)
        await #expect(throws: Wiki.Failure(why: "not yours")) { try await first.value }
        #expect(try await desk.restore("Hours", version, over: seen) == .done)
    }

    @Test func aVersionComesBackOverTheCopyThatWasSeenOrOverNoneWhenItWasGone() async throws {
        #expect(try await desk.restore("Hours", version, over: seen) == .done)
        wiki.page = nil
        #expect(try await desk.restore("Hours", version, over: nil) == .done)
        #expect(wiki.calls == [
            ServerCall("wikiRestore", ["id": .number(1), "expectedHash": .string("h1")]),
            ServerCall("wikiRestore", ["id": .number(1), "expectedHash": .string("")]),
        ])
    }

    @Test func aVersionOfAPageSomeoneChangedOrDeletedMeanwhileDoesNotComeBack() async throws {
        wiki.write("Open at 10")
        #expect(now(try await desk.restore("Hours", version, over: seen))?.body == "Open at 10")
        #expect(wiki.page?.body == "Open at 10")
        wiki.page = nil
        #expect(try await desk.restore("Hours", version, over: seen) == .changed(nil))
        #expect(wiki.page == nil)
    }

    @Test func aVersionWhoseAnswerWasLostAndIsAskedAgainIsNotTakenForSomeoneElsesChange() async throws {
        // It landed, and the line went with its answer.
        wiki.cut = true
        await #expect(throws: Wiki.Failure(why: "offline")) { try await desk.restore("Hours", version, over: seen) }
        #expect(wiki.page?.body == "Open at 8")
        wiki.cut = false
        wiki.down = false
        #expect(try await desk.restore("Hours", version, over: seen) == .done)
    }

    @Test func theHistoryComesWithThePageAsItWasBeforeItWasRead() async throws {
        let read = try await desk.history("Hours")
        #expect(read.page?.hash == "h1")
        #expect(read.versions.map(\.id) == [2, 1])
        #expect(wiki.calls.map(\.method) == ["wikiPage", "wikiHistory"])
        wiki.page = nil
        #expect(try await desk.history("Hours").page == nil)
        wiki.down = true
        await #expect(throws: Wiki.Failure(why: "offline")) { try await desk.history("Hours") }
    }
}
