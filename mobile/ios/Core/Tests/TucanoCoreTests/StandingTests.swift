import Testing
@testable import TucanoCore

@Test("a card takes no decision when it has just come up, nor when what is around it has just changed")
func standing() {
    var card = Standing()
    #expect(!card.takes(at: 10))
    card.seen("p1,p2", at: 1)
    #expect([1, 1.59, 1.6].map(card.takes(at:)) == [false, false, true])
    // Drawn again with the same around it, it goes on as it was.
    card.seen("p1,p2", at: 1.7)
    #expect(card.takes(at: 1.7))
    card.seen("p2", at: 2)
    #expect([2.024, 2.59, 2.6].map(card.takes(at:)) == [false, false, true])
}
