import SwiftUI
import TucanoCore
import UIKit
import UniformTypeIdentifiers

// Taking agents out in a file and bringing them in from one, as the page does it
// (src/renderer/src/components/AgentTransfer.tsx). The rules are in TucanoCore's AgentTransfer.swift.

extension Store: TransferLine {
    /// May take agents out in a file, and bring them in from one: who manages them, as the page has it.
    var exportsAgents: Bool { agentAccess.manage && serves("exportAgents") }
    var importsAgents: Bool { agentAccess.manage && serves("previewAgentFile", "importAgentFile") }
}

extension View {
    /// Signed out, or no longer allowed, the sheet goes at once, with all it held.
    fileprivate func leaves(_ store: Store, allowed: Bool, _ close: @escaping () -> Void) -> some View {
        onChange(of: store.phase == .signedOut || !allowed, initial: true) { if $1 { close() } }
    }
}

/// What went wrong, in the server's words or the app's: never the file's.
private func words(_ e: any Error) -> String {
    switch e {
    case let r as Refusal: r.why
    case FileProblem.long: String(localized: "É texto demais para um arquivo só. Use menos agentes.")
    case FileProblem.unread: String(localized: "Não consegui ler o arquivo.")
    default: String(localized: "Resposta inesperada do servidor.")
    }
}

/// Choosing the agents, reading what goes in the file, and sharing it.
struct AgentExport: View {
    let store: Store
    @Environment(\.dismiss) private var dismiss
    @State private var desk: ExportDesk
    @State private var error: String?
    @State private var shared: URL?
    /// The last one shared: `shared` is empty by the time the share sheet has closed.
    @State private var out: URL?

    init(store: Store, agent: Agent) {
        self.store = store
        _desk = State(initialValue: ExportDesk(store, first: agent.id))
    }

    var body: some View {
        NavigationStack {
            Form {
                if store.exportsAgents {
                    if let file = desk.file { written(file) } else { choice }
                }
            }
            .scrollContentBackground(.hidden).background(Theme.bg)
            .navigationTitle("Exportar agentes").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancelar") { dismiss() } } }
        }
        .tint(Theme.accent)
        .presentationDetents([.large])
        .onChange(of: desk.file == nil) { if let file = desk.file { announce(brings(file)) } }
        .onChange(of: desk.blocked) { if $1 == .many { announce(tooMany) } }
        .sheet(item: $shared, onDismiss: { if let out { Task { await ExportFile.erase(out, after: ExportFile.grace) } } }) { ShareSheet(items: [$0]).presentationDetents([.medium, .large]) }
        .leaves(store, allowed: store.exportsAgents) {
            desk.close()
            shared = nil
            ExportFile.erase()
            dismiss()
        }
    }

    @ViewBuilder private var choice: some View {
        Section {
            Text("Gere um arquivo para usar em outra instalação.")
            Text("Vai no arquivo: nome, identificador, papel, aparência, esforço, instruções e as skills que cada um usa.").font(.footnote).foregroundStyle(Theme.text2)
            Text("Nunca vai: conversas, memórias, documentos, acessos, conexões, canais, rotinas e modelos de IA.").font(.footnote).foregroundStyle(Theme.text2)
        }
        if let error { Section { Text(verbatim: error).foregroundStyle(Theme.danger) } }
        Section {
            ForEach(desk.choices) { a in
                Toggle(isOn: Binding(get: { desk.has(a.id) }, set: { if $0 != desk.has(a.id) { desk.toggle(a.id) } })) { Text(verbatim: oneLine(a.name)) }
            }
        } header: { Text("Agentes para exportar") } footer: {
            if desk.blocked == .many { Text(verbatim: tooMany) }
        }
        Section {
            Button(desk.preparing ? "Preparando o arquivo…" : "Preparar o arquivo") { prepare() }.disabled(desk.preparing || desk.blocked != nil)
        }
    }

