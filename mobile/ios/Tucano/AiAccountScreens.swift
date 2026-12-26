import SwiftUI
import TucanoCore
import UIKit

private extension AiCatalog {
    func provider(_ id: String) -> String { providers[id]?.name ?? id }
}

private func moment(_ at: Double, time: Bool = true) -> String {
    let date = Date(timeIntervalSince1970: at / 1000)
    let style = time ? Date.FormatStyle.dateTime.day().month(.abbreviated).hour().minute() : Date.FormatStyle(date: .abbreviated, time: .omitted)
    return date.formatted(style.locale(Spoken.shared.locale))
}

private var companyWords: String { String(localized: "Conta de empresa: as regras do Claude definidas pelo administrador dela podem valer aqui, menos as que rodam comandos, e ele pode ter acesso às conversas.") }

private extension Subscription {
    var statusWord: String {
        switch status {
        case .signingIn: String(localized: "Entrando")
        case .paused: String(localized: "Parada")
        case .ready: String(localized: "Pronta")
        case .limited: String(localized: "No limite")
        case .signedOut: String(localized: "Precisa entrar de novo")
        }
    }
    var statusColor: Color {
        switch status {
        case .ready: Theme.good
        case .signedOut: Theme.danger
        case .signingIn: Theme.text3
        case .paused, .limited: Theme.warn
        }
    }
    var whose: String { mine ? String(localized: "Sua") : String(localized: "Assinatura de \(owner)") }
    var alone: String { mine ? String(localized: "Só para mim") : String(localized: "Só para \(owner)") }

    func hintWords(runs: Bool) -> String? {
        switch hint(runs: runs) {
        case nil: nil
        case .nobody: String(localized: "Não responde a ninguém enquanto o acesso de \(owner) estiver suspenso.")
        case .signIn: String(localized: "Os agentes desta assinatura respondem quando você entrar nela.")
        case .onlyOwner: String(localized: "Só \(owner) pode entrar nela de novo, enquanto administrar a instalação.")
        case .onlyAdmin: String(localized: "Ela precisa de uma nova entrada, que só quem administra a instalação pode fazer. Você pode remover a sua.")
        case .limited(nil): String(localized: "O plano chegou ao limite. Os agentes dela voltam a responder depois que ele renovar.")
        case .limited(let until?): String(localized: "O plano chegou ao limite. Ele renova em \(moment(until)).")
        }
    }
}

private extension PlanProvider {
    var rule: String {
        switch self {
        case .anthropic: String(localized: "Use só a sua própria assinatura. A Anthropic não permite que uma assinatura atenda várias pessoas.")
        case .openai: String(localized: "Use só a sua própria assinatura. A OpenAI não deixa pôr a sua conta à disposição de outras pessoas.")
        case .xai: String(localized: "Use só a sua própria assinatura. Os termos da xAI podem não permitir este uso.")
        }
    }
    var rules: String {
        switch self {
        case .anthropic: String(localized: "Entre com a sua própria assinatura. As regras da Anthropic não permitem que uma assinatura atenda várias pessoas, e ela pode bloquear a conta sem aviso. Para uma equipe, use uma chave de API. O e-mail da conta chega ao modelo a cada resposta, e quem conversa com o agente pode acabar sabendo qual é. Cada conta responde a uma chamada por vez, e as outras esperam.")
        case .openai: String(localized: "Entre com a sua própria assinatura. Os termos da OpenAI não deixam pôr a sua conta à disposição de outras pessoas, e ela pode suspender a conta. Para automação, ela recomenda uma chave de API, que é a escolha segura para uma equipe. Cada conta ChatGPT responde a uma chamada por vez, e as outras esperam.")
        case .xai: String(localized: "Entre com a sua própria assinatura. Leia antes os termos da xAI: eles podem não permitir este uso, nem uma conta respondendo por várias pessoas. Para uma equipe, a escolha segura é uma chave de API.")
        }
    }
    var everyoneRule: String {
        switch self {
        case .anthropic: String(localized: "O Claude Code envia o e-mail da sua conta ao modelo em cada resposta, e ele pode aparecer no que o agente escreve. As regras da Anthropic não permitem que uma assinatura atenda várias pessoas.")
        case .openai: String(localized: "Os termos da OpenAI não deixam pôr a sua conta à disposição de outras pessoas.")
        case .xai: String(localized: "Os termos da xAI podem não deixar a sua conta responder por outras pessoas. Leia antes.")
        }
    }

