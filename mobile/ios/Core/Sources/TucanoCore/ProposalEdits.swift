import Foundation

// The words of a proposal, changed by whoever asked before approving it (src/shared/proposal-edits.ts). Only where the
// server says it takes them. It keeps exactly what it is sent or refuses, so the text is tidied here first and the card
// shows it so.

public struct EditableText: Hashable, Identifiable, Sendable {
    public enum Kind: Sendable { case name, topic, title, details, argument }
    /// Its place in the proposal, as the server names it.
    public let at: String
    public let kind: Kind
    /// Of a call's argument: the names that lead to it. They are the agent's.
    public var label = ""
    public let text: String
    public let optional: Bool
    public var id: String { at }
    public var max: Int { switch kind { case .name: 80; case .topic: 200; case .title: 300; case .details, .argument: 8000 } }
    public var lines: Bool { kind == .details || kind == .argument }

    fileprivate func fits(_ typed: String) -> Bool { typed.utf16.count <= max && (optional || kind.tidy(typed).hasWords) }
}

extension ToolProposal {
    /// A call with more texts is approved or refused as it is.
    private static let most = 30

    /// The texts this person may change in it, in the order it shows them. None in what isn't exactly what the card shows.
    public var editableTexts: [EditableText] {
        guard decidable, case .object(let e)? = editable, e["tool"]?.string == tool, case .object(let args)? = e["args"] else { return [] }
        func same(_ place: String, _ text: String?) -> Bool { args[place]?.string?.isExactly(text ?? "") ?? (text == nil) }
        switch what {
        case .createChannel(let name, let topic):
            guard same("name", name), same("topic", topic) else { return [] }
            return [EditableText(at: "name", kind: .name, text: name, optional: false), EditableText(at: "topic", kind: .topic, text: topic ?? "", optional: true)]
        case .createTask(let title, let notes, _, _):
            guard same("title", title), same("notes", notes) else { return [] }
            return [EditableText(at: "title", kind: .title, text: title, optional: false), EditableText(at: "notes", kind: .details, text: notes ?? "", optional: true)]
        case .servicePropose(_, _, let sent, _, _):
            guard let call = args["arguments"], case .object = call, call.shownCall.isExactly(sent) else { return [] }
            let found = call.texts()
            return found.count > Self.most ? [] : found
        default: return []
        }
    }

    /// The place of the first text that can't be used, if one can't. One left as the agent wrote it is the server's to take.
    public func wrongText(_ typed: [String: String]) -> String? {
        editableTexts.first { f in typed[f.at].map { !$0.isExactly(f.text) && !f.fits($0) } ?? false }?.at
    }

    /// The proposal as it would run with these words, and those that differ from the agent's. Nil when one has no place in it or can't be used.
    public func reworded(_ typed: [String: String]) -> (proposal: ToolProposal, texts: [String: String])? {
        let fields = editableTexts
        guard Set(typed.keys).isSubset(of: fields.map(\.at)), wrongText(typed) == nil else { return nil }
        var texts: [String: String] = [:], now: [String: String] = [:]
        for f in fields {
            let text = typed[f.at].map { $0.isExactly(f.text) ? f.text : f.kind.tidy($0) } ?? f.text
            now[f.at] = text.isEmpty ? nil : text
            if !text.isExactly(f.text) { texts[f.at] = text }
        }
        var p = self
        switch what {
        case .createChannel: p.what = .createChannel(name: now["name"] ?? "", topic: now["topic"])
        case .createTask(_, _, let due, let byAgent): p.what = .createTask(title: now["title"] ?? "", notes: now["notes"], due: due, byAgent: byAgent)
        case .servicePropose(let service, let call, _, let ranCode, let readOutside):
            guard case .object(let e)? = editable, case .object(let args)? = e["args"], let sent = args["arguments"] else { return nil }
            p.what = .servicePropose(service: service, call: call, sent: sent.rewritten(texts).shownCall, ranCode: ranCode, readOutside: readOutside)
        default: return nil
        }
        return (p, texts)
    }
}

private extension EditableText.Kind {
    /// A text as the server keeps it (src/shared/tool-approvals.ts textOf, proposal-edits.ts plainText): any other is refused.
    func tidy(_ text: String) -> String {
        switch self {
        case .argument: return text.oneBreak.without { $0.isControl && $0 != "\n" && $0 != "\t" }.withoutHidden
        case .name:
            var name = text.trimmedAsKept
            if name.unicodeScalars.first == "#" { name.unicodeScalars.removeFirst() }
            let plain = name.decomposedStringWithCanonicalMapping.without { (0x300...0x36F).contains($0.value) }
            return String(plain.trimmedAsKept.lowercased().spaces("-").unicodeScalars.filter { $0.isASCII && ($0.properties.isAlphabetic || "0123456789_-".unicodeScalars.contains($0)) }.map(Character.init).prefix(60))
        case .title, .topic: return text.withoutHidden.plainSpaces { _ in false }.spaces(" ").trimmedAsKept.orNothing
        case .details: return text.withoutHidden.oneBreak.plainSpaces { $0 == "\n" }.inSight.trimmedAsKept.orNothing
        }
    }
}

