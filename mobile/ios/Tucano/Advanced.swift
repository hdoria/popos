import SwiftUI
import TucanoCore
import UIKit
import UniformTypeIdentifiers

/// The parts of "Integrações" this Tucano answers. With none, nothing leads to the screen.
@MainActor struct AdvancedSections {
    let github, telegram, jev, export, team, agents: Bool

    init(_ store: Store) {
        github = store.serves("setGithubToken")
        telegram = store.serves("setTelegramToken", "unpairTelegram")
        jev = store.serves("setJevKey")
        export = store.serves("exportTeam")
        team = store.serves("importTeam")
        agents = store.serves("importAgents")
    }

    var integrations: Bool { github || telegram || jev }
    var files: Bool { export || team || agents }
    var any: Bool { integrations || files }
}

/// The services the Tucano talks to: GitHub, Telegram, Jev. Plus the team as a file.
struct AdvancedScreen: View {
    @Environment(Store.self) private var store
    @State private var token: (kind: String, value: String)?
    @State private var importing = false
    @State private var pendingImport: ImportPreview?
    private struct ImportPreview {
        let name: String
        let data: Data
        let zip: Bool
        let send: (Data) async throws -> String?
    }
    @State private var importingZip = false
    @State private var exported: URL?
    @State private var disconnecting: (kind: String, name: String)? // asked first

    var body: some View {
        list
            .alert("Confirmar importação", isPresented: Binding(get: { pendingImport != nil }, set: { if !$0 { pendingImport = nil } }), presenting: pendingImport) { item in
                Button("Importar") {
                    Task {
                        do { store.notice = try await item.send(item.data) ?? String(localized: "Importado") }
                        catch { store.problem = error.localizedDescription }
                    }
                }
                Button("Cancelar", role: .cancel) {}
            } message: { item in
                let size = ByteCountFormatter.string(fromByteCount: Int64(item.data.count), countStyle: .file)
                let preview = item.zip ? String(localized: "Os agentes do ZIP serão importados para este espaço.") : String(decoding: item.data.prefix(320), as: UTF8.self)
                Text(verbatim: [store.settings.workspaceName, store.server.name, item.name + " · " + size, preview].filter { !$0.isEmpty }.joined(separator: "\n\n"))
            }
            .confirmationDialog("Desconectar \(disconnecting?.name ?? "")?", isPresented: Binding(get: { disconnecting != nil }, set: { if !$0 { disconnecting = nil } }), titleVisibility: .visible, presenting: disconnecting) { d in
                Button("Desconectar", role: .destructive) { Task { await disconnect(d.kind) } }
            } message: { _ in Text("O token salvo é apagado. Pra conectar de novo, cole outro.") }
    }

