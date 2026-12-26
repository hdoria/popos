import SwiftUI
import TucanoCore
import UIKit

// What a routine can look up by itself (RoutineSources.tsx), read while it's on screen.

extension Store: SourcesServer {}

extension Store {
    /// A routine opens to be changed, or, for whoever can't, to say what it can look up.
    func opens(_ r: Routine) -> Bool { canEdit(r) || servesSources }
}

extension View {
    /// Reads them while the screen shows, and has VoiceOver say the answer. Goes on the screen: a row comes and goes.
    func routineSources(_ shelf: Binding<SourcesShelf?>, of routine: Routine?) -> some View { modifier(SourcesReader(shelf: shelf, routine: routine)) }
}

private struct SourcesReader: ViewModifier {
    @Binding var shelf: SourcesShelf?
    let routine: Routine?
    @Environment(Store.self) private var store

    private struct News: Equatable { let text: String; let failed: Bool }
    /// Nothing while it waits: only an answer is worth a word.
    private var news: News? {
        guard let shelf else { return nil }
        if shelf.failed { return News(text: String(localized: "Não consegui carregar esta parte."), failed: true) }
        return shelf.sources.map { News(text: $0.said(shared: shelf.shared).whole, failed: false) }
    }

    func body(content: Content) -> some View {
        content
            .onAppear { if shelf == nil, let routine { shelf = store.sourcesShelf(routine) } }
            .onChange(of: news) {
                guard let news else { return }
                announce(news.text, failed: news.failed)
            }
    }
}

/// The part of a routine's screen that says them. Not there when the server doesn't answer for them.
struct RoutineSourcesSection: View {
    let shelf: SourcesShelf?
    @Environment(Store.self) private var store

    var body: some View {
        if let shelf, store.servesSources {
            Section("Fontes") {
                if shelf.failed {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Não consegui carregar esta parte.").foregroundStyle(Theme.danger)
                        Button("Tentar de novo") { Task { await shelf.load() } }.buttonStyle(.bordered).controlSize(.small)
                    }
                } else if let said = shelf.sources?.said(shared: shelf.shared) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(said.text)
                        if let note = said.note { Text(note).font(.footnote).foregroundStyle(Theme.text2) }
                    }
                    .accessibilityElement(children: .combine)
                } else if store.phase == .offline {
                    Text("Sem conexão: tentando de novo").foregroundStyle(Theme.text2)
                } else {
                    Text("Carregando…").foregroundStyle(Theme.text2)
                }
            }
        }
    }
}

/// A routine, opened: its form for whoever may change it, or only what it can look up.
struct OpenRoutine: View {
    let routine: Routine
    @Environment(Store.self) private var store
    @State private var edits: Bool? // as it opened: a form isn't swapped for another screen under whoever is writing in it

    var body: some View {
        Group {
            if edits ?? store.canEdit(routine) { RoutineEditor(existing: routine) } else { RoutineSourcesSheet(routine: routine) }
        }
        .onAppear { if edits == nil { edits = store.canEdit(routine) } }
    }
}

/// For whoever sees a routine and can't change it: what it can look up, and nothing to save.
private struct RoutineSourcesSheet: View {
    let routine: Routine
    @Environment(\.dismiss) private var dismiss
    @State private var shelf: SourcesShelf?

    var body: some View {
        NavigationStack {
            Form { RoutineSourcesSection(shelf: shelf) }
                .scrollContentBackground(.hidden).background(Theme.bg)
                .navigationTitle(routine.name).navigationBarTitleDisplayMode(.inline)
                .routineSources($shelf, of: routine)
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Fechar") { dismiss() } } }
        }
        .tint(Theme.accent)
        .presentationDetents([.medium, .large])
    }
}

/// Says to a screen reader what just showed up on the screen.
func announce(_ said: String, failed: Bool = false) {
    var words = AttributedString(said)
    // A failure isn't left out because something else is being said.
    words.accessibilitySpeechAnnouncementPriority = failed ? .high : .default
    AccessibilityNotification.Announcement(words).post()
}