private extension Unicode.Scalar {
    /// What a page counts as a space (JavaScript's \s).
    var isSpace: Bool {
        switch value {
        case 0x09...0x0D, 0x20, 0xA0, 0x1680, 0x2000...0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF: true
        default: false
        }
    }

    /// What nobody sees in a text: Unicode's controls, formats and ignorables. The same list as the Android app's.
    var hides: Bool {
        switch value {
        case 0x0...0x1F, 0x7F...0x9F, 0xAD, 0x34F, 0x600...0x605, 0x61C, 0x6DD, 0x70F, 0x890...0x891, 0x8E2, 0x115F...0x1160, 0x17B4...0x17B5,
             0x180B...0x180F, 0x200B...0x200F, 0x2028...0x202E, 0x2060...0x206F, 0x2800, 0x3164, 0xFE00...0xFE0F, 0xFEFF, 0xFFA0, 0xFFF0...0xFFFB,
             0x110BD, 0x110CD, 0x13430...0x1343F, 0x1BCA0...0x1BCA3, 0x1D173...0x1D17A, 0xE0000...0xE0FFF: true
        default: false
        }
    }

    var isControl: Bool { value <= 0x1F || (0x7F...0x9F).contains(value) }

    /// One of the joiners and marks that emoji and some scripts need.
    var joins: Bool { [0x200C, 0x200D, 0xFE0E, 0xFE0F].contains(value) }

    var isPicture: Bool { [0xA9, 0xAE, 0x203C, 0x2049, 0x2122, 0x2139].contains(value) || value >= 0x2190 }
}

extension String {
    var isBlank: Bool { unicodeScalars.allSatisfy(\.isSpace) }

    /// The same characters one by one: to Swift, two ways of writing "é" are equal.
    fileprivate func isExactly(_ other: String) -> Bool { utf8.elementsEqual(other.utf8) }

    /// Without the spaces at its ends, as JavaScript's trim, and so the server, cuts them.
    fileprivate var trimmedAsKept: String {
        let all = unicodeScalars
        guard let first = all.firstIndex(where: { !$0.isSpace }), let last = all.lastIndex(where: { !$0.isSpace }) else { return "" }
        return String(all[first...last])
    }

    /// Something to read, and not only spaces and joiners.
    fileprivate var hasWords: Bool { unicodeScalars.contains { !$0.isSpace && !$0.joins } }

    /// Some models write the word where the value goes: the server takes it for nothing.
    fileprivate var orNothing: String { hasWords && self != "null" ? self : "" }

    fileprivate func without(_ gone: (Unicode.Scalar) -> Bool) -> String { String(String.UnicodeScalarView(unicodeScalars.filter { !gone($0) })) }

    /// Without what nobody sees. Of a run of joiners, one of each stays.
    fileprivate var withoutHidden: String {
        without { $0.hides && !$0.joins && !$0.isControl && $0.value != 0x2028 && $0.value != 0x2029 }
            .replacingOccurrences(of: #"([\x{FE0E}\x{FE0F}]?[\x{200C}\x{200D}]?)[\x{200C}\x{200D}\x{FE0E}\x{FE0F}]*"#, with: "$1", options: .regularExpression)
    }

    /// Nothing after a long gap or many empty lines stays out of sight. For a text already without what hides.
    fileprivate var inSight: String {
        let empty = #"[ \x{200C}\x{200D}\x{FE0E}\x{FE0F}\x{FFFC}\x{1D159}\x{E000}-\x{F8FF}\x{F0000}-\x{FFFFD}\x{100000}-\x{10FFFD}]"#
        // A gap of spaces alone hangs where its line ends: it stays.
        return replacingOccurrences(of: "(?<!\(empty))(?![\\x{200C}\\x{FE0E}\\x{FE0F}]{0,6}+ ++(?!\(empty)))\(empty){80,}", with: " ", options: .regularExpression)
            .replacingOccurrences(of: "\n(?:\(empty)*\n){2,}", with: "\n\n", options: .regularExpression)
    }

    /// Each space or control as a plain space, but for the ones to keep.
    fileprivate func plainSpaces(_ keep: (Unicode.Scalar) -> Bool) -> String {
        String(String.UnicodeScalarView(unicodeScalars.map { ($0.isSpace || $0.isControl) && !keep($0) ? " " : $0 }))
    }

    /// Every run of spaces as one of these.
    fileprivate func spaces(_ one: Unicode.Scalar) -> String {
        var out = String.UnicodeScalarView(), inside = false
        for c in unicodeScalars {
            if !c.isSpace { out.append(c) } else if !inside { out.append(one) }
            inside = c.isSpace
        }
        return String(out)
    }

    var oneLine: String { spaces(" ").trimmedAsKept }

    fileprivate var oneBreak: String {
        var out = String.UnicodeScalarView(), before: Unicode.Scalar?
        for c in unicodeScalars {
            if c == "\r" || c == "\u{2028}" || c == "\u{2029}" { out.append("\n") } else if !(c == "\n" && before == "\r") { out.append(c) }
            before = c
        }
        return String(out)
    }

    /// A character that would hide, or turn the text around, as its code.
    fileprivate var withNothingHidden: String {
        var out = "", before: Unicode.Scalar?
        for c in unicodeScalars {
            if !c.hides || c == "\n" || (c.value == 0xFE0F && before?.isPicture == true) { out.unicodeScalars.append(c) } else { out += "\\u{\(String(c.value, radix: 16, uppercase: true))}" }
            before = c
        }
        return out
    }
}

private extension JSON {
    /// A call's data as the server writes it on the card.
    var shownCall: String { written().withNothingHidden }