    private var list: some View {
        let s = store.settings.raw
        let shown = AdvancedSections(store)
        return List {
            if shown.integrations { Section {
                if shown.github { row("GitHub", github(s), "github") }
                if shown.telegram { row("Telegram", telegram(s), "telegram") }
                if shown.telegram, case .object(let t)? = s["telegram"], let code = t["code"]?.plain {
                    Text("Pra parear, mande /start \(code) pro bot.").font(.caption).foregroundStyle(Theme.text2).textSelection(.enabled)
                }
                if shown.jev { row("Jev (TypeSafe)", s["jevKey"] == .bool(true) ? String(localized: "chave salva") : nil, "jev") }
            }
            .listRowBackground(Theme.panel) }

            if shown.files { Section {
                if shown.export { Button("Exportar o time", systemImage: "square.and.arrow.up") { Task { await export() } } }
                if shown.team { Button("Importar um time (Markdown)", systemImage: "square.and.arrow.down") { importing = true } }
                if shown.agents { Button("Importar agentes de outro app (.zip)", systemImage: "doc.zipper") { importingZip = true } }
            } header: { Text("Time") }
            .listRowBackground(Theme.panel) }
        }
        .scrollContentBackground(.hidden).background(Theme.bg)
        .tint(Theme.accent)
        .navigationTitle("Integrações")
        .sheet(isPresented: Binding(get: { token != nil }, set: { if !$0 { token = nil } })) { if let t = token { TokenSheet(kind: t.kind) } }
        .sheet(item: $exported) { ShareSheet(items: [$0]).presentationDetents([.medium, .large]) }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.plainText, UTType(filenameExtension: "md") ?? .plainText]) { r in
            Task { await load(r) { data in try await store.request("importTeam", ["text": .string(String(decoding: data, as: UTF8.self))])?.plain } }
        }
        .fileImporter(isPresented: $importingZip, allowedContentTypes: [.zip]) { r in
            Task { await load(r, zip: true) { data in try await store.request("importAgents", ["data": .string(data.base64EncodedString())])?.plain } }
        }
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

    private func export() async {
        do {
            let text = try await store.request("exportTeam")?.plain ?? ""
            let file = FileManager.default.temporaryDirectory.appendingPathComponent(String(localized: "time-tucano.md", comment: "file name of the exported team"))
            try text.write(to: file, atomically: true, encoding: .utf8)
            exported = file
        } catch { store.problem = error.localizedDescription }
    }

    private func load(_ r: Result<URL, Error>, zip: Bool = false, _ send: @escaping (Data) async throws -> String?) async {
        guard case .success(let url) = r else { return }
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        guard let data = try? Data(contentsOf: url) else { store.problem = String(localized: "Não consegui ler o arquivo."); return }
        pendingImport = ImportPreview(name: url.lastPathComponent, data: data, zip: zip, send: send)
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

/// The server's own Claude Code and Codex skills, to link: the agents read them from there.
struct LocalSkillsSheet: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var list: [LocalSkill]?
    @State private var linking: String?
    @State private var error: String? // shown here: the app's alert can't come over a sheet
    var body: some View {
        NavigationStack {
            List {
                if let error { Section { Text(error).foregroundStyle(Theme.danger) }.listRowBackground(Theme.panel) }
                ForEach(list ?? []) { s in
                let linked = store.skills.contains { $0.source == s.source }
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(s.name).font(.subheadline.weight(.semibold).monospaced())
                        Text(s.description ?? "").font(.caption).foregroundStyle(Theme.text2).lineLimit(2)
                        Text(s.origin ?? "").font(.caption2).foregroundStyle(Theme.text3)
                    }
                    Spacer()
                    if linked { Image(systemName: "checkmark").foregroundStyle(Theme.good) }
                    else if linking == s.source { ProgressView() }
                    else { Button("Ligar") { Task { await link(s) } }.buttonStyle(.bordered).controlSize(.small).disabled(linking != nil) }
                }
                .listRowBackground(Theme.panel)
                }
            }
            .overlay { if list == nil && error == nil { ProgressView() } else if list?.isEmpty == true { ContentUnavailableView("Nenhuma skill no servidor", systemImage: "wand.and.stars") } }
            .scrollContentBackground(.hidden).background(Theme.bg)
            .navigationTitle("Do Claude Code e Codex").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Pronto") { dismiss() } } }
            .task { await load() }
            .refreshable { await load() }
        }
        .tint(Theme.accent)
    }

    private func load() async {
        do { list = try await store.request("localSkills", as: [LocalSkill].self); error = nil } catch { self.error = error.localizedDescription }
    }

    private func link(_ s: LocalSkill) async {
        linking = s.source
        defer { linking = nil }
        do { try await store.request("linkSkill", ["source": .string(s.source), "agents": .array([])]); error = nil }
        catch { self.error = String(localized: "Não consegui ligar \(s.name). \(error.localizedDescription)") }
    }
}

/// The MCP servers set up in the server's Claude Code, Codex or OpenCode, to bring in as connectors.
struct HarnessMcpsSheet: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var list: [HarnessMcp]?
    @State private var bringing: String?
    @State private var error: String? // shown here: the app's alert can't come over a sheet
    var body: some View {
        NavigationStack {
            List {
                if let error { Section { Text(error).foregroundStyle(Theme.danger) }.listRowBackground(Theme.panel) }
                ForEach(list ?? []) { m in
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(m.name).font(.subheadline.weight(.semibold))
                        Text(m.address ?? "").font(.caption.monospaced()).foregroundStyle(Theme.text3).lineLimit(1)
                        if let miss = m.missing, !miss.isEmpty { Text("Precisa de: \(miss.joined(separator: ", "))").font(.caption2).foregroundStyle(Theme.warn) }
                    }
                    Spacer()
                    if m.added == true { Image(systemName: "checkmark").foregroundStyle(Theme.good) }
                    else if bringing == m.key { ProgressView() }
                    else { Button("Trazer") { Task { await bring(m) } }.buttonStyle(.bordered).controlSize(.small).disabled(bringing != nil) }
                }
                .listRowBackground(Theme.panel)
                }
            }
            .overlay { if list == nil && error == nil { ProgressView() } else if list?.isEmpty == true { ContentUnavailableView("Nada configurado no servidor", systemImage: "puzzlepiece.extension") } }
            .scrollContentBackground(.hidden).background(Theme.bg)
            .navigationTitle("Do Claude Code e Codex").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Pronto") { dismiss() } } }
            .task { await load() }
            .refreshable { await load() }
        }
        .tint(Theme.accent)
    }

    private func load() async {
        do { list = try await store.request("harnessMcps", as: [HarnessMcp].self); error = nil } catch { self.error = error.localizedDescription }
    }

    private func bring(_ m: HarnessMcp) async {
        bringing = m.key
        defer { bringing = nil }
        do {
            try await store.request("importHarnessMcp", ["key": .string(m.key)])
            error = nil
            await load()
        } catch { self.error = String(localized: "Não consegui trazer \(m.name). \(error.localizedDescription)") }
    }
}
