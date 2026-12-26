import Foundation
import Testing
@testable import TucanoCore

@Suite("The preferences")
struct PreferencesTests {
    @Test("picked here show at once, and give way to the server's when refused")
    func refused() {
        var picks = Picks()
        let now = picks.pick("theme", .string("dark"))
        #expect(now && picks.shown("theme", .string("light")) == .string("dark"))
        let end = picks.ended("theme", accepted: false)
        #expect(end == .init(failed: true) && picks.shown("theme", .string("light")) == .string("light"))
    }

    @Test("go one at a time, and the last one stays")
    func last() {
        var picks = Picks()
        _ = picks.pick("theme", .string("dark"))
        let second = picks.pick("theme", .string("light")), third = picks.pick("theme", .string("system"))
        #expect(!second && !third && picks.shown("theme", nil) == .string("system"))
        let first = picks.ended("theme", accepted: false)
        #expect(first == .init(next: .string("system")))
        picks.heard("theme", .string("system"))
        let end = picks.ended("theme", accepted: true)
        #expect(end == .init())
    }

    @Test("aren't sent twice, and don't touch one another")
    func apart() {
        var picks = Picks()
        _ = picks.pick("theme", .string("dark"))
        _ = picks.pick("theme", .string("light"))
        _ = picks.pick("theme", .string("dark"))
        let other = picks.pick("language", .string("en"))
        let language = picks.ended("language", accepted: false)
        #expect(other && language.failed && picks.shown("theme", nil) == .string("dark"))
        let theme = picks.ended("theme", accepted: false)
        #expect(theme == .init(failed: true))
    }

    @Test("accepted before the server's word, or after a state from before, are taken as said")
    func kept() {
        var picks = Picks()
        _ = picks.pick("theme", .string("dark"))
        let early = picks.ended("theme", accepted: true)
        _ = picks.pick("theme", .string("light"))
        picks.heard("theme", .string("light"))
        picks.reread("theme", .string("dark"))
        let older = picks.ended("theme", accepted: true)
        _ = picks.pick("theme", .string("dark"))
        picks.heard("theme", .string("dark"))
        picks.heard("theme", .string("light")) // another device, after it
        let elsewhere = picks.ended("theme", accepted: true)
        #expect(early.keep == .string("dark") && older.keep == .string("light") && elsewhere.keep == nil)
    }

    @Test("black is dark only on this phone, and a language without words is the phone's")
    func drawn() {
        #expect(["system", "light", "dark", "?"].map { Look(theme: $0, black: true) } == [.system, .light, .oled, .system])
        #expect(Look(theme: "dark", black: false) == .dark)
        #expect(AppLanguage(rawValue: "pt") == .pt && AppLanguage(rawValue: "tr") == nil)
    }

    private func settings(_ json: String) throws -> Settings { try JSONDecoder().decode(Settings.self, from: Data(json.utf8)) }

    @Test("a person's settings keep what they come without")
    func settings() throws {
        let was = try settings(#"{"language":"pt","paused":true,"workspacePicture":"data:x"}"#)
        let now = try settings(#"{"language":"en","theme":"dark"}"#).after(was)
        #expect(now.raw == ["language": .string("en"), "theme": .string("dark"), "paused": .bool(true), "workspacePicture": .string("data:x")])
        #expect(now.theme == "dark" && now.language == "en")
        #expect(try settings(#"{"paused":false}"#).after(was).raw["paused"] == .bool(false))
        #expect(was.having("theme", .string("light")).theme == "light" && was.having("paused", .bool(false)).raw["paused"] == .bool(false))
    }

    @Test("a picture that came, and one that was taken off")
    func pictures() throws {
        func event(_ json: String) -> Event? { if case .event(let e)? = Incoming.parse(event: "message", data: #"{"event":\#(json)}"#) { e } else { nil } }
        if case .personPicture(let id, let picture)? = event(#"{"type":"person_picture","id":"p","picture":"data:x"}"#) { #expect(id == "p" && picture == "data:x") } else { Issue.record("person_picture") }
        if case .personPicture(_, let picture)? = event(#"{"type":"person_picture","id":"p","picture":null}"#) { #expect(picture == nil) } else { Issue.record("no person_picture") }
        #expect(try JSONDecoder().decode(Person.self, from: Data(#"{"id":"p","picture":"data:x"}"#.utf8)).picture == "data:x")
    }

    private func plan(_ postgres: String, joined: Bool = false, named: Bool = true) throws -> [OpeningStep] {
        let snap = try JSONDecoder().decode(Snapshot.self, from: Data(#"{"postgres":\#(postgres)}"#.utf8))
        return OpeningStep.plan(joined: joined, named: named, setup: snap.firstSetup, arrival: snap.arrival)
    }

    @Test("the first opening asks an owner for the first agent while the server says it is missing")
    func owner() throws {
        #expect(try plan(#"{"firstSetup":{"later":false}}"#) == [.found, .deal, .firstAgent])
        #expect(try plan(#"{"firstSetup":{"later":false}}"#, named: false) == [.found, .deal, .you, .firstAgent])
        for postgres in [#"{"firstSetup":{"later":true}}"#, #"{"firstSetup":{"agentId":"a","later":false}}"#, "{}"] {
            #expect(try plan(postgres) == [.found, .deal])
        }
    }

    @Test("the first opening shows who an invite brought the agents that answer them, or that none does")
    func invited() throws {
        #expect(try plan(#"{"arrival":{"agentIds":["b",1,"a"],"byId":"p"}}"#, joined: true) == [.deal, .team])
        #expect(try plan(#"{"arrival":{"agentIds":[]}}"#) == [.found, .deal, .team])
        #expect(try plan("{}", joined: true) == [.deal])
        let arrival = Arrival(.object(["arrival": .object(["agentIds": .array([.string("b"), .number(1), .string("a")]), "byId": .string("p")])]))
        #expect(arrival?.agentIds == ["b", "a"] && arrival?.byId == "p")
    }

    @Test("the arrival names for help who can do something about it, and nobody who left")
    func help() throws {
        let people = try JSONDecoder().decode([Person].self, from: Data(#"[{"id":"m","role":"member"},{"id":"a","role":"admin"},{"id":"o","role":"owner"}]"#.utf8))
        func ids(_ byId: String) throws -> [String?] {
            let arrival = try #require(Arrival(.object(["arrival": .object(["agentIds": .array([]), "byId": .string(byId)])])))
            return [arrival.by(in: people)?.id, arrival.helps(in: people)?.id]
        }
        #expect(try ids("a") == ["a", "a"])
        #expect(try ids("m") == ["m", "o"])
        #expect(try ids("gone") == [nil, "o"])
        #expect(try ids("") == [nil, "o"])
    }
}
