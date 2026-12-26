import Foundation
import Testing
@testable import TucanoCore

/// The same cases as the Android app's (AgentFiles.test.ts).
struct AgentFilesTests {
    private static func decoded<T: Decodable>(_ json: String) -> T { try! JSONDecoder().decode(T.self, from: Data(json.utf8)) }
    private static func agent(_ id: String, _ more: String = "") -> Agent {
        decoded(#"{"id":"\#(id)","name":"\#(id.uppercased())","handle":"\#(id)"\#(more)}"#)
    }
    private static func channel(_ more: String = #","members":["lia"]"#) -> Conversation {
        decoded(#"{"id":"c","kind":"channel","name":"team"\#(more)}"#)
    }
    private static func dm(_ name: String) -> Conversation { decoded(#"{"id":"d","kind":"dm","name":"\#(name)"}"#) }

    private let lia = agent("lia"), bob = agent("bob")
    private var agents: [Agent] {
        [lia, bob, Self.agent("old", #","archived":true"#), Self.agent("trial", #","testing":true"#), Self.agent("tuca", #","kind":"tuca""#)]
    }
    private func says(_ text: String, _ c: Conversation? = channel(), shared: Bool = false) -> [String] {
        Mentions.called(by: text, in: c, agents: agents, shared: shared).map(\.id)
    }

    private static let mb = 1024 * 1024
    private static let pdf = Data("%PDF-1.4 made up".utf8), notes = Data("plain notes, and no more".utf8)
    private static func pdf(_ size: Int) -> Data { Data("%PDF-".utf8) + Data(count: size - 5) }

    @Test("a direct conversation calls its agent, whatever is written")
    func direct() {
        #expect(says("hi @bob", Self.dm("lia")) == ["lia"])
        #expect(says("hi", Self.dm("old")).isEmpty)
        #expect(says("hi", Self.dm("unknown")).isEmpty)
    }

    @Test("a channel calls the ones named, once each and in order, with or without other people")
    func named() {
        #expect(says("@Bob and @lia, and @bob again", shared: true) == ["bob", "lia"])
        #expect(says("@bob", Self.channel("")) == ["bob"])
        // One archived, one in test, one that isn't of the team, one that isn't here: nobody else answers in their place.
        for name in ["old", "trial", "tuca", "unknown"] { #expect(says("@\(name) hi").isEmpty) }
    }

    @Test("with no name, only the one agent of a channel where the person is alone, unless someone chose who answers")
    func alone() {
        #expect(says("hi") == ["lia"])
        #expect(says("hi", Self.channel(#","members":["lia","old"]"#)) == ["lia"])
        #expect(says("  ").isEmpty)
        #expect(says("hi", shared: true).isEmpty)
        #expect(says("hi", Self.channel(#","members":["lia"],"answers":"lead""#)).isEmpty)
        #expect(says("hi", Self.channel(#","members":["lia","bob"]"#)).isEmpty)
        // One this person can't see may be there too: the server counts it.
        #expect(says("hi", Self.channel(#","members":["lia","hidden"]"#)).isEmpty)
        #expect(says("hi", Self.channel("")).isEmpty)
    }

    @Test("nobody is called between two people, in a conversation set aside or in one that isn't here")
    func nobody() {
        #expect(says("@lia hi", Self.channel(#","pair":true"#)).isEmpty)
        #expect(says("@lia hi", Self.channel(#","archived":true"#)).isEmpty)
        #expect(says("@lia hi", nil).isEmpty)
    }

    @Test("names are read as the server reads them")
    func handles() {
        #expect(Mentions.handles("@lia, (@bob) é@ana x@no @@no a_@no @x `@code` @a-b- @LIA @anaé") == ["lia", "bob", "ana", "a-b"])
        #expect(Mentions.handles("```\n@lia\n``` @bob\n~~~ @open") == ["bob"])
    }

    private func offer(_ files: [Data], called: [Agent]? = nil, text: String = "read", computes: (Agent) -> Bool = { _ in false }) -> FileOffer? {
        FileOffer(text, files: files, called: called ?? [lia], computes: computes)
    }

    @Test("the option is there for a picture or a PDF, by what is in the file")
    func kinds() {
        let pictures = [Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1]), Data([0xFF, 0xD8, 0xFF, 0xE0]), Data("GIF89a".utf8), Data("RIFF1234WEBPVP8 ".utf8)]
        for file in pictures + [Self.pdf] { #expect(offer([file])?.leave == FileLeave(any: false, to: ["lia"])) }
        #expect(offer([Self.notes, Self.pdf], called: [bob, lia])?.leave == FileLeave(any: false, to: ["bob", "lia"]))
        #expect(offer([Self.notes]) == nil)
        #expect(offer([Data("RIFF1234WAVEfmt ".utf8)]) == nil)
        #expect(offer([Data()]) == nil)
    }

    @Test("it is for any file when every agent has a computer to open it on")
    func computers() {
        #expect(offer([Self.notes]) { _ in true }?.leave == FileLeave(any: true, to: ["lia"]))
        #expect(offer([Self.notes, Self.pdf], called: [lia, bob]) { $0.id == "lia" }?.leave == FileLeave(any: false, to: ["lia", "bob"]))
        #expect(offer([Self.notes], called: [lia, bob]) { $0.id == "lia" } == nil)
    }

    @Test("it isn't there without an agent, a file or words")
    func nothing() {
        #expect(offer([Self.pdf], called: []) == nil)
        #expect(offer([]) { _ in true } == nil)
        #expect(offer([Self.pdf], text: " \n") == nil)
    }

    @Test("over the limits it says which and gives no leave, unless the files go to a computer")
    func limits() {
        func over(_ sizes: Int...) -> FileOffer? { offer(sizes.map(Self.pdf)) }
        #expect(over(Self.mb, Self.mb, Self.mb)?.over == nil)
        #expect(over(9, 9, 9, 9)?.over == .count)
        #expect(over(9, 9, 9, 9)?.leave == nil)
        #expect(over(5 * Self.mb)?.over == nil)
        #expect(over(5 * Self.mb + 1)?.over == .size)
        #expect(over(4 * Self.mb, 4 * Self.mb)?.over == nil)
        #expect(over(4 * Self.mb, 4 * Self.mb, 9)?.over == .total)
        // What stays in the chat doesn't count.
        #expect(offer([Self.pdf, Self.notes, Self.notes, Self.notes])?.leave != nil)
        #expect(offer(Array(repeating: Self.pdf, count: 4)) { _ in true }?.leave == FileLeave(any: true, to: ["lia"]))
    }

    @Test("a leave goes to the agents it was given for, in any order, and to no one else")
    func reaches() {
        #expect(FileLeave(any: false, to: ["lia", "bob"]).reaches([bob, lia]))
        #expect(!FileLeave(any: false, to: ["lia", "bob"]).reaches([lia]))
        #expect(!FileLeave(any: false, to: ["lia"]).reaches([lia, bob]))
        #expect(!FileLeave(any: false, to: ["lia"]).reaches([bob]))
    }

    @Test("the server hears of a leave only when there is one")
    func params() {
        #expect(FileLeave?.none.params == [:])
        #expect(FileLeave?.some(FileLeave(any: false, to: ["lia"])).params == ["shareFiles": .bool(true)])
        #expect(FileLeave?.some(FileLeave(any: true, to: ["lia"])).params == ["shareFiles": .bool(true), "shareAnyFile": .bool(true)])
    }
}
