import Foundation
import Testing
@testable import TucanoCore

@Suite("Skills: what a change sends, and who may follow one")
struct SkillsTests {
    private func read<T: Decodable>(_ type: T.Type, _ json: String) throws -> T { try JSONDecoder().decode(T.self, from: Data(json.utf8)) }

    private func skill(_ agents: String = #"["vera"]"#) throws -> Skill {
        try read(Skill.self, ##"{"id":"s","name":"core-tests","description":"When running the tests","body":"# Steps","agents":\##(agents),"state":"active","updatedAt":10}"##)
    }

    private func agents() throws -> [Agent] {
        try read([Agent].self, #"[{"id":"vera","name":"Vera"},{"id":"nico","name":"Nico"},{"id":"away","name":"Bia","archived":true},{"id":"new","name":"Teo","testing":true}]"#)
    }

    @Test("a new skill has no revision to check")
    func new() {
        var form = SkillForm()
        #expect(!form.dirty)
        #expect(!form.ready)
        form.name = " core-tests "
        form.description = "When running the tests"
        form.body = "# Steps"
        #expect(form.ready)
        #expect(form.dirty)
        #expect(form.params == ["skill": .object(["name": .string("core-tests"), "description": .string("When running the tests"), "body": .string("# Steps"), "agents": .array([])])])
    }

    @Test("an edit sends only what the server keeps, over the revision it opened")
    func edit() throws {
        var form = SkillForm(try skill())
        #expect(!form.dirty)
        form.body = "# Other steps"
        #expect(form.dirty)
        #expect(form.params == [
            "skill": .object(["id": .string("s"), "name": .string("core-tests"), "description": .string("When running the tests"), "body": .string("# Other steps"), "agents": .array([.string("vera")])]),
            "expectedAt": .number(10),
        ])
        form.description = " \n"
        #expect(!form.ready)
    }

    @Test("every other change says the revision it was made over")
    func revisions() throws {
        let s = try skill()
        #expect(s.archiving(true) == ["id": .string("s"), "archived": .bool(true), "expectedAt": .number(10)])
        #expect(s.removing == ["id": .string("s"), "expectedAt": .number(10)])
        #expect(s.restoring(try read(SkillVersion.self, #"{"id":7}"#)) == ["skillId": .string("s"), "versionId": .number(7), "expectedAt": .number(10)])
    }

    @Test("who can be picked: the team, and an archived agent that already follows it")
    func pickable() throws {
        #expect(SkillForm(try skill()).pickable(try agents()).map(\.id) == ["vera", "nico", "new"])
        #expect(SkillForm(try skill(#"["away"]"#)).pickable(try agents()).map(\.id) == ["vera", "nico", "away", "new"])
    }

    @Test("from everyone to some: whoever used it, not an agent still in test")
    func everyone() throws {
        var form = SkillForm(try skill("[]"))
        #expect(form.everyone)
        form.forEveryone(false, [])
        #expect(form.everyone)
        form.forEveryone(false, try agents())
        #expect(form.agents == ["vera", "nico"])
        form.forEveryone(true, try agents())
        #expect(form.agents == [])
        form.forEveryone(false, [try agents()[3]])
        #expect(form.agents == ["new"])
    }

    @Test("the list is never emptied by hand, which would mean everyone")
    func last() throws {
        let all = try agents()
        var form = SkillForm(try skill())
        #expect(form.isLast("vera", all))
        form.flip("vera", all)
        #expect(form.agents == ["vera"])
        form.flip("nico", all)
        #expect(!form.isLast("vera", all))
        form.flip("vera", all)
        #expect(form.agents == ["nico"])
    }

    @Test("an agent this phone doesn't know stays, and doesn't count as the last")
    func unknown() throws {
        let all = try agents()
        var form = SkillForm(try skill(#"["unknown","vera"]"#))
        #expect(form.isLast("vera", all))
        form.flip("vera", all)
        #expect(form.agents == ["unknown", "vera"])
        form.flip("nico", all)
        #expect(form.agents == ["unknown", "vera", "nico"])
        form.flip("nico", all)
        #expect(!form.dirty)
    }

    @Test("a version is told apart by its name and its description too")
    func version() throws {
        let v = try read(SkillVersion.self, ##"{"id":1,"name":"old-name","description":"When running the tests","body":"# Steps"}"##)
        #expect(v.text == "old-name\nWhen running the tests\n\n# Steps")
        #expect(v.text != (try skill()).text)
    }

    @Test("the server says only that the library changed")
    func changed() throws {
        guard case .skillsChanged? = Event.decode(.object(["type": .string("skills_changed")])) else {
            Issue.record("not read as a change")
            return
        }
    }

    @Test("of two reads that overlap, the one asked for last stands")
    func reads() {
        var reads = Reads()
        let first = reads.ask()
        let second = reads.ask()
        let late = [reads.keeps(second), reads.keeps(first)]
        #expect(late == [true, false])
        // A last one that failed doesn't throw away what an earlier one brought.
        let third = reads.ask()
        _ = reads.ask()
        let kept = reads.keeps(third)
        #expect(kept)
    }

    @Test("one change at a time to each thing, and the end of one leaves the others")
    func inFlight() {
        var going = InFlight()
        let taps = [going.begin("a"), going.begin("a"), going.begin("b")]
        #expect(taps == [true, false, true])
        going.end("b")
        let still = going.begin("a")
        #expect(!still)
        going.end("a")
        let again = going.begin("a")
        #expect(again)
    }
}