    func words(_ reason: SignInFailure) -> String {
        switch reason {
        case .refused: String(localized: "O código não foi aceito. Comece de novo para receber outro.")
        case .expired: String(localized: "A entrada terminou antes de ser concluída. Comece de novo.")
        case .unsure: String(localized: "Não deu para confirmar a entrada, e a conta ficou como estava. Comece de novo.")
        case .managed: String(localized: "O workspace dessa conta impõe configurações próprias ao programa, e por isso ela não pode ser usada aqui. Entre com uma conta fora desse workspace ou use uma chave de API.")
        case .missing: String(localized: "O \(program) não pôde ser preparado neste servidor. Confira a conexão do servidor e tente de novo. Se continuar, quem cuida do servidor vê na documentação o que ele precisa.")
        case .declined: String(localized: "A \(company) não deu um código para entrar. Tente de novo em alguns minutos. Se continuar, o servidor pode não estar alcançando a \(company).")
        }
    }
}

/// The accounts agents answer through: the subscriptions, the providers' keys and the default model, for who
/// runs the installation; for everyone else, the subscriptions they once connected.
struct AiAccountsScreen: View {
    @Environment(Store.self) private var store
    @State private var adding = false
    @State private var typing: ProviderKey? // another key for it
    @State private var removing: ProviderKey? // asked first

    private var runs: Bool { store.aiReach == .installation }
    private var adds: Bool { runs && store.ai != nil }

    var body: some View {
        Group {
            if store.aiReach == nil { NotYours() }
            else if let here = store.ai { list(here) }
            else { Unread() }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.bg)
        .navigationTitle(store.aiReach == .own ? "Suas assinaturas" : "Contas de IA")
        .toolbar {
            if adds { ToolbarItem(placement: .primaryAction) { Button("Adicionar conta", systemImage: "plus") { adding = true } } }
        }
        .sheet(isPresented: $adding) { AddAiSheet(store) }
        .onChange(of: adds) { if !$1 { adding = false; typing = nil; removing = nil } }
    }

    private func list(_ here: AiHere) -> some View {
        List {
            if store.aiUnread {
                Section {
                    Text("Não consegui atualizar a lista: ela pode estar velha.").foregroundStyle(Theme.danger)
                    Button("Tentar de novo", systemImage: "arrow.clockwise") { Task { await store.readAi() } }
                }
                .listRowBackground(Theme.panel)
            }
            if here.accounts.isEmpty, here.keys.isEmpty, here.leftOut == 0 {
                ContentUnavailableView {
                    Label(runs ? "Nenhuma conta de IA está conectada ainda, então os agentes não respondem." : "Você não tem assinaturas conectadas aqui.", systemImage: "sparkles")
                } description: {
                    if !runs { Text("Só quem administra a instalação conecta uma conta de IA.") }
                } actions: {
                    if adds { Button("Adicionar conta") { adding = true }.buttonStyle(.borderedProminent) }
                }
                .listRowBackground(Color.clear)
            }
            if !here.accounts.isEmpty {
                Section {
                    ForEach(here.accounts) { a in NavigationLink(value: Route.aiAccount(a.id)) { row(a) } }
                } header: { if runs { Text("Assinaturas") } } footer: {
                    if !runs { Text("Você as conectou quando administrava a instalação. Elas respondem só a você, e só você e os administradores podem removê-las.") }
                }
                .listRowBackground(Theme.panel)
            }
            if here.leftOut > 0 { Section { Text("De fora desta lista, por serem de um tipo que este app não conhece: \(here.leftOut). Atualize o app.").foregroundStyle(Theme.text2) }.listRowBackground(Theme.panel) }
            if !here.keys.isEmpty { KeySections(here: here, typing: $typing, removing: $removing) }
            if runs, here.choosesDefault { DefaultModel(here: here) }
            if runs {
                Section {
                    Text("Os agentes respondem por uma assinatura (Claude, ChatGPT ou Grok), que conta nos limites do plano, ou por uma chave de API, que o provedor cobra por uso. O que um agente lê para responder vai para o provedor da conta.").font(.footnote).foregroundStyle(Theme.text2)
                }
                .listRowBackground(Theme.panel)
            }
        }
        .scrollContentBackground(.hidden)
        .sheet(item: $typing) { AddAiSheet(store, replacing: $0.provider) }
        .confirmationDialog("Remover \(AiCatalog.shared.provider(removing?.provider ?? ""))?", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), titleVisibility: .visible, presenting: removing) { k in
            Button("Remover", role: .destructive) { Task { await store.removeAiKey(k.provider) } }
        } message: { k in
            let name = AiCatalog.shared.provider(k.provider)
            if here.leavesServerKey(k.provider) { Text("A chave salva aqui é apagada. \(name) passa a usar a chave das configurações do servidor.") }
            else { Text("A chave é apagada deste servidor. Os agentes que usam \(name) param de responder até receberem outro provedor ou você conectar de novo. Nenhum agente muda de provedor sozinho.") }
        }
    }

    private func row(_ a: Subscription) -> some View {
        HStack(spacing: 12) {
            ServiceMark(name: a.provider.plan, category: nil)
            VStack(alignment: .leading, spacing: 2) {
                Text(a.name).font(.body.weight(.medium))
                Text(([a.whose] + (a.agents > 0 ? [String(localized: "Agentes que a escolheram: \(a.agents)")] : [])).joined(separator: " · ")).font(.caption).foregroundStyle(Theme.text3)
            }
            Spacer()
            Pill(text: a.statusWord, color: a.statusColor)
        }
    }
}