    /// The file as the server wrote it, to be read before it leaves the phone.
    @ViewBuilder private func written(_ file: AgentFile) -> some View {
        Section {
            Text(verbatim: brings(file)).font(.system(size: 16, weight: .semibold))
            Text("Releia as instruções e as skills antes de compartilhar o arquivo. Elas foram escritas por pessoas e podem ter nomes, preços ou contatos.").font(.footnote).foregroundStyle(Theme.text2)
        }
        if !file.findings.isEmpty {
            Section {
                ForEach(Array(file.findings.enumerated()), id: \.offset) { _, f in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(verbatim: [findingName(f.kind), oneLine(f.place)].joined(separator: " · ")).font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.text2)
                        Quoted(text: f.text, title: findingName(f.kind))
                    }
                }
            } header: { Text("Veja estes pontos primeiro") } footer: {
                if file.more { Text("A lista para em \(file.findings.count) e pode haver mais: leia abaixo tudo o que está no arquivo.") }
            }
        }
        Section { Quoted(text: file.text, title: file.name) } header: { Text("Tudo o que está no arquivo") }
        Section {
            Button("Compartilhar", systemImage: "square.and.arrow.up") { share(file) }.disabled(shared != nil)
            Button("Voltar") { desk.back() }
        }
    }

    private var tooMany: String { String(localized: "Um arquivo leva até \(AgentFileLimits.agents) agentes.") }

    private func brings(_ file: AgentFile) -> String {
        let agents = String(localized: "\(file.agents.count) agentes")
        let skills = file.skills.isEmpty ? String(localized: "nenhuma skill") : String(localized: "\(file.skills.count) skills")
        return String(localized: "O arquivo tem \(agents) e \(skills).")
    }

    private func prepare() {
        error = nil
        Task { do { try await desk.prepare() } catch { wrong(error) } }
    }

    private func wrong(_ e: any Error) {
        let why = words(e)
        error = why
        announce(why, failed: true)
    }

    private func share(_ file: AgentFile) {
        guard shared == nil else { return }
        do {
            let made = try ExportFile.write(file.name, file.text)
            (out, shared) = (made, made)
        } catch { store.problem = String(localized: "Não consegui gerar o arquivo neste aparelho.") }
    }

    private func findingName(_ kind: String) -> String {
        switch kind {
        case "secret": String(localized: "Senha ou chave")
        case "email": String(localized: "E-mail")
        case "number": String(localized: "Telefone ou documento")
        case "link": String(localized: "Endereço")
        case "person": String(localized: "Nome de pessoa")
        default: oneLine(kind)
        }
    }
}

/// Picking a file, reading what it brings, and only then bringing it in.
struct AgentImport: View {
    let store: Store
    @Environment(\.dismiss) private var dismiss
    @State private var desk: ImportDesk
    @State private var picking = false
    @State private var error: String?

    init(store: Store) {
        self.store = store
        _desk = State(initialValue: ImportDesk(store))
    }

    var body: some View {
        NavigationStack {
            Form { if store.importsAgents { form } }
                .scrollContentBackground(.hidden).background(Theme.bg)
                .navigationTitle("Importar agentes").navigationBarTitleDisplayMode(.inline)
                .discardGuard(dirty: false, busy: desk.sending)
        }
        .tint(Theme.accent)
        .presentationDetents([.large])
        .fileImporter(isPresented: $picking, allowedContentTypes: [.json, .plainText, UTType(filenameExtension: "md") ?? .plainText]) { picked in
            switch picked {
            case .success(let url): run { try await desk.pick(size: nil) { try PickedFile.read(url) } }
            case .failure: wrong(FileProblem.unread)
            }
        }
        .onChange(of: store.agents) { desk.look() }
        .onChange(of: desk.unsure && !desk.sending) { if $1 { announce([inDoubt, desk.repeats ? askAgain : lookAgain].joined(separator: " ")) } }
        .onChange(of: desk.done) { if let done = $1 { came(done) } }
        .leaves(store, allowed: store.importsAgents) {
            desk.close()
            picking = false
            dismiss()
        }
    }

    @ViewBuilder private var form: some View {
        Section {
            Text("Nada foi salvo ainda. Um arquivo pode vir de qualquer pessoa: leia o que cada agente recebe como instrução antes de importar.")
            Text("Os agentes entram em teste e sem nenhum acesso. Até você liberar, só quem gerencia agentes os vê, e eles não leem as pastas e skills abertas a todos os agentes.").font(.footnote).foregroundStyle(Theme.text2)
            Button(desk.reading ? "Lendo o arquivo…" : desk.preview == nil ? "Escolher um arquivo" : "Escolher outro arquivo", systemImage: "doc") { picking = true }.disabled(desk.sending)
        }
        if let error { Section { Text(verbatim: error).foregroundStyle(Theme.danger) } }
        if let preview = desk.preview {
            ForEach(preview.agents, id: \.handle) { a in Section { coming(a) } }
            ForEach(Array(preview.skills.enumerated()), id: \.element.name) { i, s in
                Section { coming(s) } header: { if i == 0 { Text("Skills") } }
            }
            if !preview.left.isEmpty {
                Section { ForEach(preview.left, id: \.self) { Text(verbatim: leftName($0)) } } header: { Text("Está no arquivo e não entra") }
            }
            if desk.unsure && !desk.sending {
                Section {
                    Text(verbatim: inDoubt).font(.system(size: 15, weight: .semibold))
                    Text(verbatim: desk.repeats ? askAgain : lookAgain).font(.footnote).foregroundStyle(Theme.text2)
                    if desk.repeats {
                        Button("Tentar de novo") { run { try await desk.confirm() } }.disabled(desk.reading)
                    } else {
                        Button("Conferir de novo") { run { try await desk.recheck() } }.disabled(desk.reading)
                    }
                }
            } else {
                Section {
                    Button { run { try await desk.confirm() } } label: {
                        if desk.sending { Text("Importando…") } else { Text("Importar \(preview.agents.count) agentes") }
                    }
                    .fontWeight(.semibold).disabled(desk.sending || desk.reading)
                }
            }
        }
    }

