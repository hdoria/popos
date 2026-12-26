import Foundation

extension String {
    /// A name, a person's or an agent's, as the server keeps it (src/shared/names.ts): what it has may not be what was typed.
    var asServerKeeps: String {
        let seen = precomposedStringWithCompatibilityMapping.unicodeScalars.filter { !Self.invisible($0) }
        return seen.split(whereSeparator: \.properties.isWhitespace).map { String($0) }.joined(separator: " ")
    }

    private static func invisible(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.properties.generalCategory {
        case .format, .control: return true
        default: break
        }
        switch scalar.value {
        case 0x034F, 0x17B4...0x17B5, 0x180B...0x180F, 0xFE00...0xFE0F, 0x115F, 0x1160, 0x2800, 0x3164, 0xFFA0: return true
        default: return false
        }
    }
}
