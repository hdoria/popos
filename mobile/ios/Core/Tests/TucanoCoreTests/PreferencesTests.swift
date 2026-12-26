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
        picks.heard("theme")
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
        picks.heard("theme")
        picks.reread("theme", .string("dark"))
        let older = picks.ended("theme", accepted: true)
        _ = picks.pick("theme", .string("dark"))
        picks.heard("theme")
        picks.heard("theme") // another device, after it
        let elsewhere = picks.ended("theme", accepted: true)
        #expect(early.keep == .string("dark") && older.keep == .string("light") && elsewhere.keep == nil)
    }

    @Test("give way to a later one the server says instead of them")
    func overtaken() {
        var picks = Picks()
        _ = picks.pick("theme", .string("dark"))
        picks.heard("theme") // changed again elsewhere before the word of this one went out
        let end = picks.ended("theme", accepted: true)
        #expect(end == .init() && picks.shown("theme", .string("light")) == .string("light"))
    }

    @Test("a saved text longer than the limit stays whole, and only what grows is cut")
    func limit() {
        let saved = String(repeating: "s", count: 320), shorter = String(saved.dropFirst())
        #expect(limited("", saved, max: 200, saved: saved) == saved)
        #expect(limited(saved, saved + "x", max: 200, saved: saved) == saved && limited(saved, "x" + saved, max: 200, saved: saved) == saved)
        #expect(limited(saved, shorter, max: 200, saved: saved) == shorter && limited(shorter, saved, max: 200, saved: saved) == saved)
        #expect(limited("abcd", "abcde", max: 5, saved: "") == "abcde" && limited("abcde", "abXcde", max: 5, saved: "") == "abcde")
        #expect(limited("ab", "abcdefgh", max: 5, saved: "") == "abcde" && limited("abcde", "abc", max: 5, saved: "") == "abc")
    }

    private func opened(_ json: String = #"{"theme":"light","language":"pt","paused":false}"#) throws -> Preferences {
        var preferences = Preferences()
        preferences.opened(try settings(json))
        return preferences
    }

    @Test("accepted before the server's word, are taken as said; refused, leave what was there")
    func written() throws {
        var preferences = try opened()
        let access = preferences.access
        _ = preferences.pick("theme", .string("dark"))
        #expect(preferences.theme == "dark" && preferences.settings.theme == "light")
        let kept = preferences.ended("theme", accepted: true, under: access)
        #expect(kept?.keep == .string("dark") && preferences.settings.theme == "dark")
        _ = preferences.pick("language", .string("en"))
        let refused = preferences.ended("language", accepted: false, under: access)
        #expect(refused?.failed == true && preferences.language == "pt")
    }

    @Test("are read again when a state read meanwhile had another value")
    func doubted() throws {
        var preferences = try opened()
        let access = preferences.access
        _ = preferences.pick("theme", .string("dark"))
        preferences.opened(try settings(#"{"theme":"system"}"#))
        let again = preferences.landed("theme", under: access)
        preferences.opened(try settings(#"{"theme":"system"}"#)) // read after the server took it: later
        let end = preferences.ended("theme", accepted: true, under: access)
        #expect(again && end == .init() && preferences.theme == "system")
        _ = preferences.pick("theme", .string("dark"))
        let plain = preferences.landed("theme", under: access)
        preferences.opened(try settings(#"{"theme":"light"}"#))
        preferences.heard(try settings(#"{"theme":"light"}"#))
        let told = preferences.landed("theme", under: access), other = preferences.landed("theme", under: access + 1)
        #expect(!plain && !told && !other)
    }

    @Test("leave the phone with the access, and an answer from before changes nothing")
    func signedOut() throws {
        var preferences = try opened()
        let before = preferences.access
        _ = preferences.pick("theme", .string("dark"))
        _ = preferences.pick("paused", .bool(true))
        preferences.left()
        #expect(preferences.theme == "system" && preferences.language == nil && !preferences.paused && preferences.settings.raw.isEmpty)
        // The next access picks the same one, and the answer of the first comes after it.
        _ = preferences.pick("theme", .string("light"))
        let late = preferences.ended("theme", accepted: true, under: before)
        #expect(late == nil && preferences.theme == "light" && preferences.settings.raw.isEmpty)
        let own = preferences.ended("theme", accepted: true, under: preferences.access)
        #expect(own?.keep == .string("light"))
    }

    @Test("stay in view when their answer is lost, until the server says")
    func lost() {
        var picks = Picks()
        _ = picks.pick("theme", .string("dark"), own: true)
        let end = picks.ended("theme", accepted: false, answered: false)
        #expect(end == .init(own: true, lost: true) && picks.shown("theme", .string("light")) == .string("dark") && picks.going("theme"))
        let unread = picks.unsure("theme", .string("light"))
        picks.opened(["theme": .string("light")])
        #expect(unread && picks.shown("theme", .string("light")) == .string("light") && !picks.going("theme"))
        let another = picks.unsure("theme", .string("light"))
        _ = picks.pick("theme", .string("dark"))
        _ = picks.ended("theme", accepted: false, answered: false)
        picks.heard("theme")
        let saved = picks.unsure("theme", .string("dark"))
        #expect(another && !saved)
    }

    @Test("whose answer is lost say nothing of one picked since")
    func lostThenPicked() {
        var picks = Picks()
        _ = picks.pick("theme", .string("dark"))
        _ = picks.ended("theme", accepted: false, answered: false)
        let now = picks.pick("theme", .string("system")), unsure = picks.unsure("theme", .string("light"))
        #expect(now && !unsure && picks.shown("theme", .string("light")) == .string("system"))
    }

    @Test("take what a whole state leaves out for off")
    func leftOut() {
        var picks = Picks()
        _ = picks.pick("paused", .bool(false))
        _ = picks.ended("paused", accepted: false, answered: false)
        picks.opened(["theme": .string("light")])
        let resumed = picks.unsure("paused", nil)
        _ = picks.pick("paused", .bool(true))
        _ = picks.ended("paused", accepted: false, answered: false)
        picks.opened([:])
        #expect(!resumed && picks.shown("paused", nil) == nil)
        let paused = picks.unsure("paused", nil)
        #expect(paused)
    }

    @Test("a profile was saved when all that was sent is what the server has")
    func profile() throws {
        let me = try JSONDecoder().decode(Person.self, from: Data(#"{"id":"p","name":"Ana","about":"Sales"}"#.utf8))
        #expect(ProfileChange(name: "Ana", about: "Sales").saved(in: me) && ProfileChange(name: "Ana").saved(in: me))
        #expect(!ProfileChange(name: "Ana", about: "Support").saved(in: me) && !ProfileChange(name: "Bia").saved(in: me))
        #expect(ProfileChange(picture: nil).saved(in: me) && !ProfileChange(picture: "data:x").saved(in: me))
        #expect(!ProfileChange(name: "Ana").saved(in: nil))
    }

    private struct NameCase: Decodable { let typed: String, kept: String }

    /// The same table runs on the Android app, and there on the server's rule too (Preferences.test.ts).
    @Test("a name was saved when the server has it as it keeps names")
    func names() throws {
        let mobile = (0..<5).reduce(URL(filePath: #filePath)) { path, _ in path.deletingLastPathComponent() }
        for name in try JSONDecoder().decode([NameCase].self, from: Data(contentsOf: mobile.appending(path: "name-cases.json"))) {
            var me = try JSONDecoder().decode(Person.self, from: Data(#"{"id":"p"}"#.utf8))
            me.name = name.kept
            #expect(ProfileChange(name: name.typed).saved(in: me), "\(name.typed.unicodeScalars.map(\.value))")
        }
    }

    @Test("follow the pause of the installation, and keep it when a person's own settings come")
    func pause() throws {
        guard case .event(.agentsPaused(let paused))? = Incoming.parse(event: "message", data: #"{"event":{"type":"agents_paused","paused":true}}"#) else { Issue.record("agents_paused"); return }
        var preferences = try opened()
        preferences.heard(paused: paused)
        #expect(preferences.paused && preferences.settings.raw["paused"] == .bool(true))
        preferences.heard(try settings(#"{"theme":"dark","language":"en"}"#))
        #expect(preferences.paused && preferences.theme == "dark" && preferences.language == "en")
        // Paused elsewhere while it was being resumed here: the server's last word stays.
        _ = preferences.pick("paused", .bool(false))
        preferences.heard(paused: true)
        _ = preferences.ended("paused", accepted: true, under: preferences.access)
        #expect(preferences.paused)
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

    private func plan(_ postgres: String, joined: Bool = false, named: Bool = true, agents: Bool = false) throws -> [OpeningStep] {
        let snap = try JSONDecoder().decode(Snapshot.self, from: Data(#"{"postgres":\#(postgres)}"#.utf8))
        return OpeningStep.plan(joined: joined, named: named, setup: snap.firstSetup, agents: agents, arrival: snap.arrival)
    }

    @Test("the first opening asks an owner for the first agent while the server says it is missing")
    func owner() throws {
        #expect(try plan(#"{"firstSetup":{"later":false}}"#) == [.found, .deal, .firstAgent])
        #expect(try plan(#"{"firstSetup":{"later":false}}"#, named: false) == [.found, .deal, .you, .firstAgent])
        for postgres in [#"{"firstSetup":{"later":true}}"#, #"{"firstSetup":{"agentId":"a","later":false}}"#, "{}"] {
            #expect(try plan(postgres) == [.found, .deal])
        }
    }

    @Test("the first opening doesn't ask for an agent someone already made, and goes past it both ways")
    func made() throws {
        #expect(try plan(#"{"firstSetup":{"later":false}}"#, agents: true) == [.found, .deal])
        let steps: [OpeningStep] = [.found, .deal, .firstAgent, .team]
        #expect(OpeningStep.goes(steps, from: 1, by: 1, lacksAgent: true) == 2 && OpeningStep.goes(steps, from: 1, by: 1, lacksAgent: false) == 3)
        #expect(OpeningStep.goes(steps, from: 3, by: -1, lacksAgent: true) == 2 && OpeningStep.goes(steps, from: 3, by: -1, lacksAgent: false) == 1)
        #expect(OpeningStep.goes(steps, from: 0, by: -1, lacksAgent: true) == nil && OpeningStep.goes(steps, from: 3, by: 1, lacksAgent: true) == nil)
        #expect(OpeningStep.goes([.found, .deal, .firstAgent], from: 1, by: 1, lacksAgent: false) == nil)
    }

    @Test("the first opening tells the server only of a team met and of an agent left for later")
    func left() {
        #expect(OpeningStep.team.leaves(later: false, lacksAgent: false) == .endArrival)
        #expect(OpeningStep.firstAgent.leaves(later: true, lacksAgent: true) == .putOffFirstSetup)
        #expect(OpeningStep.firstAgent.leaves(later: true, lacksAgent: false) == nil)
        #expect(OpeningStep.firstAgent.leaves(later: false, lacksAgent: true) == nil && OpeningStep.deal.leaves(later: false, lacksAgent: true) == nil)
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

/// The Store's part in a preference, with a server that answers when the test says.
@MainActor private final class Phone: PreferenceKeeper {
    var preferences = Preferences()
    var black: Bool
    var refused = false
    private var theme: String // what the server has
    private(set) var sent: [String] = []
    private var answer: CheckedContinuation<Void, any Error>?
    private var held = false, bringing: CheckedContinuation<Void, Never>?
    private var reading: Task<Bool, Never>?
    private var signedOut = false, down = false
    private(set) var unsure = false

    init(theme: String, black: Bool) {
        self.theme = theme
        self.black = black
        preferences.opened(state)
    }

    private var state: Settings { Settings().having("theme", .string(theme)) }

    func reread() async { _ = await reading?.value }
    @discardableResult func reload() async -> Bool {
        await reread()
        let state = state, held = held, down = down
        self.held = false
        let task = Task {
            if held { await withCheckedContinuation { bringing = $0 } }
            let came = !signedOut && !down
            if came { preferences.opened(state) }
            reading = nil
            return came
        }
        reading = task
        return await task.value
    }

    private func pick(_ look: Look) {
        Task {
            await choose(look, keepBlack: { self.black = $0 }, write: { value in
                if case .string(let theme) = value { self.sent.append(theme) }
                try await withCheckedThrowingContinuation { self.answer = $0 }
            }, ended: { end, _ in
                if end.failed { self.refused = true }
                if end.unsure { self.unsure = true }
            })
        }
    }

    func step(_ step: String) async throws {
        let words = step.split(separator: " ").map(String.init), what = words.last ?? ""
        switch words.first {
        case "pick": pick(try #require(Look(rawValue: what)))
        case "take": theme = try #require(sent.last)
        case "answer": answer?.resume(); answer = nil
        case "accept": try await self.step("take"); try await self.step("answer")
        case "refuse": answer?.resume(throwing: Link.Failure.refused("no")); answer = nil
        case "lose": answer?.resume(throwing: URLError(.networkConnectionLost)); answer = nil
        case "elsewhere": theme = what
        case "told": preferences.heard(state)
        case "reload": await reload()
        case "ask": held = true; Task { await reload() }
        case "bring": bringing?.resume(); bringing = nil
        case "down": down = true
        case "up": down = false; await reload()
        case "shows": #expect(preferences.look(black: black).rawValue == what)
        case "leave": preferences.left(); signedOut = true
        default: Issue.record("a step nobody knows: \(step)")
        }
        for _ in 0..<30 { await Task.yield() }
    }
}

private struct LookCase: Decodable, CustomTestStringConvertible {
    let name: String, theme: String, black: Bool, steps: [String], look: String, blackAfter: Bool, sent: [String], refused: Bool, unsure: Bool?
    var testDescription: String { name }

    /// The same table runs on the Android Store (Store.test.ts).
    static var all: [LookCase] {
        get throws {
            let mobile = (0..<5).reduce(URL(filePath: #filePath)) { path, _ in path.deletingLastPathComponent() }
            return try JSONDecoder().decode([LookCase].self, from: Data(contentsOf: mobile.appending(path: "look-cases.json")))
        }
    }
}

@Suite("A step left of the first opening")
struct OpeningKeptTests {
    @Test("was kept when the server says so next, or when nothing is left to tell")
    func kept() {
        func putOff(_ setup: FirstSetup?) -> Bool { OpeningStep.Tells.putOffFirstSetup.kept(setup: setup, arrival: nil) }
        #expect(putOff(FirstSetup(agentId: nil, later: true)))
        #expect(!putOff(FirstSetup(agentId: nil, later: false)))
        // Made on another device meanwhile, or nothing is missing any more.
        #expect(putOff(FirstSetup(agentId: "a", later: false)) && putOff(nil))
        let arrival = Arrival(.object(["arrival": .object(["agentIds": .array([])])]))
        #expect(arrival != nil && !OpeningStep.Tells.endArrival.kept(setup: nil, arrival: arrival))
        #expect(OpeningStep.Tells.endArrival.kept(setup: FirstSetup(agentId: nil, later: false), arrival: nil))
    }
}

@Suite("The look, picked while something else happens")
@MainActor struct LookTests {
    @Test("ends where the server and this phone say", arguments: try LookCase.all)
    fileprivate func ends(_ look: LookCase) async throws {
        let phone = Phone(theme: look.theme, black: look.black)
        for step in look.steps {
            try await phone.step(step)
            if step.hasPrefix("pick ") { #expect("pick " + phone.preferences.look(black: phone.black).rawValue == step) }
        }
        #expect(phone.preferences.look(black: phone.black).rawValue == look.look)
        #expect(phone.black == look.blackAfter && phone.sent == look.sent && phone.refused == look.refused && phone.unsure == (look.unsure ?? false))
        // Nothing is left on its way: what the server says next is what shows.
        try await phone.step("elsewhere light")
        try await phone.step("told")
        #expect(phone.preferences.look(black: phone.black) == .light)
    }
}

/// The Store's part in a change of the profile, with a server that takes it or not, and a line that may be gone.
@MainActor private final class Profile: PreferenceKeeper {
    var preferences = Preferences()
    var reads = true, saved = "", leaves = false
    func reread() async {}
    func reload() async -> Bool { reads }

    func change(to name: String, taken: Bool, _ error: (any Error)?) async -> ProfileWrite {
        await change({
            if taken { self.saved = name }
            if self.leaves { self.preferences.left() }
            if let error { throw error }
        }, has: { self.saved == name })
    }
}

@Suite("A change of the profile")
@MainActor struct ProfileTests {
    private let gone = URLError(.networkConnectionLost)

    @Test("whose answer never came is saved when the server has it, and else nobody knows")
    func lost() async {
        let profile = Profile()
        let had = await profile.change(to: "Ana", taken: true, gone), not = await profile.change(to: "Bia", taken: false, gone)
        // The same as it was before, with no state read since: it proves nothing.
        profile.reads = false
        let unread = await profile.change(to: "Ana", taken: false, gone)
        #expect(had == .saved && not == .unsure && unread == .unsure)
    }

    @Test("answered is what the answer says, and one from an access that ended says nothing")
    func answered() async {
        let profile = Profile()
        let yes = await profile.change(to: "Ana", taken: true, nil), no = await profile.change(to: "Bia", taken: false, Link.Failure.refused("no"))
        profile.leaves = true
        let left = await profile.change(to: "Ana", taken: true, gone), late = await profile.change(to: "Bia", taken: false, Link.Failure.refused("no"))
        #expect(yes == .saved && no == .refused("no") && left == .left && late == .left)
    }
}

@Suite("What the arrival says of the team")
struct TeamSaysTests {
    @Test("meets it, unless it is paused or there is no one to meet")
    func says() {
        #expect(Arrival.Team(agents: 2, paused: false) == .meet)
        #expect(Arrival.Team(agents: 2, paused: true) == .paused)
        #expect(Arrival.Team(agents: 0, paused: true) == .nobody)
        #expect(Arrival.Team(agents: 0, paused: false) == .nobody)
    }
}