private struct NotYours: View {
    var body: some View { ContentUnavailableView("Só quem administra a instalação cuida das contas de IA.", systemImage: "lock") }
}

/// Before the first read ends, or when it failed: nothing says yet what is connected.
private struct Unread: View {
    @Environment(Store.self) private var store
    var body: some View {
        if store.aiUnread {
            ContentUnavailableView {
                Label("Não consegui carregar as contas de IA.", systemImage: "wifi.exclamationmark")
            } actions: {
                Button("Tentar de novo") { Task { await store.readAi() } }.buttonStyle(.borderedProminent)
            }
        } else { ProgressView() }
    }
}

/// One subscription: how it is, whom it answers, and what its person may do with it.
struct AiAccountScreen: View {
    let id: String
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var again: Subscription?
    @State private var removing = false
    @State private var opening = false // to everyone: asked first

    private var runs: Bool { store.aiReach == .installation }

    var body: some View {
        let a = store.aiReach == nil ? nil : store.ai?.find(id)
        Group {
            if store.aiReach == nil { NotYours() }
            else if store.ai == nil { Unread() }
            else if let a { details(a) }
            else { ContentUnavailableView("Esta assinatura foi removida.", systemImage: "sparkles") }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.bg)
        .navigationTitle(a?.name ?? String(localized: "Assinatura"))
        .navigationBarTitleDisplayMode(.inline)
        .tint(Theme.accent)
        .sheet(item: $again) { AddAiSheet(store, again: $0) }
        .onChange(of: a == nil) { if $1 { again = nil; removing = false; opening = false } }
        .onChange(of: runs) { if !$1 { again = nil; opening = false } }
    }

