import SwiftUI
import TucanoCore

extension View {
    /// Tells `standing` what this is in a list with, so a tap meant for the one that was in its place decides nothing.
    func stands(_ standing: Binding<Standing>, among: String) -> some View {
        onChange(of: among, initial: true) { standing.wrappedValue.seen(among, at: ProcessInfo.processInfo.systemUptime) }
    }
}

extension Standing {
    /// Whether a tap now was meant for what is on screen.
    var takes: Bool { takes(at: ProcessInfo.processInfo.systemUptime) }
}
