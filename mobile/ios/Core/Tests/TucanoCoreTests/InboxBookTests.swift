import Foundation
import Testing
@testable import TucanoCore

/// What waits on this person: the order its reads end in, when one that failed goes again, and the questions that leave by
/// themselves. The Store only calls these (InboxBook.test.ts on Android).
@Suite("The inbox")
struct InboxBookTests {
    /// The server's clock, years from any the phone may show: only what is left counts.
    static let now = 5_000_000_000.0

    static func asks(_ id: String, _ left: Double? = nil) -> String {
        #"{"id":"\#(id)","agentId":"a","text":"\#(id)","state":"open","createdAt":1\#(left.map { #","deadlineAt":\#(now + $0)"# } ?? "")}"#
    }
    static func inbox(_ questions: [String], _ more: String = "") throws -> Inbox {
        try JSONDecoder().decode(Inbox.self, from: Data(#"{"approvals":[],"questions":[\#(questions.joined(separator: ","))]\#(more)}"#.utf8))
    }
    static func some(_ ids: String...) throws -> Inbox { try inbox(ids.map { asks($0) }) }

    /// A book with the whole state in place, at 0.
    static func open(_ first: Inbox) -> InboxBook {
        var b = InboxBook()
        b.asking()
        b.opened(first, now: 0)
        return b
    }
    static func ask(_ b: inout InboxBook) throws -> Int {
        let asked = b.ask()
        return try #require(asked)
    }
    /// Asks and ends at once.
    static func read(_ b: inout InboxBook, _ answer: Inbox?, now: Double = 0) throws -> InboxBook.AfterRead {
        let asked = try Self.ask(&b)
        return b.ended(asked, answer, now: now, live: true)
    }
    static func shown(_ b: InboxBook) -> [String]? { b.shown?.questions.map(\.id) }

    @Test("one read at a time, and one more at the end for all the news meanwhile, whose answer stands")
    func coalesces() throws {
        var b = try Self.open(Self.some("q1"))
        let first = try Self.ask(&b)
        let more = [b.ask(), b.ask()]
        #expect(more == [nil, nil])
        let one = try b.ended(first, Self.some("q2"), now: 0, live: true)
        #expect(one == .again && Self.shown(b) == ["q2"])
        let two = try Self.read(&b, Self.some("q3"))
        #expect(two == .over && Self.shown(b) == ["q3"])
    }

    @Test("a read from before the whole state, or from before what the server sent, does not undo it", arguments: [true, false])
    func older(whole: Bool) throws {
        var b = try Self.open(Self.some("q1"))
        let old = try Self.ask(&b)
        if whole { try b.opened(Self.some("new"), now: 0) } else { try b.told(Self.some("new"), now: 0) }
        let end = try b.ended(old, Self.some("old"), now: 0, live: true)
        #expect(end == .again && Self.shown(b) == ["new"])
    }

    @Test("without an inbox there is nothing to read")
    func none() throws {
        var b = try Self.open(Self.some("q1"))
        b.opened(nil, now: 0)
        let asked = b.ask()
        #expect(asked == nil && b.shown == nil && b.known)
        b.withdraw()
        #expect(b.shown == nil && b.known)
    }

    @Test("an access that changed empties it, until an answer from after that")
    func withdrawn() throws {
        var b = try Self.open(Self.some("q1"))
        let old = try Self.ask(&b)
        b.withdraw()
        #expect(Self.shown(b) == [] && !b.known)
        let before = try b.ended(old, Self.some("q1"), now: 0, live: true)
        #expect(before == .again && Self.shown(b) == [] && !b.known)
        let after = try Self.read(&b, Self.some("q2"))
        #expect(after == .over && Self.shown(b) == ["q2"] && b.known)
    }

    @Test("nor does a whole state asked for before that change bring it back; one asked for after does")
    func wholeStates() throws {
        var b = try Self.open(Self.some("q1"))
        b.asking()
        b.withdraw()
        try b.opened(Self.some("q1"), now: 0)
        #expect(Self.shown(b) == [] && !b.known)
        // What was read then failed: only the whole state says what this person may see.
        let failed = try Self.read(&b, nil)
        #expect(failed == .whole && b.wait(0) == nil)
        b.asking()
        try b.opened(Self.some("q2"), now: 0)
        #expect(Self.shown(b) == ["q2"] && b.known)
    }

    @Test("what was on its way when the person signed out says nothing of the next session")
    func signedOut() throws {
        var b = try Self.open(Self.inbox([Self.asks("q1", 500)], #","refreshInMs":500"#))
        b.dismissed("q9")
        _ = try Self.read(&b, nil)
        b.withdraw()
        let old = try Self.ask(&b)
        b.left()
        let asked = b.ask()
        let due = b.tick(9_999_999)
        #expect(b.shown == nil && b.known && b.wait(0) == nil && asked == nil && !due)

        b.asking()
        try b.opened(Self.some("new", "q9"), now: 0)
        let current = try Self.ask(&b)
        let late = try [b.ended(old, Self.some("old"), now: 0, live: true), b.ended(old, nil, now: 0, live: true)]
        #expect(late == [.over, .over] && Self.shown(b) == ["new", "q9"] && b.wait(0) == nil)
        // The one of this session is still on its way, and ends as any other.
        let another = b.ask()
        let end = try b.ended(current, Self.some("newer"), now: 0, live: true)
        #expect(another == nil && end == .again && Self.shown(b) == ["newer"])
    }

    @Test("a question closed from here leaves at once, and no answer from before that brings it back")
    func dismissed() throws {
        var b = try Self.open(Self.some("q1", "q2"))
        let old = try Self.ask(&b)
        b.dismissed("q1")
        #expect(Self.shown(b) == ["q2"])
        _ = try b.ended(old, Self.some("q1", "q2"), now: 0, live: true)
        #expect(Self.shown(b) == ["q2"])
        try b.told(Self.some("q1", "q2"), now: 0)
        #expect(Self.shown(b) == ["q2"])
        b.asking()
        try b.opened(Self.some("q1", "q2", "q3"), now: 0)
        #expect(Self.shown(b) == ["q2", "q3"])
        // Also when the read that follows fails.
        b.dismissed("q2")
        _ = try Self.read(&b, nil)
        #expect(Self.shown(b) == ["q3"])
    }

    @Test("a read that failed is tried again later each time, up to a minute, and starts over after one that came")
    func retries() throws {
        var b = try Self.open(Self.some("q1"))
        var waits: [Double] = []
        var now = 0.0
        for _ in 0..<7 {
            let end = try Self.read(&b, nil, now: now)
            let wait = try #require(b.wait(now))
            waits.append(wait)
            let early = b.tick(now + wait - 1)
            now += wait
            let due = b.tick(now)
            #expect(end == .over && !early && due)
        }
        #expect(waits == [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000])
        #expect(Self.shown(b) == ["q1"])
        _ = try Self.read(&b, Self.some("q2"), now: now)
        #expect(b.wait(now) == nil)
        _ = try Self.read(&b, nil, now: now)
        #expect(b.wait(now) == 2_000)
    }

    @Test("it is tried once: another read, the whole state or what the server sent takes its place", arguments: 0..<3)
    func replaced(by other: Int) throws {
        var b = try Self.open(Self.some("q1"))
        _ = try Self.read(&b, nil)
        #expect(b.wait(0) == 2_000)
        switch other {
        case 0: _ = b.ask()
        case 1: b.opened(Inbox(), now: 0)
        default: b.told(Inbox(), now: 0)
        }
        let due = b.tick(2_000)
        #expect(b.wait(0) == nil && !due)
    }

    @Test("without the line it is not tried again: the whole state comes with the next one")
    func offline() throws {
        var b = try Self.open(Self.some("q1"))
        let asked = try Self.ask(&b)
        let end = b.ended(asked, nil, now: 0, live: false)
        #expect(end == .over && b.wait(0) == nil)
    }

    @Test("a question leaves when the server’s own time says, and the inbox is read again")
    func expires() throws {
        var b = try Self.open(Self.inbox([Self.asks("q1", 3_000), Self.asks("q2", 9_000), Self.asks("q3")], #","refreshInMs":3000"#))
        #expect(b.wait(0) == 3_000)
        let early = b.tick(2_999)
        #expect(!early && Self.shown(b) == ["q1", "q2", "q3"])
        let first = b.tick(3_000)
        #expect(first && Self.shown(b) == ["q2", "q3"])
        // The next one is known already, also when that read fails.
        _ = try Self.read(&b, nil, now: 3_000)
        let retry = b.tick(5_000)
        #expect(retry && b.wait(5_000) == 4_000)
        let second = b.tick(9_000)
        #expect(second && Self.shown(b) == ["q3"] && b.wait(9_000) == nil)
    }

    @Test("a timer that fires late takes all that is over by then, and each answer counts from when it came")
    func late() throws {
        var b = try Self.open(Self.inbox([Self.asks("q1", 3_000), Self.asks("q2", 9_000)], #","refreshInMs":3000"#))
        let due = b.tick(60_000)
        #expect(due && Self.shown(b) == [])
        _ = try Self.read(&b, Self.inbox([Self.asks("q3", 3_000)], #","refreshInMs":3000"#), now: 70_000)
        #expect(b.wait(71_000) == 2_000)
    }

    @Test("what is over first may be something the apps do not show", arguments: [
        #","joined":[{"at":\#(now + 3_000 - 14 * 86_400_000 - 1)}],"refreshInMs":3000"#,
        #","toolProposals":[{"proposal":{"expiresAt":\#(now + 3_000)}}],"refreshInMs":3000"#,
    ])
    func others(more: String) throws {
        #expect(try Self.open(Self.inbox([Self.asks("q1", 9_000)], more)).wait(0) == 9_000)
    }

    @Test("a question stays when the server doesn’t say how long is left, and a long wait is taken in parts")
    func unsaid() throws {
        for quiet in [try Self.inbox([Self.asks("q1", 3_000)]), try Self.inbox([Self.asks("q1")], #","refreshInMs":3000"#)] {
            var b = Self.open(quiet)
            let due = b.tick(9_999_999_999)
            #expect(b.wait(0) == nil && !due && Self.shown(b) == ["q1"])
        }
        let far = 90 * 86_400_000.0
        var b = try Self.open(Self.inbox([Self.asks("q1", far)], #","refreshInMs":\#(far)"#))
        #expect(b.wait(0) == 3_600_000)
        let due = b.tick(3_600_000)
        #expect(!due && Self.shown(b) == ["q1"])
    }
}
