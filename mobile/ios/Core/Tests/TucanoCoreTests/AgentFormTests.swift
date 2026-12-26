import Foundation
import Testing
@testable import TucanoCore

struct AgentFormTests {
    private func read<T: Decodable>(_ json: String, _ type: T.Type = T.self) throws -> T { try JSONDecoder().decode(T.self, from: Data(json.utf8)) }

    private func lia() throws -> Agent {
        try read(#"""
        {"id": "a1", "name": "Lia", "handle": "lia", "role": "Pesquisa", "color": "teal", "customColor": "#112233",
         "avatar": {"id": "controller"}, "avatarFinish": "felt", "instructions": "Pesquise.", "effort": "medium", "web": true,
         "ai": {"provider": "openai", "model": "gpt-6-luna", "account": "c1"}, "modelId": "", "limit": 0, "grants": {}}
        """#)
    }
    private func channel(_ id: String, _ members: [String], _ more: String = "") throws -> Conversation {
        try read(#"{"id":"\#(id)","kind":"channel","name":"\#(id)","members":[\#(members.map { "\"\($0)\"" }.joined(separator: ","))]\#(more)}"#)
    }
    private func opened() throws -> AgentFields {
        AgentFields(try lia(), in: [try channel("geral", ["a1", "a2"]), try channel("vendas", ["a2"]), try read(#"{"id":"dm","kind":"dm","name":"a1","members":["a1"]}"#)])
    }
    private let controller = JSON.object(["id": .string("controller")])

    @Test func anAgentOpensAsItIs() throws {
        let f = try opened()
        #expect([f.name, f.handle, f.role, f.instructions, f.effort] == ["Lia", "lia", "Pesquisa", "Pesquise.", "medium"])
        #expect(f.web)
        #expect(f.look == AgentLook(color: "teal", customColor: "#112233", avatar: controller, avatarFinish: "felt"))
        #expect(f.ai == AiChoice(provider: "openai", model: "gpt-6-luna", account: "c1"))
        #expect(f.channels == ["geral"])
        #expect([f.wiki, "\(f.testing)"] == ["none", "false"])
        let trial = AgentFields(try read(#"{"id":"a","testing":true,"wiki":"read"}"#), in: [])
        #expect(trial.testing)
        #expect(trial.readsWiki)
    }

    @Test func aNewAgentStartsInTestAndEachChoiceIsSentOnlyWhenMade() throws {
        var f = AgentFields.firstAsked
        #expect(f.testing)
        #expect(!f.readsWiki)
        f.name = "Ana"; f.instructions = "Escreva."
        let plain: [String: JSON] = ["name": .string("Ana"), "look": .object(["color": .string("teal")]), "instructions": .string("Escreva.")]
        #expect(f.creation(handleTyped: false) == plain.merging(["testing": .bool(true)]) { $1 })
        f.testing = false
        #expect(f.creation(handleTyped: false) == plain)
        f.wiki = "read"
        #expect(f.creation(handleTyped: false) == plain.merging(["wiki": .string("read")]) { $1 })
        f = AgentFields()
        #expect(!f.testing)
    }

    @Test func whatAnAgentReadsOfTheWikiChangesOnlyWhenThePersonChangesIt() throws {
        func reading(_ wiki: String) throws -> AgentFields { AgentFields(try read(#"{"id":"a","wiki":"\#(wiki)"}"#), in: []) }
        let none = try reading("none"), reads = try reading("read"), newer = try reading("write")
        #expect([none, reads, newer].map(\.readsWiki) == [false, true, false])
        #expect([none, reads, newer].map(\.wikiKnown) == [true, true, false])
        var now = reads
        now.take(wiki: false)
        #expect(now.changes("a", since: reads) == ["id": .string("a"), "wiki": .string("none")])
        now = none
        now.take(wiki: true)
        #expect(now.changes("a", since: none) == ["id": .string("a"), "wiki": .string("read")])
        // One this app doesn't know goes with nothing else.
        now = newer
        now.role = "Outra"
        #expect(now.changes("a", since: newer) == ["id": .string("a"), "role": .string("Outra")])
    }

    @Test func fromAWikiChoiceTheAppDoesNotKnowNotReadingIsOneChoiceAwayAndSoIsLeavingIt() throws {
        func opened(_ wiki: String) throws -> AgentFields { AgentFields(try read(#"{"id":"a","wiki":"\#(wiki)"}"#), in: []) }
        let newer = try opened("write")
        #expect(newer.wikiChoices == ["write", "none", "read"])
        let sent = newer.wikiChoices.map { choice in var f = newer; f.wiki = choice; return f.changes("a", since: newer) }
        #expect(sent == [nil, ["id": .string("a"), "wiki": .string("none")], ["id": .string("a"), "wiki": .string("read")]])
        // Known, it is on or off.
        #expect(try ["none", "read"].map { try opened($0).wikiChoices } == [[], []])
    }

    @Test func whatAnAgentReadsOfTheWikiIsToldAndOneTheAppDoesNotKnowIsNotToldAsNothing() throws {
        let readings = try [#","wiki":"read""#, #","wiki":"none""#, "", #","wiki":"write""#].map { try read(#"{"id":"a"\#($0)}"#, Agent.self).wikiReading }
        #expect(readings == [.read, nil, nil, .unknown])
    }

    @Test func aChannelTakesWhoIsOnTheTeamButForThoseInTest() throws {
        let released = try ["", #","testing":true"#, #","archived":true"#, #","kind":"tuca""#].map { try read(#"{"id":"a"\#($0)}"#, Agent.self).isReleased }
        #expect(released == [true, false, false, false])
    }

    @Test func anAgentInTestIsShownSoWhileItIsOnTheTeamNotInTheArchive() throws {
        let shown = try ["\"testing\":true", "\"testing\":true,\"archived\":true", "\"archived\":false"].map { try read("{\"id\":\"a\",\($0)}", Agent.self).shownInTest }
        #expect(shown == [true, false, false])
    }

    @Test func nothingChangedNothingSent() throws {
        let was = try opened()
        #expect(was.changes("a1", since: was) == nil)
        var now = was
        now.name = " Lia "; now.handle = ""
        #expect(now.changes("a1", since: was) == nil)
    }

    @Test func sendsOnlyWhatChanged() throws {
        let was = try opened()
        func sent(_ change: (inout AgentFields) -> Void) -> [String: JSON]? {
            var now = was
            change(&now)
            return now.changes("a1", since: was)
        }
        #expect(sent { $0.name = "Ana " } == ["id": .string("a1"), "name": .string("Ana")])
        #expect(sent { $0.handle = "ana" } == ["id": .string("a1"), "handle": .string("ana")])
        #expect(sent { $0.role = "" } == ["id": .string("a1"), "role": .string("")])
        #expect(sent { $0.instructions = "Outra coisa." } == ["id": .string("a1"), "instructions": .string("Outra coisa.")])
        #expect(sent { $0.effort = "high" } == ["id": .string("a1"), "effort": .string("high")])
        #expect(sent { $0.web = false } == ["id": .string("a1"), "web": .bool(false)])
        #expect(sent { $0.wiki = "read" } == ["id": .string("a1"), "wiki": .string("read")])
        #expect(sent { $0.ai = nil } == ["id": .string("a1"), "ai": .null])
        #expect(sent { $0.ai = AiChoice(provider: "openai", model: "gpt-6-luna") } == ["id": .string("a1"), "ai": .object(["provider": .string("openai"), "model": .string("gpt-6-luna")])])
        #expect(sent { $0.look.take(color: "rose") } == ["id": .string("a1"), "look": .object(["color": .string("rose"), "avatar": controller, "avatarFinish": .string("felt")])])
        // The server refuses a finish with no character.
        #expect(sent { $0.look.take(avatar: nil) } == ["id": .string("a1"), "look": .object(["color": .string("teal"), "customColor": .string("#112233")])])
        let barbell = JSON.object(["id": .string("barbell")])
        #expect(sent { $0.look.take(avatar: barbell) } == ["id": .string("a1"), "look": .object(["color": .string("teal"), "customColor": .string("#112233"), "avatar": barbell, "avatarFinish": .string("felt")])])
    }

    @Test func aNewAgentSaysOnlyWhatThePersonChose() {
        var f = AgentFields()
        f.name = " Ana "; f.handle = "ana"; f.instructions = "Escreva."
        let look = JSON.object(["color": .string("teal")])
        #expect(f.creation(handleTyped: false) == ["name": .string("Ana"), "look": look, "instructions": .string("Escreva.")])
        f.role = "Redatora"; f.effort = "high"; f.ai = AiChoice(provider: "openai", model: "gpt-6-luna")
        #expect(f.creation(handleTyped: true) == [
            "name": .string("Ana"), "handle": .string("ana"), "look": look, "instructions": .string("Escreva."), "role": .string("Redatora"),
            "effort": .string("high"), "ai": .object(["provider": .string("openai"), "model": .string("gpt-6-luna")]),
        ])
    }

    @Test func aChannelKeepsItsOtherAgentsThoseThatCameInMeanwhileToo() throws {
        let was = try opened()
        var now = was
        now.channels = ["vendas"]
        #expect(now.channelChanges("a1", since: was, in: [try channel("geral", ["a1", "a2", "a3"]), try channel("vendas", ["a2", "a4"])])
            == [ChannelChange(id: "geral", agentIds: ["a2", "a3"]), ChannelChange(id: "vendas", agentIds: ["a2", "a4", "a1"])])
        // Asked again after half of it went through: only what is missing.
        #expect(now.channelChanges("a1", since: was, in: [try channel("geral", ["a2"]), try channel("vendas", ["a2"])]) == [ChannelChange(id: "vendas", agentIds: ["a2", "a1"])])
        // What the person didn't touch isn't theirs to put back.
        #expect(was.channelChanges("a1", since: was, in: [try channel("geral", ["a2"])]).isEmpty)
    }

    @Test func aChannelIsChangedByItsMakerAndByAnAdministratorWhenOpenToEveryone() throws {
        let people: [Person] = try read(#"[{"id":"o","role":"owner"},{"id":"adm","role":"admin"},{"id":"m","role":"member"}]"#)
        func may(_ you: String, _ more: String) throws -> Bool { try channel("x", [], more).edited(by: you, among: people) }
        #expect(try may("m", #","createdBy":"m""#))
        #expect(try !may("m", #","createdBy":"o""#))
        #expect(try may("adm", #","createdBy":"m""#))
        #expect(try may("o", ""))
        let closed = #","createdBy":"m","people":[{"id":"m","since":1}]"#
        #expect(try !may("adm", closed))
        #expect(try may("m", closed))
        #expect(try !may("m", #","createdBy":"m","pair":true"#))
    }

    @Test func handlesComeFromTheNameFreeAndAreRefusedBeforeTheServerDoes() throws {
        #expect(AgentHandle.from("Ana Lúcia (Vendas)") == "ana-lucia-vendas")
        #expect(AgentHandle.from("日本") == "")
        let team: [Agent] = [try lia(), try read(#"{"id":"a2","handle":"lia-2"}"#)]
        #expect(AgentHandle.free("Lia", among: team) == "lia-3")
        #expect(AgentHandle.free("Bia", among: team) == "bia")
        #expect(AgentHandle.problem("lia", of: "a1", among: team) == nil)
        #expect(AgentHandle.problem("lia", of: nil, among: team) == .taken)
        #expect(AgentHandle.problem("L", of: nil, among: team) == .invalid)
    }

    @Test func aDraftFillsTheFormAndWhatCannotBeReadIsLeftOut() throws {
        let draft: JobDraft = try read(#"{"role":"Pesquisa","instructions":"Pesquise.","access":[{"kind":"wiki","what":"preços"},{"kind":"wiki"},3]}"#)
        #expect(draft == JobDraft(role: "Pesquisa", instructions: "Pesquise.", access: [.init(kind: "wiki", what: "preços")]))
        #expect(try read("[]", JobDraft.self) == JobDraft())
        #expect(["  curto  ", "responder clientes", String(repeating: "x", count: 2001)].map(JobDraft.takes) == [false, true, false])
    }

    @Test func aFieldTakesAsMuchAsTheServerDoes() throws {
        // test/mobile-agent-limits.test.ts, at the root, holds the file to the server.
        let file = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../../../../test/fixtures/agent-limits.json").standardizedFileURL
        let limits = try JSONDecoder().decode([String: Int].self, from: Data(contentsOf: file))
        #expect(limits == [
            "name": AgentLimits.name, "role": AgentLimits.role, "handle": AgentLimits.handle, "instructions": AgentLimits.instructions,
            "jobMin": AgentLimits.job.lowerBound, "jobMax": AgentLimits.job.upperBound, "memory": AgentMemory.limit,
        ])
    }

    @Test func anAgentInTestSaysSo() throws {
        let agents: [Agent] = [try lia(), try read(#"{"id":"a","testing":true}"#), try read(#"{"id":"a","testing":"true"}"#)]
        #expect(agents.map(\.inTest) == [false, true, false])
    }

    @Test func textIsCutAsTheServerCountsItAndNeverThroughTheMiddleOfACharacter() {
        let x = { (n: Int) in String(repeating: "x", count: n) }
        #expect(x(41).clipped(to: 40).count == 40)
        #expect((x(39) + "😀").clipped(to: 40) == x(39))
        #expect(String(repeating: "😀", count: 21).clipped(to: 40) == String(repeating: "😀", count: 20))
        // One character to a person, eleven to the server.
        #expect((x(30) + "👨‍👩‍👧‍👦").clipped(to: 40) == x(30))
        #expect("Ana".clipped(to: 40) == "Ana")
    }

    @Test func whatKeepsTheFormFromBeingSavedIsTold() throws {
        let team: [Agent] = [try lia(), try read(#"{"id":"a2","name":"João  Paulo","handle":"jp","archived":true}"#)]
        let was = try opened()
        func of(_ id: String? = nil, from: AgentFields = AgentFields(), _ change: (inout AgentFields) -> Void) -> AgentFields.Problem? {
            var f = from
            change(&f)
            return f.problem(since: from, of: id, among: team)
        }
        #expect(of { _ in } == nil)
        // A name that gives no handle.
        #expect(of { $0.name = "日本" } == .handle(.invalid))
        #expect(of { $0.name = "Ana"; $0.handle = "a" } == .handle(.invalid))
        #expect(of { $0.name = "Ana"; $0.handle = "lia" } == .handle(.taken))
        #expect(of { $0.name = " joão paulo "; $0.handle = "joao" } == .nameTaken)
        // Without the accents and the capitals it is still that name.
        #expect(of { $0.name = "JOAO PAULO"; $0.handle = "joao" } == .nameTaken)
        #expect(of { $0.name = "Líá"; $0.handle = "outra" } == .nameTaken)
        #expect(of { $0.name = "Ana"; $0.handle = "ana" } == nil)
        // The agent's own name isn't taken, nor is one it already had.
        #expect(of("a1", from: was) { $0.role = "Outra" } == nil)
        #expect(of("a1", from: was) { $0.name = "LIA" } == nil)
        #expect(of("a1", from: was) { $0.name = "João Paulo" } == .nameTaken)
    }

    private let draft = JobDraft(role: "Pesquisa", instructions: "Pesquise.")
    private func form(_ change: (inout AgentFields) -> Void = { _ in }) -> AgentForm {
        var f = AgentFields()
        change(&f)
        return AgentForm(f)
    }

    @Test func nothingIsSavedWhileADraftIsBeingWrittenNorWithoutAName() throws {
        let team = [try lia()]
        func saves(_ f: AgentForm) -> Bool { f.saves(since: AgentFields(), of: nil, among: team) }
        var ana = form { $0.name = "Ana"; $0.handle = "ana" }
        #expect(saves(ana))
        let turn = ana.ask()
        #expect(!saves(ana))
        var taken = ana
        taken.take(draft, turn)
        #expect(saves(taken))
        ana.drop()
        #expect(saves(ana))
        #expect(!saves(form()))
        #expect(!saves(form { $0.name = "Lia"; $0.handle = "lia" }))
    }

    @Test func aDraftFillsWhatWasAsItWasWhenAskedForAndKeepsWhatWasTypedMeanwhile() {
        var filled = form { $0.name = "Ana"; $0.role = "Antigo" }
        let turn = filled.ask()
        var typed = filled, named = filled
        filled.take(draft, turn)
        #expect([filled.fields.name, filled.fields.role, filled.fields.instructions] == ["Ana", "Pesquisa", "Pesquise."])
        #expect(filled.draft == draft && !filled.kept && !filled.drafting)
        typed.fields.name = "Bia"; typed.fields.instructions = "O que eu escrevi."
        typed.take(draft, turn)
        #expect([typed.fields.name, typed.fields.role, typed.fields.instructions] == ["Bia", "Pesquisa", "O que eu escrevi."])
        #expect(typed.kept)
        named.fields.role = "Redatora"
        named.take(draft, turn)
        #expect([named.fields.role, named.fields.instructions] == ["Redatora", "Pesquise."])
        #expect(named.kept)
    }

    @Test func aDraftThatArrivesAfterItStoppedBeingWaitedForChangesNothingNotEvenOneAskedForSince() {
        var left = form()
        let first = left.ask()
        left.drop()
        left.take(draft, first)
        #expect(left.fields == AgentFields() && left.draft == nil && !left.drafting)
        let second = left.ask()
        left.take(draft, first)
        #expect(left.fields == AgentFields() && left.waits(for: second) && !left.waits(for: first))
        // Nor does the end of the one given up let the other go.
        left.drop(first)
        #expect(left.drafting)
        left.take(draft, second)
        #expect(left.fields.role == "Pesquisa" && !left.drafting)
    }

    /// Lia as someone else left her.
    private func theirs(_ more: [String: JSON]) throws -> Agent {
        try JSONDecoder().decode(Agent.self, from: JSONEncoder().encode(JSON.object(try lia().raw.merging(more) { $1 })))
    }
    private func now(_ change: (inout AgentFields) -> Void) throws -> AgentFields {
        var f = try opened()
        change(&f)
        return f
    }

    @Test(arguments: AgentFields.Sent.allCases) func savingOverWhatSomeoneElseDidMeanwhileIsTold(_ field: AgentFields.Sent) throws {
        let was = try opened()
        let (mine, other): (AgentFields, Agent) = switch field {
        case .name: (try now { $0.name = "Minha" }, try theirs(["name": .string("Dela")]))
        case .handle: (try now { $0.handle = "minha" }, try theirs(["handle": .string("dela")]))
        case .role: (try now { $0.role = "Meu" }, try theirs(["role": .string("Dela")]))
        case .instructions: (try now { $0.instructions = "As minhas." }, try theirs(["instructions": .string("As dela.")]))
        case .look: (try now { $0.look.take(color: "rose") }, try theirs(["customColor": .string("#445566")]))
        case .effort: (try now { $0.effort = "high" }, try theirs(["effort": .string("low")]))
        case .web: (try now { $0.web = false }, try theirs(["web": .bool(false)]))
        case .wiki: (try now { $0.wiki = "read" }, try theirs(["wiki": .string("write")]))
        case .ai: (try now { $0.ai = nil }, try theirs(["ai": .object(["provider": .string("openai"), "model": .string("outro")])]))
        }
        // Of on and off, whoever changed it did the same.
        #expect(mine.overwritten(other, since: was) == (field == .web ? [] : [field]))
        // Not when only one of the two changed it, nor when both did the same.
        #expect(mine.overwritten(try lia(), since: was) == [])
        #expect(was.overwritten(other, since: was) == [])
        #expect(AgentFields(other, in: []).overwritten(other, since: was) == [])
    }

    @Test func allThatWouldBeLostIsToldAtOnceAndWhatEachOneChangedApartIsNot() throws {
        let mine = try now { $0.name = "Minha"; $0.role = "Meu"; $0.instructions = "As minhas." }
        #expect(mine.overwritten(try theirs(["name": .string("Dela"), "role": .string("Dela"), "effort": .string("high")]), since: try opened()) == [.name, .role])
    }

    @Test func savedAlreadyAndAskedAgainBecauseAChannelDidNotTakeItThereIsNoOneElseToTellOf() throws {
        // The server keeps the texts trimmed, and the spaces of a name as one.
        let mine = try now { $0.name = " Ana  Lia "; $0.role = "Meu "; $0.instructions = "As minhas. " }
        let saved = try theirs(["name": .string("Ana Lia"), "role": .string("Meu"), "instructions": .string("As minhas.")])
        #expect(mine.overwritten(saved, since: try opened()) == [])
        // Nor when it changes once more after that.
        var again = mine
        again.role = "Outro"
        #expect(again.overwritten(saved, since: try opened(), known: [.init(mine)]) == [])
    }

    private struct NameCase: Decodable { let typed: String, kept: String }

    /// The same table runs on the Android app, and there on the server's own rule too (Preferences.test.ts).
    @Test func whatWasSavedIsNotSomeoneElsesThoughTheServerKeepsItWrittenAnotherWay() throws {
        let mobile = (0..<5).reduce(URL(filePath: #filePath)) { path, _ in path.deletingLastPathComponent() }
        let cases = try JSONDecoder().decode([NameCase].self, from: Data(contentsOf: mobile.appending(path: "name-cases.json")))
        #expect(!cases.isEmpty)
        let was = try opened()
        for name in cases {
            let shown = Comment(rawValue: "\(name.typed.unicodeScalars.map(\.value))")
            #expect(try now { $0.name = name.typed }.overwritten(try theirs(["name": .string(name.kept)]), since: was) == [], shown)
            // A tab parts two words of a role, and goes from a name.
            let role = name.typed.contains("\t") ? "Ana Prado" : name.kept
            #expect(try now { $0.role = name.typed }.overwritten(try theirs(["role": .string(role)]), since: was) == [], shown)
            var asked = AgentFields()
            asked.name = name.typed
            let made = try theirs(["name": .string(name.kept), "instructions": .string("")])
            #expect(LostCreation(asked: asked, before: []).made(named: name.typed, among: [made]) != nil, shown)
        }
        // One emoji is not another.
        let mine = try now { $0.name = "Ana 👩‍💻"; $0.role = "Dev 👩‍💻" }
        #expect(mine.overwritten(try theirs(["name": .string("Ana 👩‍🔬"), "role": .string("Dev 👩‍🔬")]), since: was) == [.name, .role])
    }

    @Test func whatThePersonChoseToReplaceIsAskedNoMoreAndWhatChangedAfterTheyChoseIs() throws {
        let was = try opened(), mine = try now { $0.role = "Meu"; $0.instructions = "As minhas." }
        let seen = try theirs(["role": .string("Dela")]), known = [AgentFields.Known(AgentFields(seen, in: []), only: [.role])]
        #expect(mine.overwritten(seen, since: was, known: known) == [])
        #expect(mine.overwritten(try theirs(["role": .string("Dela"), "instructions": .string("As dela.")]), since: was, known: known) == [.instructions])
        #expect(mine.overwritten(try theirs(["role": .string("Outra vez")]), since: was, known: known) == [.role])
    }

    @Test func whatTheQuestionDidNotNameIsStillAskedAboutWhenThePersonChangesItLater() throws {
        let was = try opened(), other = try theirs(["role": .string("Dela"), "instructions": .string("As dela.")])
        var mine = try now { $0.instructions = "As minhas." }
        let shown = mine.overwritten(other, since: was)
        #expect(shown == [.instructions])
        // Saving failed, and then the role is changed too.
        let known = [AgentFields.Known(AgentFields(other, in: []), only: shown), .init(mine)]
        mine.role = "Meu"
        #expect(mine.overwritten(other, since: was, known: known) == [.role])
    }

    @Test func aNameInUseMayBeOfTheAgentWhoseAnswerNeverCameOnlyWhileThisPersonCouldNotSeeIt() throws {
        var asked = AgentFields()
        asked.name = "Ana"
        let lost = LostCreation(asked: asked, before: [])
        let picked: Person = try read(#"{"id":"me","name":"Eu","role":"member","access":{"mode":"picked"}}"#), sees = Person(id: "me", name: "Eu")
        #expect(lost.mayBeMade(named: " ana", me: picked, read: true))
        // Whoever sees every agent, and just read them, would see it.
        #expect(!lost.mayBeMade(named: "Ana", me: sees, read: true))
        #expect(lost.mayBeMade(named: "Ana", me: sees, read: false))
        #expect(lost.mayBeMade(named: "Ana", me: nil, read: true))
        #expect(!lost.mayBeMade(named: "Bia", me: picked, read: true))
    }

    @Test func theRefusalOfANameIsKnownByTheWordsOfTheServerInEachOfItsLanguages() throws {
        // test/mobile-agent-name-taken.test.ts, at the root, holds the file to the server.
        let file = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../../../../test/fixtures/agent-name-taken.json").standardizedFileURL
        let said = try JSONDecoder().decode([String: String].self, from: Data(contentsOf: file))
        #expect(said.values.map(AgentFields.nameInUse) == [true, true])
        #expect(!AgentFields.nameInUse("Você não pode fazer isso."))
    }

    @Test func anAgentMadeAndNotShownIsAMatterOfAccessOnlyWhenTheAgentsWereReadAfterIt() {
        var f = AgentFields()
        #expect(f.unseen(read: true) == .noAccess)
        #expect(f.unseen(read: false) == .notRead)
        f.channels = ["c"]
        #expect(f.unseen(read: false) == .notReadNorPlaced)
        // In test, it would go into no channel.
        f.testing = true
        #expect(f.unseen(read: false) == .notRead)
    }

    @Test func anAgentMadeByACallWhoseAnswerNeverCameIsFoundAgain() throws {
        var asked = AgentFields()
        asked.name = "Ana "; asked.instructions = "Escreva. "
        let made: Agent = try read(#"{"id":"novo","name":"Ana","instructions":"Escreva."}"#)
        let lost = LostCreation(asked: asked, before: ["a1"])
        #expect(lost.made(named: "Ana", among: [try lia(), made]) == made)
        #expect(lost.made(named: "Bia", among: [try lia(), made]) == nil)
        #expect(lost.made(named: "Ana", among: [try lia()]) == nil)
        // One that was here before, or that someone else made with the same name, is another.
        #expect(LostCreation(asked: asked, before: ["novo"]).made(named: "Ana", among: [made]) == nil)
        #expect(lost.made(named: "Ana", among: [try read(#"{"id":"x","name":"Ana","instructions":"Outra coisa."}"#)]) == nil)
    }
}
