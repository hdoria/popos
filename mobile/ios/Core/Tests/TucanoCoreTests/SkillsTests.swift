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

    @Test("a deleted skill's screen leaves its own place, and not the one the person went to meanwhile")
    func closing() {
        let tabs: [[String]] = [["today"], ["skills", "skill", "memory"], ["skill"], []]
        let left: [[String]] = [["today"], ["skills", "memory"], [], []]
        #expect(tabs.closing("skill") == left)
        #expect(tabs.closing("other") == tabs)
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

    @Test("everyone reads the ones in use, and only that; an admin edits one only while it is in use")
    func library() throws {
        let all = try read([Skill].self, #"[{"id":"s","name":"core-tests"},{"id":"z","name":"a-first"},{"id":"old","name":"old","state":"archived"}]"#)
        let member = SkillLibrary(all, admin: false)
        #expect(member.active.map(\.id) == ["z", "s"])
        #expect(member.archived.isEmpty)
        #expect(member.find("s") != nil)
        #expect(member.find("old") == nil)
        #expect(all.allSatisfy { member.actions($0).isEmpty })
        let admin = SkillLibrary(all, admin: true)
        #expect(admin.archived.map(\.id) == ["old"])
        #expect(admin.find("old") != nil)
        #expect(admin.actions(all[0]) == [.edit, .archive, .remove])
        #expect(admin.actions(all[2]) == [.unarchive, .remove])
    }
}

/// A server that answers when the test says.
@MainActor private final class FakeServer {
    struct Asked { let method: String; let params: [String: JSON]; let answer: CheckedContinuation<JSON?, any Error> }
    struct No: Error {}
    private(set) var asked: [Asked] = []

    func request(_ method: String, _ params: [String: JSON]) async throws -> JSON? {
        try await withCheckedThrowingContinuation { asked.append(Asked(method: method, params: params, answer: $0)) }
    }
    /// The nth thing asked, once it was.
    func next(_ n: Int) async throws -> Asked {
        for _ in 0..<2000 where asked.count < n { await Task.yield() }
        try #require(asked.count == n)
        return asked[n - 1]
    }
    /// Time for whatever would still happen.
    func settle() async { for _ in 0..<200 { await Task.yield() } }
}

@MainActor @Suite("The skills, kept as the server has them", .timeLimit(.minutes(1)))
struct SkillBookTests {
    private let server = FakeServer()
    private let book: SkillBook

    init() throws {
        book = SkillBook(server.request)
        book.opened(try list(Self.two).decode([Skill].self))
    }

    private static let two = #"[{"id":"s","name":"core-tests","agents":["vera"],"updatedAt":10},{"id":"z","name":"other","updatedAt":20}]"#
    private func list(_ json: String) throws -> JSON { try JSONDecoder().decode(JSON.self, from: Data(json.utf8)) }
    private func agent(_ json: String) throws -> Agent { try list(json).decode(Agent.self) }
    private var names: [String] { book.skills.map(\.name) }
    /// This change isn't sent: an earlier one is still going.
    private func isBusy(_ change: @escaping @MainActor () async -> SkillChange) async throws -> Bool {
        let sent = server.asked.count
        let tap = Task { await change() }
        await server.settle()
        try #require(server.asked.count == sent)
        if case .busy = await tap.value { return true }
        return false
    }

    @Test("reads the list again when the server only says that it changed")
    func changed() async throws {
        book.heard(.skillsChanged)
        let read = try await server.next(1)
        #expect(read.method == "listSkills")
        #expect(read.params == [:])
        #expect(names == ["core-tests", "other"]) // no body is not an empty list
        read.answer.resume(returning: try list(#"[{"id":"s","name":"renamed"}]"#))
        await server.settle()
        #expect(names == ["renamed"])
    }

    @Test("takes the skills away at once when the people change, and keeps none if the read fails")
    func people() async throws {
        book.heard(.people([], former: []))
        #expect(names.isEmpty)
        try await server.next(1).answer.resume(throwing: FakeServer.No())
        await server.settle()
        #expect(names.isEmpty)
    }

    @Test("refuses the answer of a read asked for before the people changed")
    func before() async throws {
        book.heard(.skillsChanged)
        let early = try await server.next(1)
        book.heard(.people([], former: []))
        early.answer.resume(returning: try list(Self.two))
        let after = try await server.next(2)
        #expect(names.isEmpty)
        after.answer.resume(returning: try list(#"[{"id":"z","name":"other"}]"#))
        await server.settle()
        #expect(names == ["other"])
    }

    @Test("reads again when an agent is archived, brought back or deleted: nothing else says which skills went with it", arguments: [
        [#"{"id":"vera"}"#, #"{"id":"vera","archived":true}"#],
        [#"{"id":"vera","archived":true}"#, #"{"id":"vera"}"#],
        [#"{"id":"vera","archived":true}"#, #"{"id":"vera","archived":true,"deleted":true}"#],
    ])
    func agents(_ change: [String]) async throws {
        book.heard(.agent(try agent(change[1])), was: try agent(change[0]))
        #expect(names.isEmpty)
        try await server.next(1).answer.resume(returning: try list(#"[{"id":"z","name":"other"}]"#))
        await server.settle()
        #expect(names == ["other"])
    }

    @Test("reads again for an agent this person did not have, and not for one that only changed its name")
    func newAgent() async throws {
        book.heard(.agent(try agent(#"{"id":"vera","name":"Vera Lúcia"}"#)), was: try agent(#"{"id":"vera","name":"Vera"}"#))
        await server.settle()
        #expect(server.asked.isEmpty)
        book.heard(.agent(try agent(#"{"id":"nico"}"#)))
        let read = try await server.next(1)
        #expect(names == ["core-tests", "other"])
        read.answer.resume(returning: try list(Self.two))
    }

    @Test("reads once more for news that came during a read, and the last answer stands")
    func overlap() async throws {
        book.heard(.skillsChanged)
        let first = try await server.next(1)
        book.heard(.skillsChanged)
        book.heard(.skillsChanged)
        first.answer.resume(returning: try list(#"[{"id":"s","name":"older"}]"#))
        try await server.next(2).answer.resume(returning: try list(#"[{"id":"s","name":"newer"}]"#))
        await server.settle()
        #expect(names == ["newer"])
        #expect(server.asked.count == 2)
    }

    @Test("a read from before a snapshot does not replace what the snapshot brought")
    func snapshot() async throws {
        book.heard(.skillsChanged)
        let older = try await server.next(1)
        book.opened(try list(#"[{"id":"s","name":"opening"}]"#).decode([Skill].self))
        older.answer.resume(returning: try list(#"[{"id":"s","name":"older"}]"#))
        let again = try await server.next(2)
        #expect(names == ["opening"])
        again.answer.resume(throwing: FakeServer.No())
        await server.settle()
        #expect(names == ["opening"]) // nothing was taken away: what is here stays
    }

    @Test("takes no answer after signing out, and asks nothing")
    func signedOut() async throws {
        book.heard(.skillsChanged)
        let read = try await server.next(1)
        book.left()
        read.answer.resume(returning: try list(Self.two))
        await server.settle()
        await book.read()
        #expect(names.isEmpty)
        #expect(server.asked.count == 1)
    }

    @Test("asks the history only for an admin, the latest first")
    func history() async throws {
        let member = Task { [book] in try await book.versions("s", admin: false) }
        await server.settle()
        try #require(server.asked.isEmpty)
        #expect(try await member.value.isEmpty)
        async let versions = book.versions("s", admin: true)
        let sent = try await server.next(1)
        #expect(sent.method == "skillVersions")
        #expect(sent.params == ["skillId": .string("s")])
        sent.answer.resume(returning: try list(#"[{"id":1,"at":5},{"id":2,"at":9}]"#))
        #expect(try await versions.map(\.id) == [2, 1])
    }

    @Test("a save goes over the revision the form opened, and ends once the list has the new one")
    func save() async throws {
        var form = SkillForm(book.skills[0])
        form.name = "renamed"
        let params = form.params
        let done = Task { [book, form] in try await book.save(form); return book.skills.map(\.updatedAt) }
        let sent = try await server.next(1)
        #expect(sent.method == "saveSkill")
        #expect(sent.params == params)
        #expect(sent.params["expectedAt"] == .number(10))
        sent.answer.resume(returning: .null)
        try await server.next(2).answer.resume(returning: try list(#"[{"id":"s","name":"renamed","updatedAt":12}]"#))
        #expect(try await done.value == [12])
    }

    @Test("a refused save says so at once, and the list is read again")
    func refusedSave() async throws {
        let done = Task { [book] in try await book.save(SkillForm(book.skills[0])) }
        try await server.next(1).answer.resume(throwing: FakeServer.No())
        await #expect(throws: FakeServer.No.self) { try await done.value }
        try await server.next(2).answer.resume(returning: try list(#"[{"id":"s","name":"core-tests","updatedAt":11}]"#))
        await server.settle()
        #expect(book.skills.map(\.updatedAt) == [11])
    }

    @Test("one change at a time to each skill, until the list says how it ended")
    func lock() async throws {
        let (s, z) = (book.skills[0], book.skills[1])
        let first = Task { [book] in await book.archive(s, true) }
        let sent = try await server.next(1)
        #expect(sent.method == "archiveSkill")
        #expect(sent.params == s.archiving(true))
        let secondTap = try await isBusy { [book] in await book.remove(s) }
        #expect(secondTap)

        // Another skill goes its own way, and its failure doesn't let this one go.
        let other = Task { [book] in await book.remove(z) }
        let second = try await server.next(2)
        #expect(second.method == "removeSkill")
        #expect(second.params == z.removing)
        second.answer.resume(throwing: FakeServer.No())
        try await server.next(3).answer.resume(returning: try list(Self.two))
        guard case .failed = await other.value else { Issue.record("the refusal was lost"); return }
        let whileOtherTap = try await isBusy { [book] in await book.archive(s, true) }
        #expect(whileOtherTap)

        // Changed, and the list is still to come: the one here is from before.
        sent.answer.resume(returning: .null)
        let read = try await server.next(4)
        let untilReadTap = try await isBusy { [book] in await book.archive(s, false) }
        #expect(untilReadTap)
        read.answer.resume(returning: try list(#"[{"id":"s","name":"core-tests","state":"archived","updatedAt":11}]"#))
        guard case .done = await first.value else { Issue.record("the change was lost"); return }

        let back = Task { [book] in await book.restore(book.skills[0], try! JSON.object(["id": .number(7)]).decode(SkillVersion.self)) }
        let restore = try await server.next(5)
        #expect(restore.method == "restoreSkill")
        #expect(restore.params == ["skillId": .string("s"), "versionId": .number(7), "expectedAt": .number(11)])
        restore.answer.resume(returning: .null)
        try await server.next(6).answer.resume(returning: try list("[]"))
        _ = await back.value
        #expect(names.isEmpty)
    }

    @Test("a change ends with a list asked for after it, not with one already on its way")
    func late() async throws {
        let s = book.skills[0]
        book.heard(.skillsChanged)
        let early = try await server.next(1)
        let done = Task { [book] in _ = await book.archive(s, true); return book.skills.map(\.updatedAt) }
        try await server.next(2).answer.resume(returning: .null)
        await server.settle()
        early.answer.resume(returning: try list(Self.two))
        try await server.next(3).answer.resume(returning: try list(#"[{"id":"s","state":"archived","updatedAt":11}]"#))
        #expect(await done.value == [11])
    }
}
