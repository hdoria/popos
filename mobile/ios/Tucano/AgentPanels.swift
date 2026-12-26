import SwiftUI
import TucanoCore

/// A conversation's (or a thread's) summary: what the agents remember of the older part. Edit it, or have it redone now.
struct SummarySheet: View {
    let conversationId: String
    var threadRoot: Message? = nil
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var original = ""
    @State private var busy = false
    @State private var summarizing = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Ainda não tem resumo", text: $text, axis: .vertical).lineLimit(6...20)
                } footer: { Text("É o que os agentes lembram da parte mais antiga da conversa. Corrigir aqui muda o que eles sabem.") }
                Section {
                    Button { Task { await summarize() } } label: {
                        HStack {
                            Label("Resumir agora", systemImage: "sparkles")
                            if summarizing { Spacer(); ProgressView() }
                        }
                    }
                    .disabled(busy || summarizing)
                }
                if let error { Section { Text(error).foregroundStyle(Theme.danger) } }
            }
            .scrollContentBackground(.hidden).background(Theme.bg)
            .navigationTitle(threadRoot == nil ? "Resumo da conversa" : "Resumo da thread").navigationBarTitleDisplayMode(.inline)
            .discardGuard(dirty: text != original, busy: busy || summarizing)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    SavingButton("Salvar", busy: busy, disabled: summarizing) { Task { await save() } }
                }
            }
        }
        .tint(Theme.accent)
        .onAppear {
            original = threadRoot.map { store.messageById($0.id)?.threadSummary ?? $0.threadSummary ?? "" } ?? store.conversation(conversationId)?.summary ?? ""
            text = original
        }
    }

    /// Closes once the server kept it; a refusal or no connection shows here, with the text still typed.
    private func save() async {
        busy = true
        defer { busy = false }
        error = nil
        do {
            if let r = threadRoot { try await store.request("editThreadSummary", ["rootId": .string(r.id), "text": .string(text)]) }
            else { try await store.request("editSummary", ["conversationId": .string(conversationId), "text": .string(text)]) }
            dismiss()
        } catch { self.error = String(localized: "Não consegui salvar. \(error.localizedDescription)") }
    }

    private func summarize() async {
        summarizing = true
        defer { summarizing = false }
        error = nil
        do {
            if let r = threadRoot { try await store.request("summarizeThreadNow", ["rootId": .string(r.id)]) }
            else { try await store.request("summarizeNow", ["conversationId": .string(conversationId)]) }
            store.notice = String(localized: "Resumindo… o novo resumo aparece aqui")
            dismiss()
        } catch { self.error = String(localized: "Não consegui resumir. \(error.localizedDescription)") }
    }
}
