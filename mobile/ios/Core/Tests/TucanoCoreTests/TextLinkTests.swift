import Foundation
import Testing
@testable import TucanoCore

@Suite("A link written in a text")
struct TextLinkTests {
    private func to(_ url: String) throws -> TextLink { TextLink.decide(try #require(URL(string: url)), server: URL(string: "https://ana.example.com")!) }

    @Test("goes to the browser or mail", arguments: ["https://example.com/x", "HTTP://example.com", "mailto:a@example.com", "https://ana.example.com.evil.com/", "https://ana.example.com@evil.com/"])
    func outside(_ url: String) throws { #expect(try to(url) == .outside) }

    @Test("opens a page of this server here", arguments: ["https://ana.example.com/file", "https://ANA.example.com"])
    func server(_ url: String) throws { #expect(try to(url) == .server) }

    @Test("opens a place of the app")
    func places() throws {
        let wiki = Markdown.wikiLinks("[[Preços 100%]]").split(separator: "(")[1].dropLast()
        #expect(try to(String(wiki)) == .wiki("Preços 100%"))
        #expect(try to("#/wiki/page/Pre%C3%A7os") == .wiki("Preços"))
        #expect(try to("#/wiki/page/a/b") == .wiki("a/b"))
        #expect(try to("#/c/geral") == .chat("geral"))
        #expect(try to("#/agent/vera") == .agent("vera"))
    }

    @Test("goes nowhere with anything else", arguments: [
        "tel:123", "sms:123", "tucano://connect?x", "tucano://ana.example.com/x", "file:///etc/hosts", "javascript:alert(1)", "app-settings:", "whatsapp://send",
        "https:", "example.com", "/x", "#", "#x", "#/", "#/c/", "#/wiki", "#/agent/a/study", "tucano-wiki:", "#/c/%E0",
    ])
    func nowhere(_ url: String) throws { #expect(try to(url) == .refuse) }
}
