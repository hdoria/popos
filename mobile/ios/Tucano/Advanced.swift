import SwiftUI
import TucanoCore
import UIKit

/// The parts of "Contas e integrações" this Tucano answers. With none, nothing leads to the screen.
@MainActor struct AdvancedSections {
    let ai, accounts, github, telegram, jev: Bool

    init(_ store: Store) {
        ai = store.serves("refreshEngines", "installEngine", "loginEngine", "testEngine")
        accounts = store.serves("addAccount", "loginAccount", "removeAccount")
        github = store.serves("setGithubToken")
        telegram = store.serves("setTelegramToken", "unpairTelegram")
        jev = store.serves("setJevKey")
    }

    var integrations: Bool { github || telegram || jev }
    var any: Bool { ai || accounts || integrations }
}

/// What the agents run on (Claude Code, Codex…), their logins, and the services the Tucano talks to:
/// GitHub, Telegram, Jev.
struct AdvancedScreen: View {
    @Environment(Store.self) private var store
    @State private var command: String? // a command to run on the server, shown to copy
    @State private var signingIn: LoginScreen? // a sign-in in the server's own terminal, shown here
    @State private var testing: String?
    @State private var tested: [String: String] = [:]
    @State private var addingAccount = false
    @State private var token: (kind: String, value: String)?
    @State private var removingAccount: Account? // asked first
    @State private var disconnecting: (kind: String, name: String)? // asked first

    private let names = ["claude": "Claude Code", "codex": "Codex", "opencode": "OpenCode", "pi": "Pi", "gemini": "Gemini", "cursor": "Cursor", "grok": "Grok", "antigravity": "Antigravity CLI", "cline": "Cline CLI", "hermes": "Hermes", "dsh": "DeepSeek Harness", "endpoint": String(localized: "Endpoint próprio")]
    private let testModel = ["claude": "sonnet", "codex": "gpt-5.6-luna"]

    var body: some View {
        list
            .confirmationDialog("Remover a conta \(removingAccount?.name ?? "")?", isPresented: Binding(get: { removingAccount != nil }, set: { if !$0 { removingAccount = nil } }), titleVisibility: .visible, presenting: removingAccount) { a in
                Button("Remover", role: .destructive) { Task { await store.perform("removeAccount", ["id": .string(a.id)], failed: String(localized: "Não consegui remover.")) } }
            } message: { _ in Text("Os agentes que usam essa conta voltam pra conta principal.") }
            .confirmationDialog("Desconectar \(disconnecting?.name ?? "")?", isPresented: Binding(get: { disconnecting != nil }, set: { if !$0 { disconnecting = nil } }), titleVisibility: .visible, presenting: disconnecting) { d in
                Button("Desconectar", role: .destructive) { Task { await disconnect(d.kind) } }
            } message: { _ in Text("O token salvo é apagado. Pra conectar de novo, cole outro.") }
    }