    private func details(_ a: Subscription) -> some View {
        let busy = store.changingAi(a.id)
        return List {
            Section {
                HStack(spacing: 12) {
                    ServiceMark(name: a.provider.plan, category: nil)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(a.provider.plan).font(.body.weight(.medium))
                        Text([a.whose, a.plan].compactMap(\.self).joined(separator: " · ")).font(.caption).foregroundStyle(Theme.text3)
                    }
                    Spacer()
                    Pill(text: a.statusWord, color: a.statusColor)
                }
                if let hint = a.hintWords(runs: runs) { Text(hint).font(.callout).foregroundStyle(Theme.text2) }
                ForEach(a.usage(at: Date().timeIntervalSince1970 * 1000), id: \.window) { u in
                    let (percent, renews) = ("\(u.percent)%", moment(u.resetsAt))
                    Text(u.window == .session ? "Janela de 5 horas: \(percent) usado, renova em \(renews)" : "Semana: \(percent) usado, renova em \(renews)")
                        .font(.footnote).foregroundStyle(Theme.text2)
                }
                if a.signsInAgain(runs: runs) { Button("Entrar de novo", systemImage: "person.badge.key") { again = a }.disabled(busy) }
            } footer: { if a.provider.ofCompany(a.plan) { Text(companyWords) } }
            .listRowBackground(Theme.panel)
            switch a.audience(runs: runs) {
            case .hidden: EmptyView()
            case .fixed: Section { LabeledContent("Responde", value: a.alone) }.listRowBackground(Theme.panel)
            case .pick:
                Section {
                    Picker("Responde", selection: Binding(get: { a.answers == .everyone ? Subscription.Audience.everyone : .owner }, set: { to in
                        if to == .everyone { opening = true } else { Task { await store.setAiAudience(a, to) } }
                    })) {
                        Text(a.alone).tag(Subscription.Audience.owner)
                        Text("Para todos que falam com o agente").tag(Subscription.Audience.everyone)
                    }
                    .disabled(busy)
                }
                .listRowBackground(Theme.panel)
            }
            RenameSection(a: a).id("\(a.id) \(a.name)")
            Section { Button("Remover", role: .destructive) { removing = true }.disabled(busy) }.listRowBackground(Theme.panel)
        }
        .scrollContentBackground(.hidden)
        .confirmationDialog("Deixar \(a.name) responder a todos?", isPresented: $opening, titleVisibility: .visible) {
            Button("Responder a todos") { Task { await store.setAiAudience(a, .everyone) } }
        } message: { Text("Todos que falarem com um agente que usa esta conta vão gastar o seu plano. \(a.provider.everyoneRule) A \(a.provider.company) pode bloquear a sua conta. Para uma equipe, a escolha segura é uma chave de API.") }
        .confirmationDialog("Remover \(a.name)?", isPresented: $removing, titleVisibility: .visible) {
            Button("Remover", role: .destructive) { Task { if await store.removeAiAccount(a) { dismiss() } } }
        } message: { Text("O servidor sai da conta \(a.name) e apaga a pasta dela. Os agentes que a usam param de responder até receberem outro modelo. Nenhum agente muda de conta sozinho.") }
    }
}

private struct RenameSection: View {
    let a: Subscription
    @Environment(Store.self) private var store
    @State private var name: String

    init(a: Subscription) { self.a = a; _name = State(initialValue: a.name) }

    var body: some View {
        let next = name.trimmingCharacters(in: .whitespacesAndNewlines)
        Section("Nome aqui") {
            TextField(a.name, text: $name).autocorrectionDisabled()
                .onChange(of: name) { if $1.utf16.count > ACCOUNT_NAME { name = $1.clipped(to: ACCOUNT_NAME) } }
            Button("Mudar nome") { Task { await store.renameAiAccount(a, name) } }
                .disabled(store.changingAi(a.id) || next.isEmpty || next == a.name)
        }
        .listRowBackground(Theme.panel)
    }
}

/// The providers that answer by a key.
private struct KeySections: View {
    let here: AiHere
    @Binding var typing: ProviderKey?
    @Binding var removing: ProviderKey?
    @Environment(Store.self) private var store

    var body: some View {
        ForEach(here.keys) { k in
            let name = AiCatalog.shared.provider(k.provider), busy = store.changingAi(k.provider)
            Section {
                HStack(spacing: 12) {
                    ServiceMark(name: name, category: nil)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(name).font(.body.weight(.medium))
                        Text(detail(k)).font(.caption).foregroundStyle(Theme.text3)
                    }
                    Spacer()
                    switch k.state {
                    case .ready: Pill(text: String(localized: "Conectado"), color: Theme.good)
                    case .review: Pill(text: String(localized: "Aguardando conferência"), color: Theme.warn)
                    case .unreadable: Pill(text: String(localized: "Precisa de chave nova"), color: Theme.danger)
                    }
                }
                switch k.state {
                case .ready: EmptyView()
                case .review: Text("Esta instalação foi restaurada de um backup. Os agentes deste provedor voltam a responder quando você conferir a chave.").font(.callout).foregroundStyle(Theme.text2)
                case .unreadable: Text("A chave do próprio servidor mudou e a chave salva não pode ser lida. Os agentes deste provedor voltam a responder quando você trocar a chave.").font(.callout).foregroundStyle(Theme.text2)
                }
                if k.state != .unreadable {
                    Button(busy ? "Conferindo…" : "Conferir chave", systemImage: "arrow.clockwise") { Task { await store.checkAiKey(k.provider, name: name) } }.disabled(busy)
                }
                Button(k.source == .server ? "Usar outra chave" : "Trocar chave", systemImage: "key") { typing = k }.disabled(busy)
                if k.source == .settings { Button("Remover", role: .destructive) { removing = k }.disabled(busy) }
            } header: { if k == here.keys.first { Text("Chaves de API") } }
            .listRowBackground(Theme.panel)
        }
    }

    private func detail(_ k: ProviderKey) -> String {
        [
            k.source == .server ? String(localized: "Chave das configurações do servidor") : k.last4.map { String(localized: "Chave terminada em \($0)") },
            k.checkedAt.map { String(localized: "conferida em \(moment($0, time: false))") },
            k.agents > 0 ? String(localized: "Agentes que a escolheram: \(k.agents)") : nil,
        ].compactMap(\.self).joined(separator: " · ")
    }
}

