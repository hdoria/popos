import Foundation
import os

/// Where the Core finds the app's words: the language is the app's to pick, and it changes with the
/// app open, so each text is looked up when it is said. Until the app says, the phone's.
public enum Words {
    private static let source = OSAllocatedUnfairLock<@Sendable () -> Bundle>(initialState: { .main })

    /// Asked for each text: the answer may change.
    public static func come(from bundle: @escaping @Sendable () -> Bundle) { source.withLock { $0 = bundle } }

    static var bundle: Bundle { source.withLock { $0 }() }
    /// How the language of those words writes a list. The app's are in a folder of each language.
    public static var locale: Locale {
        let bundle = bundle, folder = bundle.bundleURL
        return Locale(identifier: folder.pathExtension == "lproj" ? folder.deletingPathExtension().lastPathComponent : bundle.preferredLocalizations.first ?? "pt-BR")
    }
}