    @ViewBuilder private func coming(_ a: FileAgent) -> some View {
        AgentFace(agent: a.face, size: 48)
        Said(label: "Nome", text: a.name)
        Said(label: "Identificador", text: "@" + a.handle)
        if !a.role.isEmpty { Said(label: "Papel", text: a.role) }
        if let was = a.was { Text(verbatim: String(localized: "\"\(oneLine(was))\" ou o identificador dele já está em uso aqui, então entra com este nome e identificador.")).font(.footnote) }
        Said(label: "Esforço de raciocínio", text: AgentEditor.effortName(a.effort))
        if !a.skills.isEmpty { Said(label: "Skills", text: a.skills.joined(separator: ", ")) }
        Labeled("Instruções") {
            if a.instructions.unicodeScalars.allSatisfy(\.properties.isWhitespace) { Text("Sem instruções.").foregroundStyle(Theme.text2) } else { Quoted(text: a.instructions, title: a.name) }
        }
    }

    @ViewBuilder private func coming(_ s: FileSkill) -> some View {
        Said(label: "Nome", text: s.name)
        if let was = s.was { Text(verbatim: String(localized: "\"\(oneLine(was))\" já está em uso aqui, então entra com este nome.")).font(.footnote) }
        Labeled("Descrição") { Quoted(text: s.about, title: s.name) }
        Labeled("Conteúdo") { Quoted(text: s.body, title: s.name) }
    }

    private func leftName(_ what: String) -> String {
        switch what {
        case "access": String(localized: "Acessos")
        case "models": String(localized: "Modelos de IA")
        case "routines": String(localized: "Rotinas")
        case "channels": String(localized: "Canais")
        case "structure": String(localized: "Áreas e a quem cada agente responde")
        case "skills": String(localized: "Skills, que só o proprietário ou um administrador adiciona")
        default: oneLine(what)
        }
    }

    private var inDoubt: String { String(localized: "Não deu para confirmar a importação, e os agentes podem ter entrado.") }
    private var askAgain: String { String(localized: "Tente de novo: se eles já entraram, nada entra duas vezes.") }
    private var lookAgain: String { String(localized: "Confira a prévia de novo antes de importar: se eles já entraram, os nomes aparecem como já em uso aqui.") }

    private func run(_ work: @escaping @MainActor () async throws -> Void) {
        error = nil
        Task { do { try await work() } catch { wrong(error) } }
    }

    private func wrong(_ e: any Error) {
        let why = words(e)
        error = why
        announce(why, failed: true)
    }

    /// Who came in: said, and the page of the first one, when this person sees it.
    private func came(_ done: [Imported]) {
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        store.notice = String(localized: "\(done.count) agentes entraram em teste.")
        dismiss()
        guard let id = done.first?.id else { return }
        Task {
            if store.agent(id) == nil { await store.reload() }
            if store.phase != .signedOut, store.agent(id) != nil { store.go(.agent(id)) }
        }
    }
}

/// The app's word for what follows.
private struct Labeled<Content: View>: View {
    let label: LocalizedStringKey
    let content: Content
    init(_ label: LocalizedStringKey, @ViewBuilder content: () -> Content) {
        self.label = label
        self.content = content()
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.text2)
            content
        }
    }
}

/// A short thing the file says, on one line, under the app's word for it.
private struct Said: View {
    let label: LocalizedStringKey
    let text: String
    var body: some View { Labeled(label) { Text(verbatim: oneLine(text)) } }
}

/// What a file says, inside a box of its own, so it can't pass for the app: plain text, with no link to
/// touch. A long one shows its start, says there is more, and opens whole.
private struct Quoted: View {
    let text: String
    let title: String
    @State private var open = false

    var body: some View {
        let start = excerpt(text)
        VStack(alignment: .leading, spacing: 8) {
            Text(verbatim: start.more ? start.text + "…" : start.text).font(.system(size: 14)).foregroundStyle(Theme.text)
                .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.bg, in: RoundedRectangle(cornerRadius: 12))
                .overlay { RoundedRectangle(cornerRadius: 12).stroke(Theme.track) }
            if start.more { Button("Continua: abrir o texto inteiro") { open = true }.buttonStyle(.bordered).controlSize(.small) }
        }
        .sheet(isPresented: $open) { Whole(text: text, title: title) }
    }
}

/// All of a text, drawn a part at a time: a file goes up to a million characters.
private struct Whole: View {
    let title: String
    private let parts: [String]
    @Environment(\.dismiss) private var dismiss

    init(text: String, title: String) {
        self.title = title
        parts = pieces(text)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(parts.indices, id: \.self) { i in
                        Text(verbatim: parts[i].hasSuffix("\n") ? String(parts[i].dropLast()) : parts[i]).font(.system(size: 14)).foregroundStyle(Theme.text).textSelection(.enabled)
                    }
                }
                .padding(20)
            }
            .background(Theme.bg)
            .navigationTitle(Text(verbatim: oneLine(title))).navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Voltar") { dismiss() } } }
        }
        .tint(Theme.accent)
    }
}
