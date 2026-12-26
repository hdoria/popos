import Foundation

/// When a proposed routine runs, on the server's clock: which days, and every time of them.
public struct RoutineTimes: Hashable, Sendable {
    public enum On: Hashable, Sendable {
        case everyDay, weekdays, weekends
        case days([Int]) // 0 = Sunday
        case monthDay(Int)
        case date(String)
    }
    public let on: On
    public let at: [String] // "HH:MM"

    init(on: On, at: [String]) { self.on = on; self.at = at }

    /// A routine's schedule as the server sends it (src/shared/types.ts Schedule). Nil when it says anything this phone wouldn't show.
    init?(_ json: JSON?) {
        guard case .object(let all)? = json, Set(all.keys).isSubset(of: ["days", "time", "times", "once", "date", "monthDay"]) else { return nil }
        let o = all.filter { $0.value != .null }
        guard let time = o["time"]?.string, Self.isTime(time), case .array(let week)? = o["days"] else { return nil }
        var times = [time]
        if let several = o["times"] {
            guard case .array(let list) = several, list.count > 1 else { return nil }
            times = list.compactMap(\.string).filter(Self.isTime)
            guard times.count == list.count else { return nil }
        }
        if o["date"] != nil || o["once"] != nil {
            guard let date = o["date"]?.string, Self.isDate(date), o["once"] == .bool(true), o["monthDay"] == nil, o["times"] == nil else { return nil }
            self.init(on: .date(date), at: times)
        } else if let monthDay = o["monthDay"] {
            guard let day = Self.whole(monthDay, 1...31) else { return nil }
            self.init(on: .monthDay(day), at: times)
        } else {
            let days = week.compactMap { Self.whole($0, 0...6) }
            guard !days.isEmpty, days.count == week.count else { return nil }
            let known: [[Int]: On] = [[0, 1, 2, 3, 4, 5, 6]: .everyDay, [1, 2, 3, 4, 5]: .weekdays, [0, 6]: .weekends]
            let sorted = Set(days).sorted()
            self.init(on: known[sorted] ?? .days(sorted), at: times)
        }
    }

    /// "2026-12-31", a day that exists.
    static func isDate(_ v: String) -> Bool {
        guard v.range(of: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$", options: .regularExpression) != nil else { return false }
        let part = v.split(separator: "-").compactMap { Int($0) }
        return DateComponents(year: part[0], month: part[1], day: part[2]).isValidDate(in: Calendar(identifier: .gregorian))
    }

    private static func isTime(_ v: String) -> Bool { v.range(of: "^([01][0-9]|2[0-3]):[0-5][0-9]$", options: .regularExpression) != nil }

    private static func whole(_ v: JSON, _ range: ClosedRange<Int>) -> Int? {
        guard case .number(let n) = v, let i = Int(exactly: n), range.contains(i) else { return nil }
        return i
    }
}
