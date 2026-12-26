import SwiftUI
import TucanoCore

/// A conversation's (or a thread's) summary: what the agents remember of the older part. Edit it, or have it redone now.
struct SummarySheet: View {
    let conversationId: String
    var threadRoot: Message? = nil
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var open: OpenSummary?
    @State private var busy = false
    @State private var summarizing = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField(open == nil && error == nil ? "Carregando…" : "Ainda não tem resumo", text: $text, axis: .vertical).lineLimit(6...20).disabled(!canEdit)
                } footer: {
                    if open != nil && !canEdit { Text("Só quem pode editar o canal pode alterar o resumo.") }
                    else { Text("É o que os agentes lembram da parte mais antiga da conversa. Corrigir aqui muda o que eles sabem.") }
                }
                Section {
                    Button { Task { await summarize() } } label: {
                        HStack {
                            Label("Resumir agora", systemImage: "sparkles")
                            if summarizing { Spacer(); ProgressView() }
                        }
                    }
                    .disabled(!canEdit || busy || summarizing)
                }
                if let error { Section { Text(error).foregroundStyle(Theme.danger) } }
            }
            .scrollContentBackground(.hidden).background(Theme.bg)
            .navigationTitle(threadRoot == nil ? "Resumo da conversa" : "Resumo da thread").navigationBarTitleDisplayMode(.inline)
            .discardGuard(dirty: open.map { $0.text != text } ?? false, busy: busy || summarizing)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    SavingButton("Salvar", busy: busy, disabled: !canEdit || summarizing) { Task { await save() } }
                }
            }
        }
        .tint(Theme.accent)
        // As it is now: a channel's isn't in the conversation, and a change goes with the one it was made on.
        .task {
            guard open == nil else { return }
            do {
                let now = try await store.openSummary(conversationId, root: threadRoot)
                text = now.text
                open = now
            } catch { self.error = String(localized: "Não consegui carregar o resumo. \(error.localizedDescription)") }
        }
    }

    private var canEdit: Bool { open?.canEdit == true }

    /// Closes once the server kept it; a refusal or no connection shows here, with the text still typed.
    private func save() async {
        guard let open, !busy, !summarizing else { return }
        busy = true
        defer { busy = false }
        error = nil
        do {
            try await store.saveSummary(open, text)
            dismiss()
        } catch { self.error = String(localized: "Não consegui salvar. \(error.localizedDescription)") }
    }

    private func summarize() async {
        guard let open, !busy, !summarizing else { return }
        summarizing = true
        defer { summarizing = false }
        error = nil
        do {
            try await store.redoSummary(open)
            store.notice = String(localized: "Resumindo… o novo resumo aparece aqui")
            dismiss()
        } catch { self.error = String(localized: "Não consegui resumir. \(error.localizedDescription)") }
    }
}