/// What agents with no choice of their own answer with.
private struct DefaultModel: View {
    let here: AiHere
    @Environment(Store.self) private var store

    var body: some View {
        Section {
            Picker("Modelo padrão", selection: Binding(get: { here.standard }, set: { to in Task { await store.setAiDefault(to) } })) {
                // Nothing chosen, and no model of the server's: the picker says so instead of showing one.
                if here.standard == nil, here.serverModel == nil { Text("Escolha um modelo").tag(AiChoice?.none) }
                ForEach(here.defaultPicks(.shared)) { e in Text(label(e)).tag(e.value) }
            }
            .disabled(store.changingAi("default"))
            if let note = here.defaultNote { Text(words(note)).font(.callout).foregroundStyle(plain(note) ? Theme.text2 : Theme.danger) }
        } footer: { Text("Usado pelos agentes sem escolha própria e pelos resumos de canais, pela wiki, pelos documentos e pelos rascunhos de agentes.") }
        .listRowBackground(Theme.panel)
    }

    private func label(_ e: AiEntry) -> String {
        e.value == nil ? String(localized: "Configurações do servidor (\(here.serverModel ?? ""))") : e.gone ? String(localized: "\(e.name) · não conectado") : "\(e.name) · \(e.from)"
    }

    private func plain(_ n: AiHere.DefaultNote) -> Bool {
        switch n {
        case .onlyYou, .onlyOne: true
        default: false
        }
    }

    private func words(_ n: AiHere.DefaultNote) -> String {
        switch n {
        case .missing: String(localized: "Nenhum modelo padrão foi escolhido. Os agentes sem escolha própria não respondem até você escolher um.")
        case .keyStopped: String(localized: "O provedor padrão não está respondendo. Confira a chave dele ou escolha outro modelo.")
        case .stopped: String(localized: "A assinatura padrão não está respondendo. Entre nela de novo ou escolha outro modelo.")
        case .stoppedOther(let who): String(localized: "A assinatura padrão não está respondendo. Só \(who) pode entrar nela de novo, enquanto administrar a instalação. Você pode escolher outro modelo.")
        case .nobody(let who): String(localized: "A assinatura padrão não responde a ninguém enquanto o acesso de \(who) estiver suspenso. Escolha outro modelo.")
        case .onlyYou: String(localized: "A assinatura padrão responde só a você. Para as outras pessoas, os agentes sem escolha própria, os resumos, a wiki, os documentos e os rascunhos de agentes recusam.")
        case .onlyOne(let who): String(localized: "A assinatura padrão responde só a \(who). Para as outras pessoas, os agentes sem escolha própria, os resumos, a wiki, os documentos e os rascunhos de agentes recusam.")
        }
    }
}

/// Adds an account agents answer through: which kind, then the provider's own page or its key. With `again`,
/// signs in again to a subscription; with `replacing`, takes another key for that provider. What is typed goes
/// up and nowhere else, and leaves with the sheet.
struct AddAiSheet: View {
    private enum Kind { case choose, key, plan }

    let again: Subscription?
    let replacing: String?
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var desk: SignInDesk
    @State private var kind: Kind
    @State private var provider: String
    @State private var typed = "" // the key, or the page's code
    @State private var error: String?
    @State private var started = false

    init(_ store: Store, again: Subscription? = nil, replacing: String? = nil) {
        self.again = again
        self.replacing = replacing
        _desk = State(initialValue: SignInDesk(store))
        _kind = State(initialValue: again != nil ? .plan : replacing != nil ? .key : .choose)
        _provider = State(initialValue: replacing ?? store.ai?.keysLeft.first ?? "")
    }

    private var left: [String] { store.ai?.keysLeft ?? [] }
    private var busy: Bool { kind == .key ? store.changingAi(provider) : desk.finishing }
    /// Whoever signed out, or no longer runs the installation, is told nothing of how it ended.
    private var out: Bool { store.phase == .signedOut || store.aiReach != .installation }
    private var asksCode: Bool {
        if kind == .plan, case .waiting(let url, nil) = desk.step { SignInPage(url) != nil } else { false }
    }

