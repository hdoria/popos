import Foundation
import Testing
@testable import TucanoCore

private func object(_ text: String) -> [String: JSON] {
    (try? JSONDecoder().decode([String: JSON].self, from: Data(text.utf8))) ?? [:]
}

private let tools: [(name: String, says: String)] = [
    ("create_channel", #"{"channelName":"launch","channelTopic":"All of the launch"}"#),
    ("create_task", #"{"title":"Call the printer","notes":"Ask for\ntwo proofs","due":"2026-12-31","byAgent":true}"#),
    ("create_routine", #"{"name":"Morning news","prompt":"Sum up the news","schedule":{"days":[1,2,3,4,5],"time":"09:00","times":["09:00","18:30"]}}"#),
    ("create_wiki_page", ##"{"title":"Holidays","body":"# Holidays\n[here](https://example.com)"}"##),
    ("edit_wiki_page", #"{"title":"Holidays","before":"Closed on Monday","after":"Closed on Friday"}"#),
    ("create_document", #"{"name":"plan.md","content":"The plan","folder":"Team / Plans","folderId":"f1"}"#),
    ("remember", #"{"text":"They prefer short answers"}"#),
    ("service_propose", #"{"service":"Mail","call":"send_message","arguments":"{\n  \"to\": \"a@example.com\"\n}"}"#),
]

/// A proposal as the server sends it, with other fields in place of its own or without one.
private func proposal(_ tool: String, _ more: String = "{}", without: String? = nil, status: String = "pending", id: String = "p") throws -> ToolProposal {
    var o = object(tools.first { $0.name == tool }?.says ?? "{}")
    o.merge(["id": .string(id), "tool": .string(tool), "status": .string(status), "state": .string(status), "createdAt": .number(1), "expiresAt": .number(9)]) { $1 }
    o.merge(object(more)) { $1 }
    if let without { o[without] = nil }
    return try JSONDecoder().decode(ToolProposal.self, from: JSONEncoder().encode(o))
}

/// What an agent proposes (src/shared/tool-approvals.ts ToolProposalView), as the card shows it.
@Suite("What a proposal shows before it is decided")
struct ProposalCardsTests {
    private func fields(_ p: ToolProposal) -> [CardField]? { p.card?.fields }

    @Test("a channel: its name, its topic and who is in it")
    func channel() throws {
        let p = try proposal("create_channel")
        #expect(fields(p) == [.text(.channel, "launch"), .text(.topic, "All of the launch")])
        #expect(p.card?.notes == [.channelOnlyYou])
    }

    @Test("a to-do whole, with its day and who does it")
    func task() throws {
        let p = try proposal("create_task")
        #expect(fields(p) == [.text(.task, "Call the printer"), .text(.details, "Ask for\ntwo proofs"), .due("2026-12-31")])
        #expect(p.card?.notes == [.taskByAgent, .taskOnlyYou])
        #expect(try proposal("create_task", without: "byAgent").card?.notes == [.taskUnassigned, .taskOnlyYou])
    }

    @Test("a routine: what it is asked and every time it runs")
    func routine() throws {
        #expect(fields(try proposal("create_routine")) == [
            .text(.routine, "Morning news"), .when(RoutineTimes(on: .weekdays, at: ["09:00", "18:30"])), .text(.request, "Sum up the news"),
        ])
    }

    @Test("the days of a routine", arguments: [
        (#"{"days":[0,1,2,3,4,5,6],"time":"09:00"}"#, RoutineTimes.On.everyDay),
        (#"{"days":[6,0],"time":"09:00"}"#, .weekends),
        (#"{"days":[5,2],"time":"09:00"}"#, .days([2, 5])),
        (#"{"days":[0,1,2,3,4,5,6],"monthDay":31,"time":"09:00"}"#, .monthDay(31)),
        (#"{"days":[4],"date":"2026-12-31","once":true,"time":"09:00"}"#, .date("2026-12-31")),
    ])
    func days(_ schedule: String, _ on: RoutineTimes.On) throws {
        #expect(fields(try proposal("create_routine", #"{"schedule":\#(schedule)}"#))?[1] == .when(RoutineTimes(on: on, at: ["09:00"])))
    }

    @Test("a new page, in plain text as the wiki would keep it")
    func page() throws {
        #expect(fields(try proposal("create_wiki_page")) == [.text(.page, "Holidays"), .text(.pageText, "# Holidays\n[here](https://example.com)")])
    }

    @Test("a change to a page: the lines that go and those that come in, also when nothing does")
    func change() throws {
        let p = try proposal("edit_wiki_page")
        #expect(fields(p) == [.text(.page, "Holidays"), .text(.before, "Closed on Monday"), .text(.after, "Closed on Friday")])
        #expect(p.card?.notes == [.pageRest, .pageEveryone])
        #expect(fields(try proposal("edit_wiki_page", #"{"after":""}"#))?.last == .text(.after, ""))
    }

    @Test("a document: its folder, or that it is out of their sight")
    func document() throws {
        #expect(fields(try proposal("create_document")) == [.text(.document, "plan.md"), .text(.folder, "Team / Plans"), .text(.documentText, "The plan")])
        #expect(try proposal("create_document", #"{"waits":true}"#).card?.notes == [.documentWaits, .documentReaders])
        #expect(try proposal("create_document", without: "folder").card?.notes == [.documentNoFolder, .documentReaders])
    }

    @Test("a memory: exactly its words")
    func memory() throws {
        #expect(fields(try proposal("remember")) == [.text(.memory, "They prefer short answers")])
    }

    @Test("a call to a service: which, what it runs and all that leaves")
    func service() throws {
        #expect(fields(try proposal("service_propose")) == [.text(.service, "Mail"), .text(.action, "send_message"), .text(.sent, "{\n  \"to\": \"a@example.com\"\n}")])
        for (before, note) in [
            (#"{"ranCode":true}"#, CardNote.serviceAfterCode),
            (#"{"readOutside":true}"#, .serviceAfterReading),
            (#"{"ranCode":true,"readOutside":true}"#, .serviceAfterBoth),
        ] {
            let p = try proposal("service_propose", before)
            #expect(p.decidable)
            #expect(p.card?.notes == [.serviceAccount, .serviceExactly, note])
        }
    }

    @Test("a long one asks to be read whole before it can be approved")
    func long() throws {
        #expect(try proposal("remember").card?.long == false)
        #expect(try proposal("remember", #"{"text":"\#(String(repeating: "word ", count: 80))"}"#).card?.long == true)
        #expect(try proposal("create_wiki_page", #"{"body":"\#(String(repeating: #"a\n"#, count: 12))"}"#).card?.long == true)
    }
}

@Suite("How much of a proposal is on screen")
struct ProposalSightTests {
    private func long(_ tool: String, _ word: String = "word ") throws -> ToolProposal {
        let says = object(tools.first { $0.name == tool }?.says ?? "{}")
        let key = try #require(["channelTopic", "notes", "prompt", "body", "after", "content", "text", "arguments"].first { says[$0] != nil })
        return try proposal(tool, #"{"\#(key)":"\#(String(repeating: word, count: 80))"}"#)
    }

    @Test("short, it is all there and can be approved", arguments: tools.map(\.name))
    func short(_ tool: String) throws {
        #expect(try proposal(tool).sight(opened: nil) == ProposalSight(lines: nil, approve: true))
    }

    @Test("cut, it cannot be approved until it is opened whole", arguments: tools.map(\.name))
    func cut(_ tool: String) throws {
        let p = try long(tool)
        let sight = p.sight(opened: nil)
        #expect((sight.lines ?? 0) > 0 && !sight.approve)
        #expect(try p.sight(opened: #require(p.card).words) == ProposalSight(lines: nil, approve: true))
    }

    @Test("with other words than those that were opened, it is unread again", arguments: tools.map(\.name))
    func changed(_ tool: String) throws {
        let sight = try long(tool, "other ").sight(opened: #require(long(tool).card).words)
        #expect((sight.lines ?? 0) > 0 && !sight.approve)
    }

    @Test("decided, it is shown and not approved", arguments: tools.map(\.name))
    func decided(_ tool: String) throws {
        #expect(try proposal(tool, status: "done").sight(opened: nil) == ProposalSight(lines: nil, approve: false))
    }

    @Test("the same words in another field, or written with other characters, are other words")
    func words() throws {
        func page(_ before: String, _ after: String) throws -> Data {
            try #require(proposal("edit_wiki_page", #"{"before":"\#(before)","after":"\#(after)"}"#).card).words
        }
        #expect(try page(#"a\nb"#, "c") != page("a", #"b\nc"#))
        #expect(try page("a", "\u{E9}") != page("a", "e\u{301}"))
        func at(_ time: String) throws -> Data {
            try #require(proposal("create_routine", #"{"schedule":{"days":[1],"time":"\#(time)"}}"#).card).words
        }
        #expect(try at("09:00") != at("10:00"))
    }

    @Test("is named in short by its first field")
    func brief() throws {
        #expect(try tools.map { try proposal($0.name).card?.brief } == ["launch", "Call the printer", "Morning news", "Holidays", "Holidays", "plan.md", "They prefer short answers", "Mail"])
        #expect(try proposal("remember", #"{"text":" one\n\ttwo "}"#).card?.brief == "one two")
        #expect(try proposal("remember", #"{"text":"\#(String(repeating: "\u{1F600}", count: 81))"}"#).card?.brief == String(repeating: "\u{1F600}", count: 80) + "…")
    }

    @Test("one this phone cannot show whole is never approved")
    func unread() throws {
        #expect(try !proposal("remember", #"{"alsoTells":"everyone"}"#).sight(opened: nil).approve)
    }
}

@Suite("A proposal this phone cannot show whole")
struct UnreadProposalsTests {
    @Test("of a tool it does not know waits, and is not for deciding here")
    func unknown() throws {
        let p = try proposal("delete_everything", #"{"what":"all"}"#)
        #expect(p.waits && !p.decidable && p.card == nil)
    }

    @Test("with a field it does not know is not for deciding here", arguments: tools.map(\.name))
    func extra(_ tool: String) throws {
        #expect(try proposal(tool).decidable)
        #expect(try !proposal(tool, #"{"alsoTells":"everyone"}"#).decidable)
    }

    @Test("without something it has to say is not for deciding here", arguments: [
        ("create_channel", "channelName"), ("create_task", "title"), ("create_routine", "prompt"), ("create_routine", "name"), ("create_routine", "schedule"),
        ("create_wiki_page", "body"), ("create_wiki_page", "title"), ("edit_wiki_page", "before"), ("edit_wiki_page", "after"), ("create_document", "content"),
        ("create_document", "name"), ("remember", "text"), ("service_propose", "service"), ("service_propose", "call"), ("service_propose", "arguments"),
    ])
    func missing(_ tool: String, _ key: String) throws {
        let p = try proposal(tool, without: key)
        #expect(p.waits && !p.decidable)
    }

    @Test("a routine with times it would not show is not for deciding here", arguments: [
        #"{"days":[1],"time":"09:00","until":"2027-01-01"}"#, #"{"days":[1],"time":"9h"}"#, #"{"days":[],"time":"09:00"}"#, #"{"days":[7],"time":"09:00"}"#,
        #"{"days":[1],"time":"09:00","once":true}"#, #"{"days":[4],"time":"09:00","date":"2026-12-31"}"#, #"{"days":[4],"time":"09:00","date":"2026-02-31","once":true}"#,
        #"{"days":[1.5],"time":"09:00"}"#, #"{"days":[1],"time":"09:00","times":["09:00","25:00"]}"#,
    ])
    func times(_ schedule: String) throws {
        #expect(try !proposal("create_routine", #"{"schedule":\#(schedule)}"#).decidable)
    }

    @Test("a field of another kind is not read as if it were missing")
    func kinds() throws {
        #expect(try !proposal("create_task", #"{"notes":{"text":"hidden"}}"#).decidable)
        #expect(try !proposal("create_document", #"{"waits":"yes"}"#).decidable)
        #expect(try !proposal("create_task", #"{"due":"2026-13-01"}"#).decidable)
    }

    @Test("one without an id still says it is there")
    func nameless() throws {
        let r = try JSONDecoder().decode(AgentReply.self, from: Data(#"{"id":"r","proposal":{"tool":"remember","status":"pending","text":"x"}}"#.utf8))
        #expect(r.proposal?.waits == true && r.proposal?.decidable == false)
    }
}

@Suite("How a proposal ended")
struct ProposalEndingsTests {
    private func endings(_ status: String) throws -> [Ending?] { try tools.map { try proposal($0.name, status: status).ending } }

    @Test("says it of each tool")
    func each() throws {
        #expect(try endings("done") == [.channelDone, .taskDone, .routineDone, .pageDone, .pageDone, .documentDone, .memoryDone, .serviceDone])
        #expect(try endings("failed") == [.channelFailed, .taskFailed, .routineFailed, .pageFailed, .pageEditFailed, .documentFailed, .memoryFailed, .serviceFailed])
        #expect(try endings("refused") == [.refusedCreated, .refusedCreated, .refusedCreated, .refusedSaved, .refusedSaved, .refusedSaved, .refusedKept, .refusedSent])
        #expect(try endings("expired") == [.expiredCreated, .expiredCreated, .expiredCreated, .expiredSaved, .expiredSaved, .expiredSaved, .expiredKept, .expiredSent])
        #expect(try endings("revoked") == [.revokedCreated, .revokedCreated, .revokedCreated, .revokedSaved, .revokedSaved, .revokedSaved, .revokedKept, .revokedSent])
        #expect(try endings("changed") == [.unseen, .unseen, .unseen, .unseen, .pageChanged, .documentChanged, .unseen, .serviceChanged])
        #expect(try ["running", "unknown", "reconnected", "blocked"].map { try proposal("service_propose", status: $0).ending } == [.serviceRunning, .serviceUnknown, .serviceReconnected, .serviceBlocked])
        #expect(try proposal("create_document", #"{"waits":true}"#, status: "done").ending == .documentDoneWaits)
    }

    @Test("one still waiting has not ended, and a way this phone does not know is said to be so")
    func others() throws {
        #expect(try proposal("remember").ending == nil)
        #expect(try proposal("remember", status: "postponed").ending == .unseen)
        #expect(try proposal("new_tool", status: "done").ending == .unseen)
        #expect(try !proposal("remember", status: "postponed").decidable)
    }

    @Test("the notes are for before the decision")
    func notes() throws {
        #expect(try proposal("create_channel", status: "done").card?.notes == [])
    }
}

@Suite("Changing the words of a proposal before approving")
struct ProposalEditsTests {
    private let sent = "{\n  \"n\": 2,\n  \"to\": \"a@example.com\",\n  \"none\": {},\n  \"tags\": [\n    \"x\",\n    \"\"\n  ]\n}"
    private func channel() throws -> ToolProposal {
        try proposal("create_channel", #"{"editable":{"tool":"create_channel","args":{"name":"launch","topic":"All of the launch"}}}"#)
    }
    private func task() throws -> ToolProposal {
        try proposal("create_task", #"{"editable":{"tool":"create_task","args":{"title":"Call the printer","notes":"Ask for\ntwo proofs","due":"2026-12-31","byAgent":true}}}"#)
    }
    private func service(_ args: String, shown: String) throws -> ToolProposal {
        let text = String(decoding: try JSONEncoder().encode(shown), as: UTF8.self)
        return try proposal("service_propose", #"{"arguments":\#(text),"editable":{"tool":"service_propose","args":{"arguments":\#(args)}}}"#)
    }
    private func mail() throws -> ToolProposal { try service(#"{"none":{},"tags":["x",""],"to":"a@example.com","n":2}"#, shown: sent) }

    @Test("only where the server says so, and never once decided")
    func places() throws {
        #expect(try proposal("create_task").editableTexts.isEmpty)
        #expect(try proposal("remember", #"{"editable":{"tool":"remember","args":{"text":"x"}}}"#).editableTexts.isEmpty)
        #expect(try proposal("create_channel", #"{"editable":{"tool":"create_channel","args":{"name":"launch","topic":"All of the launch"}}}"#, status: "done").editableTexts.isEmpty)
        #expect(try channel().editableTexts.map(\.at) == ["name", "topic"])
        #expect(try channel().editableTexts.map(\.optional) == [false, true])
        #expect(try task().editableTexts.map(\.at) == ["title", "notes"])
        #expect(try mail().editableTexts.map(\.at) == ["/to", "/tags/0", "/tags/1"])
        #expect(try mail().editableTexts.map(\.label) == ["to", "tags › 0", "tags › 1"])
    }

    @Test("not when what may change is not what the card shows")
    func mismatch() throws {
        #expect(try proposal("create_task", #"{"editable":{"tool":"create_task","args":{"title":"Another"}}}"#).editableTexts.isEmpty)
        #expect(try service(#"{"to":"b@example.com"}"#, shown: "{\n  \"to\": \"a@example.com\"\n}").editableTexts.isEmpty)
    }

    @Test("a call is written as the server writes it")
    func written() throws {
        // The server's keys come by length and then by letter, with whole numbers first.
        let text = "{\n  \"2\": true,\n  \"10\": null,\n  \"b\": \"a/b \\\"q\\\" \\\\ \\t\\u0001\",\n  \"aa\": 1.5,\n  \"é\": [],\n  \"a/b~c\": -3\n}"
        #expect(try service(#"{"a/b~c":-3,"é":[],"aa":1.5,"b":"a/b \"q\" \\ \t\u0001","10":null,"2":true}"#, shown: text).editableTexts.map(\.at) == ["/b"])
        #expect(try service(#"{"a/b~c":"x"}"#, shown: "{\n  \"a/b~c\": \"x\"\n}").editableTexts.map(\.at) == ["/a~1b~0c"])
    }

    @Test("the card reads as it would run, and only what changed is sent")
    func reworded() throws {
        let c = try #require(try channel().reworded(["name": "#Lançamento de Verão", "topic": ""]))
        #expect(c.texts == ["name": "lancamento-de-verao", "topic": ""])
        #expect(c.proposal.card?.fields == [.text(.channel, "lancamento-de-verao")])
        let k = try #require(try task().reworded(["title": "  Call\nher ", "notes": "Ask for\ntwo proofs"]))
        #expect(k.texts == ["title": "Call her"])
        #expect(k.proposal.card?.fields == [.text(.task, "Call her"), .text(.details, "Ask for\ntwo proofs"), .due("2026-12-31")])
        #expect(try task().reworded(["notes": "a\r\nb\n\n\n\nc\u{A0}d "])?.texts == ["notes": "a\nb\n\nc d"])
        let s = try #require(try mail().reworded(["/to": "c@example.com"]))
        #expect(s.texts == ["/to": "c@example.com"])
        #expect(s.proposal.card?.fields.last == .text(.sent, sent.replacingOccurrences(of: "a@", with: "c@")))
        #expect(try task().reworded(["title": "Call the printer"])?.texts == [:])
    }

    @Test("what was read before a call is still said with other words in it")
    func readBefore() throws {
        let p = try proposal("service_propose", #"{"ranCode":true,"readOutside":true,"editable":{"tool":"service_propose","args":{"arguments":{"to":"a@example.com"}}}}"#)
        let own = try #require(p.reworded(["/to": "c@example.com"]))
        #expect(own.proposal.card?.notes.contains(.serviceAfterBoth) == true)
    }

    @Test("a text that cannot be used says which one")
    func wrong() throws {
        #expect(try channel().reworded(["name": "!!!"]) == nil)
        #expect(try channel().wrongText(["name": "!!!", "topic": "x"]) == "name")
        #expect(try task().wrongText(["title": "fine", "notes": String(repeating: "x", count: 8001)]) == "notes")
        #expect(try task().reworded(["title": "  "]) == nil)
        #expect(try mail().reworded(["/to": " "]) == nil)
        #expect(try mail().reworded(["/tags/1": " "]) != nil)
        #expect(try mail().reworded(["/n": "3"]) == nil)
    }

    @Test("a text the server took from the agent is not in the way of changing another")
    func untouched() throws {
        let long = String(repeating: "x", count: 8001)
        func shown(_ body: String) -> String { "{\n  \"body\": \"\(body)\",\n  \"long\": \"\(long)\",\n  \"separator\": \" \"\n}" }
        let p = try service(#"{"body":"Hi","separator":" ","long":"\#(long)"}"#, shown: shown("Hi"))
        #expect(p.wrongText(["/body": "Hello", "/separator": " ", "/long": long]) == nil)
        let own = try #require(p.reworded(["/body": "Hello", "/separator": " "]))
        #expect(own.texts == ["/body": "Hello"])
        #expect(own.proposal.card?.fields.last == .text(.sent, shown("Hello")))
        #expect(p.wrongText(["/separator": "  "]) == "/separator")
    }

    @Test("two ways of writing a letter are two texts")
    func letters() throws {
        func cafe(_ title: String, kept: String) throws -> ToolProposal {
            try proposal("create_task", #"{"title":"\#(title)","editable":{"tool":"create_task","args":{"title":"\#(kept)"}}}"#, without: "notes")
        }
        let own = try #require(try cafe("caf\u{E9}", kept: "caf\u{E9}").reworded(["title": "cafe\u{301}"]))
        #expect(own.texts["title"].map { Array($0.utf8) } == Array("cafe\u{301}".utf8))
        #expect(try cafe("caf\u{E9}", kept: "cafe\u{301}").editableTexts.isEmpty)
    }

    @Test("words are tidied as the server keeps them, which refuses any other")
    func tidied() throws {
        func title(_ text: String) throws -> String? { try task().reworded(["title": text])?.texts["title"] }
        func exactly(_ a: String?, _ b: String) -> Bool { a.map { Array($0.unicodeScalars) } == Array(b.unicodeScalars) }
        #expect(exactly(try title("Pay\u{202E} now\u{200B}\u{7}"), "Pay now"))
        #expect(exactly(try title("x\u{200D}\u{200D}\u{200D}y \u{1F468}\u{200D}\u{1F469} \u{2764}\u{FE0F}"), "x\u{200D}y \u{1F468}\u{200D}\u{1F469} \u{2764}\u{FE0F}"))
        #expect(exactly(try channel().reworded(["topic": "All\u{2060} of\u{0}it\u{2028}now"])?.texts["topic"], "All of it now"))
        #expect(exactly(try task().reworded(["notes": "a\u{AD}\u{1}b\r\n\u{E000}\n\u{FFFC}\nc"])?.texts["notes"], "a b\n\nc"))
        #expect(exactly(try mail().reworded(["/to": "a\u{202E}b\u{7}\tc\u{2028}d "])?.texts["/to"], "ab\tc\nd "))
        #expect(try task().wrongText(["title": "\u{200B}"]) == "title")
        #expect(try task().wrongText(["title": "null"]) == "title")
        #expect(try mail().wrongText(["/to": "\u{202E}"]) == "/to")
        #expect(try mail().wrongText(["/to": "\u{FE0F}"]) == "/to")
    }

    @Test("what nobody would see in a call shows as its code")
    func hidden() throws {
        let p = try service(#"{"to":"a@example.com"}"#, shown: "{\n  \"to\": \"a@example.com\"\n}")
        #expect(try #require(p.reworded(["/to": "a\u{200D}b\u{1F600}\u{FE0F}"])).proposal.card?.fields.last == .text(.sent, "{\n  \"to\": \"a\\u{200D}b\u{1F600}\u{FE0F}\"\n}"))
    }

    @Test("the decision goes by its id, and own words only with an approval")
    func decision() throws {
        let p = try channel()
        #expect(p.decision(approve: true, texts: [:]) == ["id": .string("p"), "decision": .string("approved")])
        #expect(p.decision(approve: true, texts: ["name": "x"]) == ["id": .string("p"), "decision": .string("approved"), "texts": .object(["name": .string("x")])])
        #expect(p.decision(approve: false, texts: ["name": "x"]) == ["id": .string("p"), "decision": .string("refused")])
        #expect(try proposal("new_tool").decision(approve: true, texts: [:]) == nil)
        #expect(try proposal("remember", status: "done").decision(approve: true, texts: [:]) == nil)
    }
}