    /// Two spaces deep, as JSON.stringify(…, null, 2) of what PostgreSQL gave back.
    func written(_ margin: String = "") -> String {
        let inner = margin + "  "
        switch self {
        case .string(let s): return Self.quoted(s)
        case .number(let n): return n == n.rounded() && abs(n) < 1e15 ? String(Int(n)) : String(n)
        case .bool(let b): return b ? "true" : "false"
        case .null: return "null"
        case .array(let a): return a.isEmpty ? "[]" : "[\n" + a.map { inner + $0.written(inner) }.joined(separator: ",\n") + "\n\(margin)]"
        case .object(let o): return o.isEmpty ? "{}" : "{\n" + Self.ordered(o).map { "\(inner)\(Self.quoted($0)): \($1.written(inner))" }.joined(separator: ",\n") + "\n\(margin)}"
        }
    }

    /// The names in the order the server has them: whole numbers first, as JavaScript does, and then by length and by byte, as jsonb does.
    static func ordered(_ o: [String: JSON]) -> [(String, JSON)] {
        func number(_ key: String) -> UInt32? { UInt32(key).flatMap { String($0) == key && $0 < .max ? $0 : nil } }
        return o.sorted { a, b in
            switch (number(a.key), number(b.key)) {
            case (let x?, let y?): x < y
            case (_?, nil): true
            case (nil, _?): false
            case (nil, nil): a.key.utf8.count != b.key.utf8.count ? a.key.utf8.count < b.key.utf8.count : a.key.utf8.lexicographicallyPrecedes(b.key.utf8)
            }
        }.map { ($0.key, $0.value) }
    }

    static func quoted(_ s: String) -> String {
        var out = "\""
        for c in s.unicodeScalars {
            switch c {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            case "\u{8}": out += "\\b"
            case "\u{C}": out += "\\f"
            default: if c.value < 0x20 { out += "\\u00" + (c.value < 0x10 ? "0" : "") + String(c.value, radix: 16) } else { out.unicodeScalars.append(c) }
            }
        }
        return out + "\""
    }

    private static func step(_ key: String) -> String { "/" + key.replacingOccurrences(of: "~", with: "~0").replacingOccurrences(of: "/", with: "~1") }

    /// What it holds, each with its name.
    private var held: [(String, JSON)] {
        switch self {
        case .array(let a): a.enumerated().map { (String($0.offset), $0.element) }
        case .object(let o): Self.ordered(o)
        default: []
        }
    }

    func texts(_ place: String = "", _ named: [String] = []) -> [EditableText] {
        if case .string(let s) = self {
            return [EditableText(at: place, kind: .argument, label: named.joined(separator: " › ").withNothingHidden, text: s, optional: s.isEmpty)]
        }
        return held.flatMap { key, one in one.texts(place + Self.step(key), named + [key]) }
    }

    func rewritten(_ words: [String: String], _ place: String = "") -> JSON {
        switch self {
        case .string: words[place].map(JSON.string) ?? self
        case .array(let a): .array(a.enumerated().map { $1.rewritten(words, place + Self.step(String($0))) })
        case .object(let o): .object(Dictionary(uniqueKeysWithValues: o.map { ($0, $1.rewritten(words, place + Self.step($0))) }))
        default: self
        }
    }
}
