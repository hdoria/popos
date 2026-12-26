import Testing
@testable import TucanoCore

/// One read at a time, however much news asks for it.
@Suite("Reading again")
struct RereadTests {
    @Test("news while a read is on its way asks for one more at the end, however much of it there is")
    func coalesces() {
        var r = Reread()
        let asked = [r.ask(), r.ask(), r.ask(), r.ask()]
        #expect(asked == [true, false, false, false])
        let first = r.ended()
        #expect(first.keep && first.again)
        let next = r.ask()
        let last = r.ended()
        #expect(next && last.keep && !last.again)
        let free = r.ask()
        #expect(free)
    }

    @Test("what came another way is not undone by a read from before it, and is read once more")
    func told() {
        var r = Reread()
        r.told()
        let asked = r.ask()
        r.told()
        let older = r.ended()
        #expect(asked && !older.keep && older.again)
        let next = r.ask()
        let last = r.ended()
        #expect(next && last.keep && !last.again)
    }
}