    var body: some View {
        NavigationStack {
            Form {
                switch kind {
                case .choose: choose
                case .key: key
                case .plan: SignInSections(desk: desk, asksCode: asksCode, isNew: again == nil, typed: $typed)
                }
            }
            .scrollContentBackground(.hidden).background(Theme.bg)
            .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if kind != .choose, again == nil, replacing == nil { Button("Voltar", action: back).disabled(kind == .key && busy) }
                    else { Button("Cancelar") { dismiss() } }
                }
                ToolbarItem(placement: .confirmationAction) {
                    let empty = typed.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    if kind == .key { SavingButton("Conferir e salvar", busy: busy, disabled: empty || provider.isEmpty) { Task { await save() } } }
                    else if asksCode { SavingButton("Concluir", busy: busy, disabled: empty) { desk.finish(typed); typed = "" } }
                }
            }
        }
        .tint(Theme.accent)
        .onAppear {
            guard !started else { return }
            started = true
            if let again { desk.again(id: again.id, again.provider, name: again.name) }
        }
        // Closing it, however it closes, lets the sign-in go.
        .onDisappear { typed = ""; desk.leave() }
        .onChange(of: desk.step) {
            guard !out, case .connected(let plan) = $1 else { return }
            store.notice = [String(localized: "Assinatura conectada."), desk.provider.ofCompany(plan) ? companyWords : nil].compactMap(\.self).joined(separator: " ")
            dismiss()
        }
        .onChange(of: out) { if $1 { dismiss() } }
    }

    private var title: String {
        switch kind {
        case .choose: String(localized: "Adicionar uma conta de IA")
        case .key: replacing.map { String(localized: "Nova chave de \(AiCatalog.shared.provider($0))") } ?? String(localized: "Conectar um provedor de IA")
        case .plan: again.map { String(localized: "Entrar em \($0.name)") } ?? String(localized: "Conectar uma assinatura \(desk.provider.plan)")
        }
    }

    @ViewBuilder private var choose: some View {
        Section {
            ForEach(PlanProvider.allCases) { p in
                option(p.plan, String(localized: "Assinatura da \(p.company), usada pelo \(p.program)")) { pick(p) }
            }
        }
        if !left.isEmpty {
            Section { option(String(localized: "Chave de API"), String(localized: "Anthropic, OpenAI, Gemini e outros, cobrados por uso")) { kind = .key } }
        }
    }

    private func option(_ name: String, _ about: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                ServiceMark(name: name, category: nil)
                VStack(alignment: .leading, spacing: 2) {
                    Text(name).font(.body.weight(.medium)).foregroundStyle(Theme.text)
                    Text(about).font(.caption).foregroundStyle(Theme.text3)
                }
                Spacer()
                Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(Theme.text3)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder private var key: some View {
        if replacing == nil {
            Section {
                Picker("Provedor", selection: Binding(get: { provider }, set: { provider = $0; typed = ""; error = nil })) {
                    ForEach(left, id: \.self) { Text(AiCatalog.shared.provider($0)).tag($0) }
                }
                .disabled(busy)
            }
        }
        Section { Secret(value: $typed).disabled(busy) } header: { Text("Chave de API") } footer: { Text("O provedor confere antes de salvar. Ela fica criptografada e não aparece de novo.") }
        if let error { Section { Text(error).foregroundStyle(Theme.danger) } }
    }

    private func pick(_ p: PlanProvider) {
        let person = String((store.me?.name ?? "").split(whereSeparator: \.isWhitespace).first?.prefix(20) ?? "")
        kind = .plan
        desk.connect(p, person.isEmpty ? p.plan : String(localized: "\(p.plan) de \(person)"))
    }

    private func back() {
        typed = ""
        error = nil
        kind = .choose
        desk.leave()
    }

    private func save() async {
        error = nil
        do {
            if try await store.connectAiKey(provider, typed) { typed = ""; dismiss() }
        } catch { self.error = error.localizedDescription }
    }
}

/// A key or a code: hidden, and nothing to correct, to suggest or to fill in.
private struct Secret: View {
    @Binding var value: String
    var body: some View {
        SecureField("", text: $value).privacySensitive()
            .textInputAutocapitalization(.never).autocorrectionDisabled().textContentType(nil)
    }
}

