import Foundation
import Testing
@testable import TucanoCore

@Suite("The Core's texts")
struct WordsTests {
    /// The language of one test: the others run at the same time, and keep the phone's.
    @TaskLocal static var spoken: Bundle?

    static func language(_ name: String, _ words: [String: String]) throws -> Bundle {
        let folder = FileManager.default.temporaryDirectory.appending(path: "words-\(UUID().uuidString)/\(name).lproj")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try PropertyListSerialization.data(fromPropertyList: words, format: .xml, options: 0).write(to: folder.appending(path: "Localizable.strings"))
        return try #require(Bundle(url: folder))
    }

    @Test("come in the language the app speaks when they are said, for what was read before too")
    func follow() throws {
        Words.come(from: { Self.spoken ?? .main })
        let english = try Self.language("en", ["Mensagem apagada": "Message deleted", "sim": "yes", "não": "no", "(pulou)": "(skipped)", "Outra coisa: %@": "Something else: %@"])
        let decoder = JSONDecoder()
        let message = try decoder.decode(Message.self, from: Data(#"{"id":"m","deletedAt":1}"#.utf8))
        let decision = try decoder.decode(Decision.self, from: Data(#"{"kind":"single","question":"?","options":[{"label":"A"}]}"#.utf8))
        func said() -> [String] {
            [message.text, JSON.bool(true).plain ?? "", JSON.bool(false).plain ?? "", decision.label(of: Answer(skipped: true)), decision.label(of: Answer(other: "B"))]
        }
        let portuguese = ["Mensagem apagada", "sim", "não", "(pulou)", "Outra coisa: B"]
        #expect(said() == portuguese)
        Self.$spoken.withValue(english) { #expect(said() == ["Message deleted", "yes", "no", "(skipped)", "Something else: B"]) }
        #expect(said() == portuguese)
    }

    @Test("write a list as the language they are in does")
    func lists() throws {
        Words.come(from: { Self.spoken ?? .main })
        let words = ["Sozinha, ela pode consultar %@.": "By itself, it can look up %@.", "a wiki": "the wiki", "documentos": "documents"]
        let english = try Self.language("en", words), portuguese = try Self.language("pt-BR", [:])
        let sources = try JSONDecoder().decode(RoutineSources.self, from: Data(#"{"kinds":["wiki","documents"]}"#.utf8))
        Self.$spoken.withValue(english) { #expect(sources.said(shared: true).text == "By itself, it can look up the wiki and documents.") }
        Self.$spoken.withValue(portuguese) { #expect(sources.said(shared: true).text == "Sozinha, ela pode consultar a wiki e documentos.") }
    }
}
