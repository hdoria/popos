import Foundation

/// What the form of a routine holds, with the days and the time on the phone's clock.
public struct RoutineFields: Hashable, Sendable {
    public enum When: Hashable, Sendable { case time, poll }
    public var name = ""
    public var agentId = ""
    public var place = "dm" // a channel's id, or "dm"
    public var prompt = ""
    public var when = When.time
    public var connectorId = ""
    public var tool = ""
    public var args = "{}" // the filter of what is looked at, as it is typed
    public var enabled = true
    public var once = false
    public var time = 9 * 60 // minutes since midnight
    public var days: Set<Int> = [1, 2, 3, 4, 5]
    public var every = 5
    public init() {}
}

/// In minutes from UTC. `savedID`: of the routine whose save told it, which the server has already.
public struct ServerClock: Hashable, Sendable {
    public let offset: Int
    public var savedID: String?
}

/// The form of a routine, new or `existing`, and all it sends up. The server keeps the days and the time on its own
/// clock and never says which: `phoneOffset` is this phone's, in minutes from UTC. (RoutineForm.ts)
public struct RoutineForm: Sendable {
    public let existing: Routine?
    private let phoneOffset: Int

    public init(_ existing: Routine?, phoneOffset: Int = TimeZone.current.secondsFromGMT() / 60) {
        self.existing = existing
        self.phoneOffset = phoneOffset
    }

    /// As it opens. `routines`: any of them may tell the server's clock.
    public func opened(firstAgent: String?, isChannel: (String) -> Bool, routines: [Routine]) -> RoutineFields {
        var f = RoutineFields()
        f.agentId = firstAgent ?? ""
        guard let r = existing else { return f }
        (f.name, f.agentId, f.prompt, f.enabled) = (r.name, r.agentId, r.prompt, r.enabled)
        if isChannel(r.conversationId) { f.place = r.conversationId }
        if let s = schedule {
            if case .array(let d)? = s["days"] { f.days = Set(d.compactMap { if case .number(let n) = $0 { Int(n) } else { nil } }) }
            if let t = s["time"]?.plain, let m = RoutineClock.minutes(t) {
                (f.days, f.time) = RoutineClock.shift(days: f.days, minutes: m, by: phoneOffset - (knownOffset(routines) ?? phoneOffset))
            }
            f.once = s["once"] == .bool(true)
        }
        if let t = oldPoll {
            f.when = .poll
            f.connectorId = t["connectorId"]?.plain ?? ""
            f.tool = t["tool"]?.plain ?? ""
            if let n = t["everyMinutes"]?.plain.flatMap(Int.init) { f.every = n }
            if let a = t["args"], let data = try? JSONEncoder().encode(a) { f.args = String(data: data, encoding: .utf8) ?? "{}" }
        }
        return f
    }

    private var schedule: [String: JSON]? { if case .object(let s)? = existing?.schedule { s } else { nil } }
    private var oldTrigger: [String: JSON]? { if case .object(let t)? = existing?.trigger { t } else { nil } }
    private var oldPoll: [String: JSON]? { oldTrigger?["kind"]?.plain == "poll" ? oldTrigger : nil }

    /// A single weekly time can't stand for a calendar date, a monthly run or several times a day, nor a webhook have one: those stay as they are.
    public var keepsSchedule: Bool {
        oldTrigger?["kind"]?.plain == "webhook" || ["date", "monthDay", "times"].contains { schedule?[$0] != nil }
    }

    /// The filter, or nil when it isn't an object.
    public static func args(_ typed: String) -> JSON? {
        if let read = try? JSONDecoder().decode(JSON.self, from: Data(typed.utf8)), case .object = read { return read }
        return typed.trimmingCharacters(in: .whitespaces).isEmpty ? .object([:]) : nil
    }

    /// What starts it when something new shows up, or nil while something is missing.
    public func trigger(_ f: RoutineFields) -> JSON? {
        guard f.when == .poll, !f.connectorId.isEmpty, !f.tool.isEmpty, let args = Self.args(f.args) else { return nil }
        var t: [String: JSON] = [:]
        if let old = oldPoll, old["connectorId"]?.plain == f.connectorId, old["tool"]?.plain == f.tool { t = old } // of the same thing, it keeps what it already saw
        t["kind"] = .string("poll"); t["connectorId"] = .string(f.connectorId); t["tool"] = .string(f.tool)
        t["args"] = args; t["everyMinutes"] = .number(Double(f.every))
        return .object(t)
    }

