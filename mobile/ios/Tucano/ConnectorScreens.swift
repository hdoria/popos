import SafariServices
import SwiftUI
import TucanoCore

extension ServiceCatalog {
    /// The services that can be connected, in the app's language.
    static let shared: ServiceCatalog = {
        let language: Language = Bundle.main.preferredLocalizations.first?.hasPrefix("en") == true ? .en : .pt
        guard let url = Bundle.main.url(forResource: "connector-catalog", withExtension: "json"), let data = try? Data(contentsOf: url) else { return ServiceCatalog() }
        return (try? ServiceCatalog(data, language: language)) ?? ServiceCatalog()
    }()
}

private extension Connection {
    var statusWord: String {
        switch status {
        case .ready: String(localized: "Conectado")
        case .review: String(localized: "Aguardando conferência")
        case .blocked: String(localized: "Bloqueado")
        case .renewalBlocked: String(localized: "Renovação bloqueada")
        case .signin, .unreadable, .nowSignsIn: String(localized: "Conectar de novo")
        case .unknown: String(localized: "Estado desconhecido")
        }
    }

    var statusHint: String? {
        let places = (blocked ?? []).joined(separator: ", ")
        return switch status {
        case .ready: nil
        case .review: String(localized: "Esta instalação foi restaurada de um backup. Confira o conector e dê de novo o acesso aos agentes.")
        case .blocked: String(localized: "Fora dos destinos permitidos: \(places). Nenhum agente usa o conector até a lista incluir.")
        case .renewalBlocked: String(localized: "A entrada deste conector é renovada em \(places), fora dos destinos permitidos. Os agentes usam o conector até a entrada precisar ser renovada.")
        case .signin: String(localized: "O serviço não aceita mais esta entrada. Nenhum agente usa o conector até você conectar de novo.")
        case .unreadable: String(localized: "A chave do próprio servidor mudou e a entrada salva não pode ser lida. Nenhum agente usa o conector até você conectar de novo.")
        case .nowSignsIn: String(localized: "O serviço passou a pedir uma entrada, e este conector foi feito sem nenhuma. Remova o conector e conecte o serviço de novo, com um token ou pela página dele.")
        case .unknown: String(localized: "O servidor diz deste conector algo que esta versão do app não conhece. Atualize o app ou veja o conector pelo navegador.")
        }
    }

    var statusColor: Color {
        switch status {
        case .ready: Theme.good
        case .review, .blocked, .renewalBlocked, .unknown: Theme.warn
        case .signin, .unreadable, .nowSignsIn: Theme.danger
        }
    }
}

/// The connected services: how each one is and how many agents use it.
struct ConnectorsScreen: View {
    @Environment(Store.self) private var store
    @State private var connecting = false
    @State private var importing = false

    private var connects: Bool { store.managesConnections && store.serves("connectService") }

    var body: some View {
        Group {
            if !store.managesConnections { NotYours() }
            else if let read = store.connections { list(read) }
            else { Unread() }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.bg)
        .navigationTitle("Conectores")
        .toolbar {
            if connects {
                ToolbarItem(placement: .primaryAction) {
                    Menu {
                        Button("Conectar um serviço", systemImage: "square.grid.2x2") { connecting = true }
                        if store.serves("harnessMcps", "importHarnessMcp") { Button("Trazer do Claude Code ou Codex", systemImage: "square.and.arrow.down") { importing = true } }
                    } label: { Image(systemName: "plus") } primaryAction: { connecting = true }
                    .accessibilityLabel("Conectar um serviço")
                }
            }
        }
        .sheet(isPresented: $connecting) { ServiceSheet() }
        .sheet(isPresented: $importing) { HarnessMcpsSheet() }
        .onChange(of: connects) { if !$1 { connecting = false } }
    }

    private func list(_ read: Connections) -> some View {
        List {
            if store.connectionsUnread {
                Section {
                    Text("Não consegui atualizar a lista: ela pode estar velha.").foregroundStyle(Theme.danger)
                    Button("Tentar de novo", systemImage: "arrow.clockwise") { Task { await store.readConnections() } }
                }
                .listRowBackground(Theme.panel)
            }
            if read.list.isEmpty {
                ContentUnavailableView {
                    Label("Nenhum serviço está conectado ainda.", systemImage: "puzzlepiece.extension")
                } description: {
                    Text("Conectores dão ao time acesso a outros serviços: Gmail, Agenda, Notion, GitHub…")
                } actions: {
                    if connects { Button("Conectar um serviço") { connecting = true }.buttonStyle(.borderedProminent) }
                }
                .listRowBackground(Color.clear)
            } else {
                Section {
                    ForEach(read.list) { c in NavigationLink(value: Route.connector(c.id)) { row(c) } }
                } footer: { Text("Cada serviço é conectado uma vez, para todos, e cada agente só tem o acesso que receber.") }
                .listRowBackground(Theme.panel)
            }
        }
        .scrollContentBackground(.hidden)
    }

