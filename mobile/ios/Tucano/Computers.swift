import SwiftUI
import TucanoCore

extension ComputerStanding {
    /// The computer an agent was given, in a word.
    var word: String {
        switch self {
        case .ready: String(localized: "Liberado")
        case .off: String(localized: "Sem conexão")
        case .refused: String(localized: "Sem isolamento")
        case .empty: String(localized: "Nenhum ambiente pronto")
        }
    }
}

private extension Runner {
    var word: String {
        switch standing {
        case .on: String(localized: "Conectado")
        case .off: String(localized: "Sem conexão")
        case .refused: String(localized: "Sem isolamento")
        }
    }

    /// Why it, or some of it, isn't used.
    var hints: [String] {
        guard connected else { return [String(localized: "O programa não está rodando ou não alcança este servidor.")] }
        var said: [String] = []
        if refused > 0 { said.append(String(localized: "\(refused) ambientes não passaram na conferência de isolamento e não são usados.")) }
        if silent > 0 { said.append(String(localized: "\(silent) ambientes não responderam à conferência. Eles são conferidos de novo a cada minuto.")) }
        return said
    }
}

/// Where agents run code, for the owner and administrators: the computers connected to this server and
/// the agents that may use one, as on the page (AgentComputers.tsx). Connecting one is done there: it
/// takes a key to paste where the program runs.
struct ComputersScreen: View {
    @Environment(Store.self) private var store
    @Environment(\.closeRoute) private var closeRoute

    var body: some View {
        let computers = store.computers
        let agents = ComputersView.mayBeGiven(store.agents)
        List {
            if computers.lost { LoadFailed { Task { await computers.read() } }.listRowBackground(Color.clear) }
            if let view = computers.view {
                Section {
                    note("Um lugar isolado, sem rede, para os agentes executarem código e trabalharem em arquivos. Ele roda em um programa separado e fica desligado até você conectar um.")
                    if view.runners.isEmpty { Text("Nenhum computador está conectado ainda.").foregroundStyle(Theme.text2) }
                    ForEach(view.runners) { row($0) }
                } footer: {
                    Text("Pra conectar, testar ou remover um computador, abra o Tucano completo, em Pessoas e papéis.")
                }
                // What an agent was given stays without any computer, for the next one.
                if !view.runners.isEmpty || !view.agents.isEmpty {
                    Section("Agentes que podem usar") {
                        // Before the switches: whoever turns one on reads it first.
                        note("Nenhum agente pode até você ligar. Quem pede também precisa da permissão “Usar o computador dos agentes”.")
                        if agents.isEmpty { Text("Ainda não há agentes.").foregroundStyle(Theme.text2) }
                        ForEach(agents) { access($0) }
                    }
                }
            } else if !computers.lost {
                ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
            }
        }
        .scrollContentBackground(.hidden).background(Theme.bg)
        .navigationTitle("Computador dos agentes")
        .task { await computers.read() }
        .refreshable { await computers.read() }
        .onChange(of: store.managesComputers, initial: true) { _, may in if !may { closeRoute(.computers) } }
    }

    private func note(_ text: LocalizedStringKey) -> some View { Text(text).font(.footnote).foregroundStyle(Theme.text2) }

    private func row(_ r: Runner) -> some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: r.name).font(.body.weight(.semibold)).foregroundStyle(Theme.text)
                if r.connected {
                    Text(r.ready == 0 ? String(localized: "Nenhum ambiente pronto") : String(localized: "\(r.ready) ambientes prontos")).font(.footnote).foregroundStyle(Theme.text2)
                }
                ForEach(r.hints, id: \.self) { Text($0).font(.footnote).foregroundStyle(Theme.text2) }
            }
            Spacer(minLength: 8)
            Pill(text: r.word, color: r.well ? Theme.good : Theme.warn)
        }
        .accessibilityElement(children: .combine)
    }

    private func access(_ a: Agent) -> some View {
        let computers = store.computers
        return Toggle(isOn: Binding(get: { computers.allows(a.id) }, set: { on in Task { await store.allowComputer(a.id, on) } })) {
            Text(verbatim: a.name)
            if let standing = computers.standing(a), standing != .ready { Text(standing.word) }
        }
        .disabled(computers.holds(a.id))
    }
}
