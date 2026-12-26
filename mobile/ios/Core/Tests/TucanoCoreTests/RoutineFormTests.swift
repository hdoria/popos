import Foundation
import Testing
@testable import TucanoCore

private let noon = 43_200_000 // 12:00 UTC, 9:00 on the phone

private func json(_ text: String) throws -> JSON { try JSONDecoder().decode(JSON.self, from: Data(text.utf8)) }
private func routine(_ more: String = "{}") throws -> Routine {
    guard case .object(var o) = try json(#"{"id":"r","name":"Morning","agentId":"a","conversationId":"c","prompt":"Sum up","enabled":true,"schedule":{"days":[1,2],"time":"12:00"},"nextAt":\#(noon)}"#),
          case .object(let changes) = try json(more) else { throw CancellationError() }
    o.merge(changes) { $1 }
    return try JSON.object(o).decode(Routine.self)
}
private func fields(_ change: (inout RoutineFields) -> Void = { _ in }) -> RoutineFields {
    var f = RoutineFields()
    (f.name, f.agentId, f.prompt) = (" Morning ", "a", "Sum up")
    change(&f)
    return f
}
/// The phone is three hours behind UTC.
private func form(_ existing: Routine? = nil) -> RoutineForm { RoutineForm(existing, phoneOffset: -180) }
private func isChannel(_ id: String) -> Bool { id == "c" }

@Suite("What a routine sends up")
struct RoutineSentTests {
    @Test func aNewOneGoesWithNoIdAndItsNameWithoutTheSpacesAroundIt() throws {
        #expect(try JSON.object(form().routine(fields(), in: "dm-a", by: form().clock([])))
            == json(#"{"name":"Morning","agentId":"a","conversationId":"dm-a","prompt":"Sum up","enabled":true,"schedule":{"days":[1,2,3,4,5],"time":"09:00"}}"#))
        let off = form().routine(fields { $0.once = true; $0.enabled = false }, in: "dm-a", by: form().clock([]))
        #expect(off["enabled"] == .bool(false))
        #expect(try off["schedule"] == json(#"{"days":[1,2,3,4,5],"time":"09:00","once":true}"#))
    }

    @Test func theTimeGoesOnTheServersClockWhichAnyRoutineOnItTells() throws {
        let onUTC = [try routine(#"{"enabled":false,"nextAt":60000}"#), try routine(#"{"trigger":{"kind":"poll"},"nextAt":60000}"#), try routine()]
        #expect(try form().routine(fields(), in: "c", by: form().clock(onUTC))["schedule"] == json(#"{"days":[1,2,3,4,5],"time":"12:00"}"#))
        let late = fields { $0.time = 22 * 60; $0.days = [6, 1] }
        #expect(try form().routine(late, in: "c", by: form().clock(onUTC))["schedule"] == json(#"{"days":[0,2],"time":"01:00"}"#))
    }

    @Test func aChangedOneGoesWithItsId() throws {
        let form = form(try routine())
        var f = form.opened(firstAgent: "z", isChannel: isChannel, routines: [])
        f.prompt = "New"
        #expect(try JSON.object(form.routine(f, in: "c", by: form.clock([])))
            == json(#"{"id":"r","name":"Morning","agentId":"a","conversationId":"c","prompt":"New","enabled":true,"schedule":{"days":[1,2],"time":"12:00"}}"#))
    }

    @Test func savedOnAClockThatWasNotTheOneTakenForTheServersItGoesOnceMoreUnderTheIdItGot() throws {
        let answer = try json(#"{"id":"new","schedule":{"days":[1],"time":"09:00"},"nextAt":32400000}"#) // the server is on UTC
        let moved = try #require(form().moved(answer, fields(), by: form().clock([])))
        #expect(moved == ServerClock(offset: 0, savedID: "new"))
        let again = form().routine(fields(), in: "c", by: moved)
        #expect(again["id"] == .string("new"))
        #expect(try again["schedule"] == json(#"{"days":[1,2,3,4,5],"time":"12:00"}"#))
        // The second time it is where it was picked.
        let settled = try json(#"{"id":"new","schedule":{"time":"12:00"},"nextAt":\#(noon)}"#)
        #expect(form().moved(settled, fields(), by: moved) == nil)
    }

    @Test func itGoesOnceWhenTheClockIsThePhonesOrNothingTellsIt() throws {
        for answer in [#"{"id":"n","schedule":{"time":"09:00"},"nextAt":\#(noon)}"#, #"{"id":"n","schedule":{"time":"09:00"},"nextAt":null}"#, "null"] {
            #expect(form().moved(try json(answer), fields(), by: form().clock([])) == nil)
        }
        #expect(form().moved(nil, fields(), by: form().clock([])) == nil)
        let other = try json(#"{"id":"n","schedule":{"time":"09:00"},"nextAt":60000}"#)
        #expect(form().moved(other, fields(), by: form().clock([])) != nil)
        #expect(form().moved(other, fields { $0.when = .poll }, by: form().clock([])) == nil)
    }

    @Test(arguments: [
        #"{"schedule":{"days":[],"time":"08:00","date":"2027-01-05"}}"#, #"{"schedule":{"days":[],"time":"08:00","monthDay":5}}"#,
        #"{"schedule":{"days":[1],"time":"08:00","times":["08:00","18:00"]}}"#, #"{"schedule":null,"trigger":{"kind":"webhook","token":"k"}}"#,
    ])
    func whatAWeeklyTimeCannotSayStaysAsItWas(_ when: String) throws {
        let was = try routine(when), form = form(was)
        var f = form.opened(firstAgent: "z", isChannel: isChannel, routines: [])
        (f.days, f.name) = ([], "Other")
        #expect(form.keepsSchedule)
        #expect(form.canSave(f))
        let r = form.routine(f, in: "c", by: form.clock([]))
        #expect(r["schedule"] == was.schedule)
        #expect(r["trigger"] == was.trigger)
        #expect(form.moved(try json(#"{"id":"r","schedule":{"time":"08:00"},"nextAt":60000}"#), f, by: form.clock([])) == nil)
    }

    @Test func turnedOnOrOffItGoesWholeAndWithoutWhatItLacks() throws {
        #expect(try JSON.object(routine().turned(false))
            == json(#"{"id":"r","name":"Morning","agentId":"a","conversationId":"c","prompt":"Sum up","enabled":false,"schedule":{"days":[1,2],"time":"12:00"}}"#))
        let hook = try routine(#"{"schedule":null,"trigger":{"kind":"webhook"}}"#).turned(true)
        #expect(hook["enabled"] == .bool(true))
        #expect(try hook["trigger"] == json(#"{"kind":"webhook"}"#))
        #expect(!hook.keys.contains("schedule"))
    }
}

@Suite("The form of a routine")
struct RoutineFormTests {
    private let polling = #"{"trigger":{"kind":"poll","connectorId":"gh","tool":"issues","args":{"state":"open"},"everyMinutes":15,"seen":["1"]}}"#

    @Test func oneThatWaitsForSomethingNewKeepsWhatItSawOfTheSameThingOnly() throws {
        let form = form(try routine(polling))
        let f = form.opened(firstAgent: "z", isChannel: isChannel, routines: [])
        #expect((f.when, f.connectorId, f.tool, f.args, f.every) == (.poll, "gh", "issues", #"{"state":"open"}"#, 15))
        var g = f
        g.every = 60
        #expect(try form.routine(g, in: "c", by: form.clock([]))["trigger"]
            == json(#"{"kind":"poll","connectorId":"gh","tool":"issues","args":{"state":"open"},"everyMinutes":60,"seen":["1"]}"#))
        g = f
        g.tool = "pulls"
        #expect(try form.routine(g, in: "c", by: form.clock([]))["trigger"]
            == json(#"{"kind":"poll","connectorId":"gh","tool":"pulls","args":{"state":"open"},"everyMinutes":15}"#))
        g = f
        g.when = .time
        #expect(!form.routine(g, in: "c", by: form.clock([])).keys.contains("trigger"))
    }

    @Test func theFilterIsAnObjectAndNoneWhenItIsEmpty() throws {
        #expect(try [" ", #"{"a":1}"#, "[1]", #"{"a""#].map(RoutineForm.args) == [json("{}"), json(#"{"a":1}"#), nil, nil])
        let form = form(try routine(polling))
        let f = form.opened(firstAgent: "z", isChannel: isChannel, routines: [])
        #expect(form.canSave(f))
        for path in [\RoutineFields.args, \.tool, \.connectorId] {
            var g = f
            g[keyPath: path] = path == \.args ? "[1]" : ""
            #expect(!form.canSave(g))
        }
    }

    @Test func aNewOneOpensOnTheFirstAgentAndOnWeekdaysAtNine() throws {
        var f = RoutineFields()
        f.agentId = "a"
        #expect(form().opened(firstAgent: "a", isChannel: isChannel, routines: [try routine()]) == f)
        #expect((f.place, f.time, f.days) == ("dm", 540, [1, 2, 3, 4, 5]))
        #expect(form().opened(firstAgent: nil, isChannel: isChannel, routines: []).agentId == "")
    }

    @Test func itOpensOnThePhonesClockWhereItPosts() throws {
        let f = form(try routine(#"{"schedule":{"days":[0,3],"time":"01:30","once":true},"nextAt":5400000}"#)).opened(firstAgent: "z", isChannel: isChannel, routines: [])
        #expect((f.name, f.agentId, f.place, f.prompt) == ("Morning", "a", "c", "Sum up"))
        #expect((f.enabled, f.once, f.when, f.time, f.days) == (true, true, .time, 22 * 60 + 30, [2, 6]))
        #expect(form(try routine(#"{"conversationId":"dm-a"}"#)).opened(firstAgent: "z", isChannel: isChannel, routines: []).place == "dm")
    }

    @Test func itIsSavedWithANameAnAgentSomethingToAskAndADay() {
        #expect(form().canSave(fields()))
        for path in [\RoutineFields.name, \.agentId, \.prompt] { #expect(!form().canSave(fields { $0[keyPath: path] = path == \.agentId ? "" : " " })) }
        #expect(!form().canSave(fields { $0.days = [] }))
    }

    @Test func itPostsInTheChannelPickedAndStaysInItsOwnDirectConversationWhichMayBeSomeoneElses() throws {
        let theirs = form(try routine(#"{"conversationId":"dm-other"}"#))
        #expect(form().conversation(fields { $0.place = "c" }, isChannel: isChannel) == "c")
        #expect(form().conversation(fields(), isChannel: isChannel) == nil)
        #expect(theirs.conversation(fields(), isChannel: isChannel) == "dm-other")
        #expect(theirs.conversation(fields { $0.agentId = "b" }, isChannel: isChannel) == nil)
        #expect(form(try routine()).conversation(fields(), isChannel: isChannel) == nil) // it posted in a channel
    }
}