    private func row(_ c: Connection) -> some View {
        let using = store.agents.filter { !$0.archived && c.level(of: $0.id) != .none }.count
        return HStack(spacing: 12) {
            ServiceMark(name: c.name, category: ServiceCatalog.shared.entry(c.catalog)?.category)
            VStack(alignment: .leading, spacing: 2) {
                Text(c.name).font(.body.weight(.medium))
                Text(using == 0 ? String(localized: "Nenhum agente usa ainda") : String(localized: "Agentes com acesso: \(using)")).font(.caption).foregroundStyle(Theme.text3)
            }
            Spacer()
            Pill(text: c.statusWord, color: c.statusColor)
        }
    }
}

private struct NotYours: View {
    var body: some View { ContentUnavailableView("Só quem administra vê os conectores.", systemImage: "lock") }
}

/// Before the first read ends, or when it failed: nothing says yet what is connected.
private struct Unread: View {
    @Environment(Store.self) private var store
    var body: some View {
        if store.connectionsUnread {
            ContentUnavailableView {
                Label("Não consegui carregar os conectores.", systemImage: "wifi.exclamationmark")
            } actions: {
                Button("Tentar de novo") { Task { await store.readConnections() } }.buttonStyle(.borderedProminent)
            }
        } else { ProgressView() }
    }
}

/// One service: how it is, what each agent may do with it, its tools, and what keeps it working.
struct ConnectorScreen: View {
    let id: String
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var again: Connection?
    @State private var removing = false

    var body: some View {
        let c = store.managesConnections ? store.connections?.find(id) : nil
        Group {
            if !store.managesConnections { NotYours() }
            else if store.connections == nil { Unread() }
            else if let c { details(c) }
            else { ContentUnavailableView("Este conector foi removido.", systemImage: "puzzlepiece.extension") }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.bg)
        .navigationTitle(c?.name ?? String(localized: "Conector"))
        .navigationBarTitleDisplayMode(.inline)
        .tint(Theme.accent)
        .sheet(item: $again) { ServiceSheet(again: $0) }
        .onChange(of: c == nil) { if $1 { again = nil; removing = false } }
    }

    private func details(_ c: Connection) -> some View {
        let busy = store.changingConnection(c.id)
        let agents = store.agents.filter { !$0.archived }
        let checked = Date(timeIntervalSince1970: c.checkedAt / 1000).formatted(date: .abbreviated, time: .omitted)
        return List {
            Section {
                HStack {
                    Text(c.origin).font(.callout).foregroundStyle(Theme.text2).textSelection(.enabled)
                    Spacer()
                    Pill(text: c.statusWord, color: c.statusColor)
                }
                if let hint = c.statusHint { Text(hint).font(.callout).foregroundStyle(Theme.text2) }
                if c.reconnects, store.serves("reconnectService") {
                    Button("Conectar de novo", systemImage: "person.badge.key") { again = c }.disabled(busy)
                }
                if c.checks, store.serves("checkConnection") {
                    Button(busy ? "Conferindo…" : "Conferir", systemImage: "arrow.clockwise") { Task { await store.checkConnection(c) } }.disabled(busy)
                }
            } footer: { Text("Conferido em \(checked)") }
            .listRowBackground(Theme.panel)
            Section {
                if agents.isEmpty { Text("Ainda não há agentes.").foregroundStyle(Theme.text2) }
                ForEach(agents) { a in
                    Picker(a.name, selection: Binding(get: { c.level(of: a.id) }, set: { level in Task { await store.setConnectionAccess(c, agent: a.id, level) } })) {
                        Text("Sem acesso").tag(ConnectionLevel.none)
                        Text("Leitura").tag(ConnectionLevel.read)
                        Text("Leitura e escrita").tag(ConnectionLevel.write)
                    }
                    .disabled(!store.serves("setConnectionAccess") || store.changingConnection(c.id, agent: a.id))
                }
            } header: { Text("O que cada agente pode fazer") } footer: {
                Text("Nenhum agente tem acesso até você dar. Leitura vale só para as ferramentas que não alteram nada. As rotinas do agente usam esse acesso só para ler, e leem sozinhas.")
            }
            .listRowBackground(Theme.panel)
            if store.serves("connectionTools") { ToolsSection(c: c) }
            if store.serves("renameConnection") { RenameSection(c: c).id("\(c.id) \(c.name)") }
            if store.serves("removeConnection") {
                Section { Button("Remover conector", role: .destructive) { removing = true }.disabled(busy) }.listRowBackground(Theme.panel)
            }
        }
        .scrollContentBackground(.hidden)
        .confirmationDialog("Remover \(c.name)?", isPresented: $removing, titleVisibility: .visible) {
            Button("Remover", role: .destructive) { Task { if await store.removeConnection(c) { dismiss() } } }
        } message: { Text("O que permite entrar em \(c.name) é apagado deste servidor, e todos os agentes perdem o acesso. Nada muda no próprio serviço.") }
    }
}