    public func canSave(_ f: RoutineFields) -> Bool {
        !f.name.trimmingCharacters(in: .whitespaces).isEmpty && !f.agentId.isEmpty && !f.prompt.trimmingCharacters(in: .whitespaces).isEmpty
            && (keepsSchedule || (f.when == .time ? !f.days.isEmpty : trigger(f) != nil))
    }

    /// Where it posts, or nil for this person's direct conversation with its agent. Its own direct conversation stays: an
    /// admin who changes someone else's routine doesn't move it to theirs.
    public func conversation(_ f: RoutineFields, isChannel: (String) -> Bool) -> String? {
        guard f.place == "dm" else { return f.place }
        guard let r = existing, r.agentId == f.agentId, !isChannel(r.conversationId) else { return nil }
        return r.conversationId
    }

    /// The server's clock, for a save to go by, taken before it goes. With no routine to say it, it is taken for the
    /// phone's, and `moved` tells from the answer when it isn't.
    public func clock(_ routines: [Routine]) -> ServerClock { ServerClock(offset: knownOffset(routines) ?? phoneOffset) }

    /// Read from a routine's next run: this one's, else any other's. Nil when none says.
    private func knownOffset(_ routines: [Routine]) -> Int? {
        for r in [existing].compactMap({ $0 }) + routines where r.enabled && r.trigger == nil {
            if case .object(let s)? = r.schedule, s["times"] == nil, let t = s["time"]?.plain, let at = r.nextAt,
               let offset = RoutineClock.serverOffset(time: t, nextAt: at) { return offset }
        }
        return nil
    }

    /// The routine that saveRoutine takes.
    public func routine(_ f: RoutineFields, in conversationId: String, by clock: ServerClock) -> [String: JSON] {
        var r: [String: JSON] = [
            "name": .string(f.name.trimmingCharacters(in: .whitespaces)), "agentId": .string(f.agentId), "conversationId": .string(conversationId),
            "prompt": .string(f.prompt), "enabled": .bool(f.enabled),
        ]
        r["id"] = (clock.savedID ?? existing?.id).map(JSON.string)
        if keepsSchedule {
            r["schedule"] = existing?.schedule
            r["trigger"] = existing?.trigger
        } else {
            // The days and the time as they were picked, on the server's clock.
            let there = RoutineClock.shift(days: f.days, minutes: f.time, by: clock.offset - phoneOffset)
            var s: [String: JSON] = ["days": .array(there.days.sorted().map { .number(Double($0)) }), "time": .string(RoutineClock.time(there.minutes))]
            if f.once { s["once"] = .bool(true) }
            r["schedule"] = .object(s)
            r["trigger"] = trigger(f)
        }
        return r
    }

    /// The answer of a save tells another clock than the one it went by: it goes once more by this one, for it to run when
    /// it was picked here.
    public func moved(_ answer: JSON?, _ f: RoutineFields, by clock: ServerClock) -> ServerClock? {
        guard !keepsSchedule, f.when == .time, case .object(let back)? = answer, let id = back["id"]?.plain,
              case .object(let s)? = back["schedule"], let time = s["time"]?.plain, case .number(let at)? = back["nextAt"],
              let offset = RoutineClock.serverOffset(time: time, nextAt: at), offset != clock.offset else { return nil }
        return ServerClock(offset: offset, savedID: id)
    }
}

extension Routine {
    /// Turned on or off, as saveRoutine takes it: whole.
    public func turned(_ on: Bool) -> [String: JSON] {
        var r: [String: JSON] = [
            "id": .string(id), "name": .string(name), "agentId": .string(agentId),
            "conversationId": .string(conversationId), "prompt": .string(prompt), "enabled": .bool(on),
        ]
        r["schedule"] = schedule
        r["trigger"] = trigger
        return r
    }
}
