import Observation
import SwiftUI
import TucanoCore
import os

/// The language the app speaks: the account's on the Tucano that is open, and the phone's out of
/// it. A screen that says something is drawn again when it changes.
final class Spoken: Observable, Sendable {
    static let shared = Spoken()

    private struct Voice {
        var server: UUID? // whose account chose it
        var language: AppLanguage?
        var words: Bundle?
    }
    private let registrar = ObservationRegistrar()
    private let voice = OSAllocatedUnfairLock(uncheckedState: Voice())

    var language: AppLanguage? {
        registrar.access(self, keyPath: \.language)
        return voice.withLockUnchecked { $0.language }
    }
    /// Where the app's words are.
    var words: Bundle {
        registrar.access(self, keyPath: \.language)
        return voice.withLockUnchecked { $0.words } ?? .main
    }
    var isEnglish: Bool { language.map { $0 == .en } ?? (Bundle.main.preferredLocalizations.first?.hasPrefix("en") == true) }
    /// For the words SwiftUI looks up by itself.
    var locale: Locale {
        guard let language, Locale.current.language.languageCode?.identifier != language.rawValue else { return .current }
        return Locale(identifier: language == .pt ? "pt_BR" : "en_US")
    }

    private func speak(_ language: AppLanguage?, _ server: UUID?) {
        let words = language.flatMap { Bundle.main.path(forResource: $0 == .pt ? "pt-BR" : "en", ofType: "lproj") }.flatMap(Bundle.init(path:))
        guard language != voice.withLockUnchecked({ $0.language }) else { return voice.withLockUnchecked { $0.server = server } }
        registrar.withMutation(of: self, keyPath: \.language) {
            voice.withLockUnchecked { $0 = Voice(server: server, language: language, words: words) }
        }
    }

    /// The account's language, kept for this phone's next start (Offline.erase forgets it).
    func follow(_ language: AppLanguage?, on server: UUID) {
        UserDefaults.standard.set(language?.rawValue, forKey: Self.key(server))
        speak(language, server)
    }
    /// The one it had when this phone last saw it, until the server says.
    func remember(_ server: UUID) {
        speak(UserDefaults.standard.string(forKey: Self.key(server)).flatMap(AppLanguage.init(rawValue:)), server)
    }
    /// Out of that Tucano, the phone's again, unless another one already opened.
    func leave(_ server: UUID) {
        if voice.withLockUnchecked({ $0.server }) == server { speak(nil, nil) }
    }
    static func key(_ server: UUID) -> String { "language-" + server.uuidString }
}

extension String {
    /// The app's words, in the language it speaks: what `String(localized:)` finds anywhere in the app.
    init(localized key: String.LocalizationValue) { self.init(localized: key, bundle: Spoken.shared.words) }
}