/// What the service offers, read again after each check.
private struct ToolsSection: View {
    let c: Connection
    @Environment(Store.self) private var store
    @State private var tools: [ConnectionTool]?
    @State private var unread = false
    @State private var tries = 0

    var body: some View {
        Section {
            Text("De leitura: \(c.reads). De escrita: \(c.writes).").foregroundStyle(Theme.text2)
            if unread {
                Text("Não consegui carregar as ferramentas.").foregroundStyle(Theme.danger)
                Button("Tentar de novo", systemImage: "arrow.clockwise") { tries += 1 }
            } else if tools == nil { ProgressView() }
            ForEach(tools ?? []) { t in
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Text(t.name).font(.subheadline.weight(.medium))
                        Spacer()
                        Pill(text: t.reads ? String(localized: "Lê") : String(localized: "Altera"), color: t.reads ? Theme.good : Theme.warn)
                    }
                    if !t.description.isEmpty { Text(t.description).font(.caption).foregroundStyle(Theme.text3).lineLimit(3) }
                }
                .padding(.vertical, 2)
            }
        } header: { Text("Ferramentas") } footer: {
            VStack(alignment: .leading, spacing: 8) {
                Text("Uma ferramenta só conta como leitura quando o serviço declara isso ou quando o catálogo já sabe. Todo o resto conta como escrita.")
                if c.leftOut > 0 { Text("Ficaram de fora: \(c.leftOut). Têm erro, são grandes demais ou passam do limite.") }
            }
        }
        .listRowBackground(Theme.panel)
        .task(id: "\(c.id) \(c.checkedAt) \(tries)") {
            let read = try? await store.connectionTools(c.id)
            guard !Task.isCancelled else { return }
            if let read { tools = read }
            unread = read == nil
        }
    }
}

private struct RenameSection: View {
    let c: Connection
    @Environment(Store.self) private var store
    @State private var name: String

    init(c: Connection) { self.c = c; _name = State(initialValue: c.name) }

    var body: some View {
        let next = name.trimmingCharacters(in: .whitespacesAndNewlines)
        Section("Nome aqui") {
            TextField(c.name, text: $name).autocorrectionDisabled()
            Button("Mudar nome") { Task { await store.renameConnection(c, name) } }
                .disabled(store.changingConnection(c.id) || next.isEmpty || next == c.name)
        }
        .listRowBackground(Theme.panel)
    }
}

/// A service's mark: its initial, in a color of its kind.
struct ServiceMark: View {
    let name: String
    let category: String?
    var body: some View {
        let color: Color = ["google": .blue, "dev": .indigo, "work": .orange, "business": .teal, "design": .pink, "research": .purple, "finance": .green][category ?? ""] ?? Theme.accent
        Text(String(name.prefix(1)))
            .font(.system(size: 17, weight: .bold, design: .rounded)).foregroundStyle(color)
            .frame(width: 36, height: 36).background(color.opacity(0.13), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .accessibilityHidden(true)
    }
}

/// A web page inside the app, with Safari's own sign-in (its cookies, its passwords).
struct SafariView: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> SFSafariViewController {
        let s = SFSafariViewController(url: url)
        s.preferredControlTintColor = UIColor(Theme.accent)
        return s
    }
    func updateUIViewController(_ controller: SFSafariViewController, context: Context) {}
}
