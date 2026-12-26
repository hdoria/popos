import SwiftUI
import TucanoCore
import UIKit

/// The parts of "Integrações" this Tucano answers. With none, nothing leads to the screen.
@MainActor struct AdvancedSections {
    let github, telegram, jev: Bool

    init(_ store: Store) {
        github = store.serves("setGithubToken")
        telegram = store.serves("setTelegramToken", "unpairTelegram")
        jev = store.serves("setJevKey")
    }

    var any: Bool { github || telegram || jev }
}

/// The services the Tucano talks to: GitHub, Telegram, Jev.
struct AdvancedScreen: View {
    @Environment(Store.self) private var store
    @State private var token: (kind: String, value: String)?
    @State private var disconnecting: (kind: String, name: String)? // asked first

    var body: some View {
        list
            .confirmationDialog("Desconectar \(disconnecting?.name ?? "")?", isPresented: Binding(get: { disconnecting != nil }, set: { if !$0 { disconnecting = nil } }), titleVisibility: .visible, presenting: disconnecting) { d in
                Button("Desconectar", role: .destructive) { Task { await disconnect(d.kind) } }
            } message: { _ in Text("O token salvo é apagado. Pra conectar de novo, cole outro.") }
    }

    private var list: some View {
        let s = store.settings.raw
        let shown = AdvancedSections(store)
        return List {
            if shown.any { Section {
                if shown.github { row("GitHub", github(s), "github") }
                if shown.telegram { row("Telegram", telegram(s), "telegram") }
                if shown.telegram, case .object(let t)? = s["telegram"], let code = t["code"]?.plain {
                    Text("Pra parear, mande /start \(code) pro bot.").font(.caption).foregroundStyle(Theme.text2).textSelection(.enabled)
                }
                if shown.jev { row("Jev (TypeSafe)", s["jevKey"] == .bool(true) ? String(localized: "chave salva") : nil, "jev") }
            }
            .listRowBackground(Theme.panel) }
        }
        .scrollContentBackground(.hidden).background(Theme.bg)
        .tint(Theme.accent)
        .navigationTitle("Integrações")
        .sheet(isPresented: Binding(get: { token != nil }, set: { if !$0 { token = nil } })) { if let t = token { TokenSheet(kind: t.kind) } }
    }

    private func row(_ name: String, _ state: String?, _ kind: String) -> some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text(name).font(.subheadline.weight(.medium))
                Text(state ?? String(localized: "não conectado")).font(.caption).foregroundStyle(state == nil ? Theme.text3 : Theme.text2)
            }
            Spacer()
            Button(state == nil ? "Conectar" : "Trocar") { token = (kind, "") }.buttonStyle(.bordered).controlSize(.small)
        }
        .swipeActions(allowsFullSwipe: false) {
            if state != nil { Button("Desconectar", role: .destructive) { disconnecting = (kind, name) } }
        }
    }

    private func disconnect(_ kind: String) async {
        do {
            switch kind {
            case "github": try await store.request("setGithubToken", ["token": .null])
            case "telegram":
                try await store.request("unpairTelegram")
                try await store.request("setTelegramToken", ["token": .null])
            default: try await store.request("setJevKey", ["key": .null])
            }
        } catch { store.problem = String(localized: "Não consegui desconectar. \(error.localizedDescription)") }
    }

    private func github(_ s: [String: JSON]) -> String? {
        guard case .object(let o)? = s["github"] else { return nil }
        return o["user"]?.plain.map { "@\($0)" } ?? o["error"]?.plain
    }

    private func telegram(_ s: [String: JSON]) -> String? {
        guard case .object(let o)? = s["telegram"] else { return nil }
        return o["chat"]?.plain.map { String(localized: "com \($0)") } ?? o["bot"]?.plain.map { String(localized: "\($0), falta parear") }
    }
}

/// A token for GitHub, Telegram's bot or Jev: checked by the service before it's kept.
struct TokenSheet: View {
    let kind: String
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var value = ""
    @State private var error: String?
    @State private var busy = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    SecureField(kind == "telegram" ? "Token do bot (do @BotFather)" : kind == "github" ? "Token do GitHub" : "Chave da TypeSafe", text: $value).textInputAutocapitalization(.never).autocorrectionDisabled()
                } footer: { Text(help) }
                if let error { Text(error).foregroundStyle(Theme.danger) }
            }
            .scrollContentBackground(.hidden).background(Theme.bg)
            .navigationTitle(kind == "github" ? "GitHub" : kind == "telegram" ? "Telegram" : "Jev").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancelar") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button("Salvar") { Task { await save() } }.disabled(value.isEmpty || busy) }
            }
        }
        .tint(Theme.accent).presentationDetents([.medium])
    }

    private var help: String {
        switch kind {
        case "github": String(localized: "Com ele o Tucano faz push e abre PRs. Use um token com acesso aos repositórios que o time mexe.")
        case "telegram": String(localized: "Crie um bot com o @BotFather e cole o token. Depois mande /start com o código que aparece.")
        default: String(localized: "A chave da TypeSafe, pro Jev rotear e achar o que clicar.")
        }
    }

    private func save() async {
        busy = true
        defer { busy = false }
        do {
            switch kind {
            case "github": try await store.request("setGithubToken", ["token": .string(value)])
            case "telegram": try await store.request("setTelegramToken", ["token": .string(value)])
            default: try await store.request("setJevKey", ["key": .string(value)])
            }
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            dismiss()
        } catch { self.error = error.localizedDescription }
    }
}