    private var list: some View {
        let s = store.settings.raw
        let shown = AdvancedSections(store)
        return List {
            if s["managedLlm"] == .bool(true) {
                Section("Inteligência artificial") {
                    Label("A IA já vem com este Tucano: sem login, sem chave e nada pra instalar.", systemImage: "sparkles").font(.subheadline)
                }
                .listRowBackground(Theme.panel)
            } else {
            if shown.ai { Section {
                ForEach(engines(s), id: \.0) { id, e in
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text(names[id] ?? id).font(.body.weight(.semibold))
                            Spacer()
                            // An endpoint is set up, not installed (an address and a key, in Settings on the computer or in the browser).
                            Pill(text: e.installed != true ? (id == "endpoint" ? String(localized: "não configurado") : String(localized: "não instalado")) : e.loggedIn == true ? String(localized: "conectado") : String(localized: "sem login"), color: e.installed == true && e.loggedIn == true ? Theme.good : Theme.warn)
                        }
                        if let a = e.account { Text(a).font(.caption).foregroundStyle(Theme.text2) }
                        if let w = e.warning { Text(w).font(.caption).foregroundStyle(Theme.warn) }
                        if let v = e.version { Text("versão \(v)").font(.caption2).foregroundStyle(Theme.text3) }
                        if let t = tested[id] { Text(t).font(.caption).foregroundStyle(Theme.text2) }
                        if id == "endpoint" && e.loggedIn != true {
                            Text("OpenRouter, OmniRoute, Ollama… sem instalar nada. Configure em Configurações › Modelos, no computador ou no navegador.").font(.caption).foregroundStyle(Theme.text3)
                        }
                        HStack {
                            if id == "endpoint" { EmptyView() }
                            else if e.installed != true { Button("Instalar") { Task { await run("installEngine", id) } } }
                            else if e.loggedIn != true { Button("Entrar") { Task { await run("loginEngine", id) } } }
                            if e.installed == true, let m = testModel[id] {
                                Button(testing == id ? "Testando…" : "Testar") { Task { await test(id, m) } }.disabled(testing != nil)
                            }
                        }
                        .buttonStyle(.bordered).controlSize(.small)
                    }
                    .padding(.vertical, 4)
                }
                Button("Verificar de novo", systemImage: "arrow.clockwise") { Task { await store.perform("refreshEngines", failed: String(localized: "Não consegui verificar.")) } }
            } header: { Text("Onde os agentes rodam") }
            .listRowBackground(Theme.panel) }

            if shown.accounts { Section {
                ForEach(accounts(s), id: \.id) { a in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(a.name).font(.subheadline.weight(.medium))
                            Text("\(names[a.engine] ?? a.engine) · \(a.loggedIn == true ? (a.detail ?? String(localized: "conectada")) : String(localized: "sem login"))").font(.caption).foregroundStyle(Theme.text3)
                        }
                        Spacer()
                        if a.loggedIn != true { Button("Entrar") { Task { await login(a) } }.buttonStyle(.bordered).controlSize(.small) }
                    }
                    .swipeActions(allowsFullSwipe: false) { Button("Remover", role: .destructive) { removingAccount = a } }
                }
                Button("Adicionar conta", systemImage: "plus") { addingAccount = true }
            } header: { Text("Contas") } footer: { Text("Outro login do Claude Code ou do Codex (o do trabalho, por exemplo), pra um agente usar.") }
            .listRowBackground(Theme.panel) }
            }

            if shown.integrations { Section("Integrações") {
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
        .navigationTitle("Contas e integrações")
        .alert("Rode no servidor", isPresented: Binding(get: { command != nil }, set: { if !$0 { command = nil } })) {
            Button("Copiar comando") { UIPasteboard.general.string = command }
            Button("OK", role: .cancel) {}
        } message: { Text("O servidor não tem tela: rode este comando no terminal dele (ssh) e volte aqui.\n\n\(command ?? "")") }
        .sheet(isPresented: $addingAccount) { AddAccountSheet() }
        .sheet(item: $signingIn) { LoginSheet(screen: $0, name: names[$0.engine] ?? $0.engine).interactiveDismissDisabled($0.state == "running") }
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

    private func engines(_ s: [String: JSON]) -> [(String, EngineStatus)] {
        guard case .object(let o)? = s["engines"] else { return [] }
        let order = ["claude", "codex", "opencode", "pi", "gemini", "cursor", "grok"]
        return o.compactMap { k, v in (try? v.decode(EngineStatus.self)).map { (k, $0) } }.sorted { (order.firstIndex(of: $0.0) ?? 9) < (order.firstIndex(of: $1.0) ?? 9) }
    }

    private func accounts(_ s: [String: JSON]) -> [Account] { (s["accounts"].flatMap { try? $0.decode([Account].self) }) ?? [] }

    private func run(_ method: String, _ engine: String) async {
        do {
            // screen: on a server, the sign-in runs in its own terminal and shows here (LoginSheet).
            let params: [String: JSON] = method == "loginEngine" ? ["engine": .string(engine), "screen": .bool(true)] : ["engine": .string(engine)]
            guard case .object(let o)? = try await store.request(method, params) else { return }
            if let s = try? o["screen"]?.decode(LoginScreen.self) { signingIn = s; return }
            if o["opened"] != .bool(true) { command = o["command"]?.plain }
        } catch { store.problem = error.localizedDescription }
    }

    private func login(_ a: Account) async {
        do {
            guard case .object(let o)? = try await store.request("loginAccount", ["id": .string(a.id), "screen": .bool(true)]) else { return }
            if let s = try? o["screen"]?.decode(LoginScreen.self) { signingIn = s; return }
            if o["opened"] != .bool(true) { command = o["command"]?.plain }
        } catch { store.problem = error.localizedDescription }
    }

    private func test(_ id: String, _ model: String) async {
        testing = id
        defer { testing = nil }
        do {
            guard case .object(let o)? = try await store.request("testEngine", ["model": .string(model)]) else { return }
            let message = o["message"]?.plain ?? ""
            tested[id] = o["ok"] == .bool(true) ? String(localized: "Funcionou: \(message)") : String(localized: "Falhou: \(message)")
        } catch { tested[id] = error.localizedDescription }
    }
}

struct AddAccountSheet: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var engine = "claude"
    @State private var name = ""
    @State private var busy = false
    @State private var error: String?
    var body: some View {
        NavigationStack {
            Form {
                Picker("De", selection: $engine) { Text("Claude Code").tag("claude"); Text("Codex").tag("codex") }
                TextField("Nome (ex.: Trabalho)", text: $name)
                if let error { Text(error).foregroundStyle(Theme.danger) }
            }
            .scrollContentBackground(.hidden).background(Theme.bg)
            .navigationTitle("Nova conta").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancelar") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    SavingButton("Adicionar", busy: busy, disabled: name.trimmingCharacters(in: .whitespaces).isEmpty) { Task { await add() } }
                }
            }
            .interactiveDismissDisabled(busy)
        }
        .tint(Theme.accent).presentationDetents([.medium])
    }

    /// Closes once the server added it; a refusal or no connection shows here.
    private func add() async {
        busy = true
        defer { busy = false }
        error = nil
        do {
            try await store.request("addAccount", ["engine": .string(engine), "name": .string(name)])
            dismiss()
        } catch { self.error = String(localized: "Não consegui adicionar. \(error.localizedDescription)") }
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