/// A sign-in at the provider's own page, in the phone's browser, and how it stands on the server.
private struct SignInSections: View {
    let desk: SignInDesk
    let asksCode: Bool
    let isNew: Bool
    @Binding var typed: String
    @State private var whole = false
    @Environment(\.openURL) private var openURL

    var body: some View {
        let plan = desk.provider
        Section {
            Text(whole ? plan.rules : plan.rule).font(.callout).foregroundStyle(Theme.text2)
            if !whole { Button("Ver as regras completas", systemImage: "info.circle") { whole = true } }
        }
        switch desk.step {
        case .idle, .connected: EmptyView()
        case .preparing:
            Section { wait(String(localized: "Preparando o \(plan.program) no servidor…")) } footer: { Text("Na primeira vez, o servidor baixa o programa da \(plan.company). Pode levar alguns minutos.") }
        case .refused(let why): over(why)
        case .failed(let reason, let said): over(said ?? plan.words(reason))
        case .inDoubt: over(String(localized: "Não sei se a entrada foi concluída. Confira a lista antes de começar de novo."))
        case .waiting(let url, let userCode):
            if let page = SignInPage(url) { waiting(page, userCode) }
            else { over(String(localized: "O servidor deu uma página de entrada que não é um endereço https seguro, então o app não abre. Nada foi conectado.")) }
        }
        if isNew, !desk.name.isEmpty, pending {
            Section { Text("\(String(localized: "Vai aparecer como \(desk.name).")) \(String(localized: "Ela vai responder só a você. Quem mais falar com um agente que a usa recebe uma recusa, até você mudar isso na lista."))" as String).font(.footnote).foregroundStyle(Theme.text2) }
        }
    }

    private var pending: Bool {
        switch desk.step {
        case .preparing, .waiting: true
        default: false
        }
    }

    @ViewBuilder private func waiting(_ page: SignInPage, _ userCode: String?) -> some View {
        let plan = desk.provider
        Section {
            Text(userCode == nil ? "Entre na sua conta e autorize o acesso. Depois, cole aqui o código que a página mostrar." : "Entre na sua conta e digite na página o código abaixo.")
            Button("Entrar com \(plan.plan)", systemImage: "safari") { openURL(page.url) }
            Copy(what: page.url.absoluteString, title: "Copiar link", done: "Link copiado")
        } footer: { Text("Abre no navegador do celular, em \(page.host). A entrada vale por 10 minutos, e fechar esta tela a cancela.") }
        if let userCode {
            Section {
                Text(userCode).font(.title3.monospaced()).textSelection(.enabled)
                Copy(what: userCode, title: "Copiar", done: "Copiado")
                wait(String(localized: "Esperando você autorizar na página…"))
            } header: { Text("Código para digitar na página") } footer: {
                switch plan {
                case .openai: Text("Se a página não aceitar códigos, ligue a entrada por código de dispositivo nas configurações de segurança do ChatGPT. Num workspace, quem o administra precisa permitir.")
                case .xai: Text("A página pode abrir com o código já preenchido. Só autorize o acesso se for este.")
                case .anthropic: EmptyView()
                }
            }
        }
        if asksCode {
            Section("Código da página") {
                if desk.finishing { wait(String(localized: "Conferindo…")) }
                else { Secret(value: Binding(get: { typed }, set: { typed = String($0.prefix(SIGN_IN_CODE)) })) }
            }
        }
        if desk.unanswered { over(String(localized: "A resposta do servidor não chegou, e o app continua conferindo. Se demorar, comece de novo.")) }
    }

    private func wait(_ words: String) -> some View {
        HStack(spacing: 10) {
            ProgressView()
            Text(words).font(.callout).foregroundStyle(Theme.text2)
        }
    }

    private func over(_ words: String) -> some View {
        Section {
            Text(words).foregroundStyle(Theme.danger)
            Button("Começar de novo", systemImage: "arrow.clockwise") { typed = ""; desk.retry() }
        }
    }
}

/// Copies, and says so in its own place: the app's notice is under the sheet.
private struct Copy: View {
    let what: String
    let title: LocalizedStringKey
    let done: LocalizedStringKey
    @State private var copied = false
    var body: some View {
        Button(copied ? done : title, systemImage: copied ? "checkmark" : "doc.on.doc") {
            UIPasteboard.general.string = what
            copied = true
        }
    }
}
