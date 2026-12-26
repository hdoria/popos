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

    @Test("a long recipe is noted past what the page recommends, as the page counts it")
    func long() throws {
        var form = SkillForm(try skill())
        form.body = String(repeating: "a", count: 10_000)
        #expect(form.excess == 0)
        form.body = String(repeating: "a", count: 9_999) + "🪶"
        #expect(form.length == 10_001)
        #expect(form.excess == 1)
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
    /// The server's no, in its words.
    struct Refused: InviteFailure { var why = "It changed."; let offline = false }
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
        book.heard(.skillsChanged, before: [])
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
        book.heard(.people([], former: []), before: [])
        #expect(names.isEmpty)
        try await server.next(1).answer.resume(throwing: FakeServer.No())
        await server.settle()
        #expect(names.isEmpty)
    }

    @Test("refuses the answer of a read asked for before the people changed")
    func before() async throws {
        book.heard(.skillsChanged, before: [])
        let early = try await server.next(1)
        book.heard(.people([], former: []), before: [])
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
        // Among others, and as they were before the news.
        book.heard(.agent(try agent(change[1])), before: [try agent(#"{"id":"nico","archived":true}"#), try agent(change[0])])
        #expect(names.isEmpty)
        try await server.next(1).answer.resume(returning: try list(#"[{"id":"z","name":"other"}]"#))
        await server.settle()
        #expect(names == ["other"])
    }

    @Test("reads again for an agent this person did not have, and not for one that only changed its name")
    func newAgent() async throws {
        let vera = try agent(#"{"id":"vera","name":"Vera"}"#)
        book.heard(.agent(try agent(#"{"id":"vera","name":"Vera Lúcia"}"#)), before: [vera])
        await server.settle()
        #expect(server.asked.isEmpty)
        book.heard(.agent(try agent(#"{"id":"nico"}"#)), before: [vera])
        let read = try await server.next(1)
        #expect(names == ["core-tests", "other"])
        read.answer.resume(returning: try list(Self.two))
    }

    @Test("reads once more for news that came during a read, and the last answer stands")
    func overlap() async throws {
        book.heard(.skillsChanged, before: [])
        let first = try await server.next(1)
        book.heard(.skillsChanged, before: [])
        book.heard(.skillsChanged, before: [])
        first.answer.resume(returning: try list(#"[{"id":"s","name":"older"}]"#))
        try await server.next(2).answer.resume(returning: try list(#"[{"id":"s","name":"newer"}]"#))
        await server.settle()
        #expect(names == ["newer"])
        #expect(server.asked.count == 2)
    }

    @Test("a read from before a snapshot does not replace what the snapshot brought")
    func snapshot() async throws {
        book.heard(.skillsChanged, before: [])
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
        book.heard(.skillsChanged, before: [])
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

    @Test("a list that did not come is not an empty one, until it comes")
    func standing() async throws {
        #expect(book.standing == .here)
        book.heard(.people([], former: []), before: [])
        #expect(names.isEmpty && book.standing == .reading)
        try await server.next(1).answer.resume(throwing: FakeServer.No())
        await server.settle()
        #expect(book.standing == .failed)
        let again = Task { [book] in await book.read() }
        let read = try await server.next(2)
        #expect(book.standing == .reading)
        read.answer.resume(returning: try list("[]"))
        #expect(await again.value)
        #expect(names.isEmpty && book.standing == .here)
        // Nor does one session's failure say anything of the next.
        book.heard(.skillsChanged, before: [])
        try await server.next(3).answer.resume(throwing: FakeServer.No())
        await server.settle()
        #expect(book.standing == .failed)
        book.left()
        book.opened([])
        #expect(book.standing == .here)
    }

    @Test("looks at the server before saying a change failed, when the answer was lost", arguments: [
        ("archiveSkill", #"[{"id":"s","name":"core-tests","state":"archived","updatedAt":11}]"#),
        ("removeSkill", "[]"),
        ("restoreSkill", ##"[{"id":"s","name":"core-tests","description":"Old","body":"# Old","updatedAt":11}]"##),
    ])
    func lostChange(_ method: String, _ now: String) async throws {
        let s = book.skills[0]
        let old = try list(##"{"id":7,"name":"taken","description":"Old","body":"# Old"}"##).decode(SkillVersion.self)
        for (n, there) in [(1, Self.two), (3, now)] {
            let done = Task { [book] in
                switch method {
                case "archiveSkill": await book.archive(s, true)
                case "removeSkill": await book.remove(s)
                default: await book.restore(s, old)
                }
            }
            try await server.next(n).answer.resume(throwing: FakeServer.No())
            try await server.next(n + 1).answer.resume(returning: try list(there))
            let end = await done.value
            if case .done = end { #expect(there == now) } else { #expect(there == Self.two) }
        }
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
        book.heard(.skillsChanged, before: [])
        let early = try await server.next(1)
        let done = Task { [book] in _ = await book.archive(s, true); return book.skills.map(\.updatedAt) }
        try await server.next(2).answer.resume(returning: .null)
        await server.settle()
        early.answer.resume(returning: try list(Self.two))
        try await server.next(3).answer.resume(returning: try list(#"[{"id":"s","state":"archived","updatedAt":11}]"#))
        #expect(await done.value == [11])
    }
}

@MainActor @Suite("A skill being written, and its way to the server", .timeLimit(.minutes(1)))
struct SkillDeskTests {
    private let server = FakeServer()
    private let book: SkillBook

    init() throws {
        book = SkillBook(server.request)
        book.opened(try list(Self.two).decode([Skill].self))
    }

    private static let two = ##"[{"id":"s","name":"core-tests","description":"When testing","body":"# Steps","agents":["vera"],"updatedAt":10},{"id":"z","name":"other","updatedAt":20}]"##
    private static let theirs = ##"[{"id":"s","name":"core-tests","description":"When testing","body":"# Theirs","agents":["vera"],"updatedAt":11}]"##
    private static let mine = ##"[{"id":"s","name":"core-tests","description":"When testing","body":"# Mine","agents":["vera"],"updatedAt":12}]"##
    private static let made = ##"[{"id":"n","name":"tests-do-core","description":"When testing","body":"# New","updatedAt":30}]"##
    private func list(_ json: String) throws -> JSON { try JSONDecoder().decode(JSON.self, from: Data(json.utf8)) }
    private func first(_ json: String) throws -> JSON { try #require(try list(json).decode([JSON].self).first) }

    private func editing(patience: Duration = .seconds(30)) -> SkillDesk {
        let desk = SkillDesk(book, book.skills.first { $0.id == "s" }, patience: patience)
        desk.form.body = "# Mine"
        return desk
    }
    private func creating() -> SkillDesk {
        let desk = SkillDesk(book, nil, patience: .seconds(30))
        desk.form.name = " Tésts  do Core "
        desk.form.description = "When testing "
        desk.form.body = "\n# New"
        return desk
    }
    /// The nth thing asked is this save, which fails, and then the list, which comes (nil: it fails too).
    private func fail(_ n: Int, _ error: any Error = FakeServer.No(), then answer: String?) async throws {
        let save = try await server.next(n)
        #expect(save.method == "saveSkill")
        save.answer.resume(throwing: error)
        try await look(n + 1, answer)
    }
    private func look(_ n: Int, _ answer: String?) async throws {
        let read = try await server.next(n)
        #expect(read.method == "listSkills")
        if let answer { read.answer.resume(returning: try list(answer)) } else { read.answer.resume(throwing: FakeServer.No()) }
    }
    private var saves: Int { server.asked.count { $0.method == "saveSkill" } }
    private func told(_ desk: SkillDesk) -> String {
        switch desk.notice {
        case .changed(let now): "changed \(Int(now.updatedAt))"
        case .gone: "gone"
        case .refused(let e): "refused \((e as? FakeServer.Refused)?.why ?? "")"
        case .lost: "lost"
        case .unsure: "unsure"
        case nil: "nothing"
        }
    }

    @Test("saves over the revision it opened, and closes with what the server kept, without waiting for the list")
    func save() async throws {
        let desk = editing()
        let params = desk.form.params
        let done = Task { await desk.save() }
        let sent = try await server.next(1)
        #expect(sent.method == "saveSkill")
        #expect(sent.params == params)
        #expect(sent.params["expectedAt"] == .number(10))
        #expect(desk.busy)
        sent.answer.resume(returning: try first(Self.mine))
        #expect(await done.value)
        #expect(!desk.busy)
        #expect(told(desk) == "nothing")
        #expect(book.skills.first { $0.id == "s" }?.updatedAt == 12)
        #expect(book.skills.count == 2)
        #expect(try await server.next(2).method == "listSkills")
    }

    @Test("a list asked for before the save does not bring the old revision back")
    func early() async throws {
        book.heard(.skillsChanged, before: [])
        let early = try await server.next(1)
        let desk = editing()
        let done = Task { await desk.save() }
        try await server.next(2).answer.resume(returning: try first(Self.mine))
        #expect(await done.value)
        early.answer.resume(returning: try list(Self.two))
        let late = try await server.next(3)
        #expect(book.skills.first { $0.id == "s" }?.updatedAt == 12)
        late.answer.resume(returning: try list(Self.mine))
        await server.settle()
        #expect(book.skills.count == 1)
    }

    @Test("does not put a saved skill back in what this person lost meanwhile, nor in the next session")
    func view() async throws {
        let desk = editing()
        let done = Task { await desk.save() }
        let sent = try await server.next(1)
        book.heard(.people([], former: []), before: [])
        sent.answer.resume(returning: try first(Self.mine))
        #expect(await done.value)
        #expect(book.skills.isEmpty)
        try await look(2, "[]")
        try await look(3, Self.two)
        await server.settle()

        let old = editing()
        let late = Task { await old.save() }
        let before = try await server.next(4)
        book.left()
        book.opened([])
        before.answer.resume(returning: try first(Self.mine))
        _ = await late.value
        #expect(book.skills.isEmpty)
    }

    @Test("closes only with what was written while it was saving: it goes over the version just kept")
    func writtenOn() async throws {
        let desk = editing()
        let done = Task { await desk.save() }
        let sent = try await server.next(1)
        desk.form.body = "# Mine, and more"
        sent.answer.resume(returning: try first(Self.mine))
        // The list asked for after the first save goes on by itself, before the rest or after it.
        let rest = try await secondSave()
        #expect(desk.busy)
        #expect(rest.params == desk.form.params)
        #expect(rest.params["expectedAt"] == .number(12))
        rest.answer.resume(returning: try first(Self.mine))
        #expect(await done.value)
        #expect(saves == 2)
    }

    @Test("a new skill written on while it was saving is one skill, and keeps the text when the rest is lost")
    func writtenOnNew() async throws {
        let desk = creating()
        let done = Task { await desk.save() }
        let sent = try await server.next(1)
        desk.form.body = "# New, and more"
        sent.answer.resume(returning: try first(Self.made))
        let rest = try await secondSave()
        #expect(rest.params["expectedAt"] == .number(30))
        rest.answer.resume(throwing: FakeServer.No())
        await server.settle()
        // The list on its way since the first save, and the one that says what became of the second.
        try #require(server.asked.last { $0.method == "listSkills" }).answer.resume(throwing: FakeServer.No())
        try await look(4, nil)
        #expect(await done.value == false)
        #expect(told(desk) == "unsure")
        #expect(desk.form.body == "# New, and more")
    }

    @Test("what is written while a lost answer is looked for goes too")
    func writtenOnLost() async throws {
        let desk = creating()
        let done = Task { await desk.save() }
        try await server.next(1).answer.resume(throwing: FakeServer.No())
        let look = try await server.next(2)
        desk.form.body = "# New, and more"
        look.answer.resume(returning: try list(Self.made))
        let rest = try await server.next(3)
        #expect(rest.params == desk.form.params)
        #expect(rest.params["expectedAt"] == .number(30))
        rest.answer.resume(returning: try first(Self.made))
        #expect(await done.value)
    }

    @Test("written on, and the answer can't be read: it says so, and the text stays")
    func writtenOnUnread() async throws {
        let desk = creating()
        let done = Task { await desk.save() }
        let sent = try await server.next(1)
        desk.form.body = "# New, and more"
        sent.answer.resume(returning: .null)
        #expect(await done.value == false)
        #expect(told(desk) == "unsure")
        #expect(desk.form.body == "# New, and more")
    }

    private func secondSave() async throws -> FakeServer.Asked {
        for _ in 0..<2000 where saves < 2 { await Task.yield() }
        try #require(saves == 2)
        return try #require(server.asked.last { $0.method == "saveSkill" })
    }

    @Test("two taps send one")
    func taps() async throws {
        let desk = editing()
        let done = Task { await desk.save() }
        let sent = try await server.next(1)
        #expect(await desk.save() == false)
        #expect(saves == 1)
        sent.answer.resume(returning: try first(Self.mine))
        #expect(await done.value)
    }

    @Test("tells of the version someone else saved, keeps the text, and only goes over it when asked")
    func over() async throws {
        let desk = editing()
        let done = Task { await desk.save() }
        try await fail(1, FakeServer.Refused(), then: Self.theirs)
        #expect(await done.value == false)
        #expect(told(desk) == "changed 11")
        #expect(desk.form.body == "# Mine")
        #expect(!desk.busy)

        // Saving again without choosing is refused again: it still goes over the one it opened.
        let again = Task { await desk.save() }
        let second = try await server.next(3)
        #expect(second.params["expectedAt"] == .number(10))
        try await fail(3, FakeServer.Refused(), then: Self.theirs)
        #expect(await again.value == false)

        let over = Task { await desk.saveOver() }
        let third = try await server.next(5)
        #expect(await desk.saveOver() == false)
        #expect(third.params["expectedAt"] == .number(11))
        guard case .object(let skill)? = third.params["skill"] else { Issue.record("no skill was sent"); return }
        #expect(skill["body"] == .string("# Mine"))
        // Yet another version came between the choice and the save.
        try await fail(5, FakeServer.Refused(), then: ##"[{"id":"s","name":"core-tests","body":"# Third","updatedAt":15}]"##)
        #expect(await over.value == false)
        #expect(told(desk) == "changed 15")
        #expect(saves == 3)
    }

    @Test("says that the skill was deleted meanwhile, and gives any other refusal in the server's words")
    func no() async throws {
        let desk = editing()
        #expect(await desk.saveOver() == false)
        for (n, answer, words) in [(1, "[]", "gone"), (3, Self.two, "refused Too long."), (5, nil, "refused Too long.")] {
            let done = Task { await desk.save() }
            try await fail(n, FakeServer.Refused(why: "Too long."), then: answer)
            #expect(await done.value == false)
            #expect(told(desk) == words)
            #expect(desk.form.body == "# Mine")
        }
    }

    @Test("an edit whose answer was lost, and is there, was saved: no one else changed it")
    func lostEdit() async throws {
        let desk = editing()
        desk.form.body = "# Mine\n"
        let done = Task { await desk.save() }
        try await fail(1, then: Self.mine)
        #expect(await done.value)
        #expect(saves == 1)
    }

    @Test("where anything of it is another, it was someone else's change", arguments: [
        #""name":"core""#, #""description":"Always""#, ##""body":"# Theirs""##, #""agents":["nico"]"#, #""agents":["vera","nico"]"#, #""agents":[]"#, #""state":"archived""#,
    ])
    func other(_ what: String) async throws {
        guard case .object(var there) = try first(Self.mine), case .object(let change) = try list("{\(what)}") else { return }
        there.merge(change) { $1 }
        let desk = editing()
        let done = Task { await desk.save() }
        try await server.next(1).answer.resume(throwing: FakeServer.No())
        try await server.next(2).answer.resume(returning: .array([.object(there)]))
        #expect(await done.value == false)
        #expect(told(desk) == "changed 12")
    }

    @Test("a new skill whose answer was lost, and is there, was made: the name isn't someone else's")
    func lostNew() async throws {
        let desk = creating()
        #expect(desk.new)
        let done = Task { await desk.save() }
        try await fail(1, then: Self.made)
        #expect(await done.value)
        #expect(saves == 1)
    }

    @Test("an equal skill that was here before is not the new one")
    func same() async throws {
        book.opened(try list(Self.made).decode([Skill].self))
        let desk = creating()
        let done = Task { await desk.save() }
        try await fail(1, then: Self.made)
        #expect(await done.value == false)
        #expect(told(desk) == "lost")
    }

    @Test("puts the saved skill in a list from before a read that failed, or on its way again", arguments: [false, true])
    func afterFailure(_ again: Bool) async throws {
        book.heard(.skillsChanged, before: [])
        try await look(1, nil)
        await server.settle()
        #expect(book.standing == .failed)
        if again { book.heard(.skillsChanged, before: []); _ = try await server.next(2) }
        let desk = editing()
        let done = Task { await desk.save() }
        try await server.next(again ? 3 : 2).answer.resume(returning: try first(Self.mine))
        #expect(await done.value)
        #expect(book.skills.first { $0.id == "s" }?.updatedAt == 12)
        #expect(book.skills.count == 2)
        if again { server.asked[1].answer.resume(throwing: FakeServer.No()) }
    }

    @Test("a saved skill alone does not pass for the list that did not come")
    func alone() async throws {
        let desk = editing()
        book.heard(.people([], former: []), before: [])
        try await look(1, nil)
        await server.settle()
        let done = Task { await desk.save() }
        try await server.next(2).answer.resume(returning: try first(Self.mine))
        #expect(await done.value)
        #expect(book.skills.isEmpty)
    }

    @Test("knows which skills were there before it makes one: an equal one is never gone over")
    func reliable() async throws {
        book.heard(.people([], former: []), before: [])
        try await look(1, nil)
        await server.settle()
        let desk = creating()
        let blind = Task { await desk.save() }
        try await look(2, nil)
        #expect(await blind.value == false)
        #expect(told(desk) == "lost")
        #expect(saves == 0)

        let done = Task { await desk.save() }
        try await look(3, Self.made) // someone else's, just as this one is written
        try await fail(4, then: Self.made)
        #expect(await done.value == false)
        desk.form.name = "another-name"
        let again = Task { await desk.save() }
        try await look(6, Self.made)
        let create = try await server.next(7)
        #expect(create.params == desk.form.params)
        #expect(create.params["expectedAt"] == nil)
        create.answer.resume(returning: try first(Self.made))
        #expect(await again.value)
    }

    @Test("not knowing, it says so, and looks at the server before sending again: nothing is made twice")
    func unsure() async throws {
        let desk = creating()
        let done = Task { await desk.save() }
        try await fail(1, then: nil)
        #expect(await done.value == false)
        #expect(told(desk) == "unsure")

        let blind = Task { await desk.save() }
        try await look(3, nil)
        #expect(await blind.value == false)
        #expect(told(desk) == "unsure")
        #expect(saves == 1)

        // Written further since: what was made is changed.
        desk.form.name = "another-name"
        let again = Task { await desk.save() }
        try await look(4, Self.made)
        let change = try await server.next(5)
        guard case .object(let skill)? = change.params["skill"] else { Issue.record("no skill was sent"); return }
        #expect(skill["id"] == .string("n"))
        #expect(skill["name"] == .string("another-name"))
        #expect(change.params["expectedAt"] == .number(30))
        change.answer.resume(returning: try first(Self.made))
        #expect(await again.value)
    }

    @Test("an answer lost that lands late is told apart when the next one is refused")
    func late() async throws {
        let desk = editing()
        let done = Task { await desk.save() }
        try await fail(1, then: Self.two)
        #expect(await done.value == false)
        #expect(told(desk) == "lost")
        let again = Task { await desk.save() }
        try await look(3, Self.two)
        try await fail(4, FakeServer.Refused(), then: Self.mine) // the first one landed meanwhile
        #expect(await again.value)
    }

    @Test("waits a little for the list, not for as long as it takes")
    func patience() async throws {
        let desk = editing(patience: .milliseconds(20))
        let done = Task { await desk.save() }
        try await server.next(1).answer.resume(throwing: FakeServer.No())
        #expect(await done.value == false)
        #expect(told(desk) == "unsure")
        #expect(!desk.busy)
        try await look(2, "[]")
    }
}
