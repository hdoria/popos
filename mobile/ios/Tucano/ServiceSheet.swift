import SwiftUI
import TucanoCore
import UIKit

/// Connects a service: which one, what it asks for, and its own page when it wants a sign-in there. With `again`,
/// signs in again to one that is connected. What is typed goes up and nowhere else, and leaves with the sheet.
struct ServiceSheet: View {
    let again: Connection?
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var service: ServiceForm
    @State private var failed: String?
    @State private var now = Date()

    init(again: Connection? = nil) {
        self.again = again
        _service = State(initialValue: ServiceForm(again.map { .again($0, ServiceCatalog.shared.entry($0.catalog)) }))
    }

    private var busy: Bool { store.changingConnection(again?.id ?? "") }
    private var wait: WaitedSignIn.Wait? { service.waited?.wait(now: now, signedIn: store.connections?.signedIn ?? [], turnedDown: store.connections?.refused ?? [], refused: store.refusedSignIn) }
    private var error: String? { failed ?? (service.missingApp ? String(localized: "Preencha o Client ID do aplicativo para continuar.") : nil) }

    var body: some View {
        NavigationStack {
            Group {
                if let waited = service.waited, let wait {
                    Form {
                        SignInStep(page: waited.page, wait: wait) { start(service.target) }
                        // What else went wrong meanwhile: the app's own banner is under the sheet.
                        if wait == .waiting, let problem = store.problem { Section { Text(problem).foregroundStyle(Theme.danger) } }
                    }
                }
                else if let target = service.target { form(target) }
                else { ServiceCatalogList(pick: start) }
            }
            .scrollContentBackground(.hidden).background(Theme.bg)
            .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if service.waited != nil { Button("Fechar") { dismiss() } }
                    else if service.target != nil, again == nil { Button("Voltar") { start(nil) }.disabled(busy) }
                    else { Button("Cancelar") { dismiss() }.disabled(busy) }
                }
                if let target = service.target, service.waited == nil {
                    ToolbarItem(placement: .confirmationAction) { SavingButton("Continuar", busy: busy) { Task { await go(target) } } }
                }
            }
            .interactiveDismissDisabled(busy)
        }
        .tint(Theme.accent)
        // The server says that this sign-in ended, however the person came back.
        .onChange(of: wait) { if $1 == .connected { dismiss() } }
        // By the clock and not by a timer of ten minutes: the phone sleeps while the person is in the browser.
        .task(id: service.waited) {
            while service.waited != nil, !Task.isCancelled {
                now = Date()
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }

    private var title: String {
        switch service.target {
        case nil: String(localized: "Conectar um serviço")
        case .address: String(localized: "Conectar pelo endereço")
        case .service(let s): String(localized: "Conectar \(s.name)")
        case .again(let c, _): String(localized: "Conectar \(c.name) de novo")
        }
    }

    private func entry(_ target: ServiceTarget) -> CatalogService? {
        switch target {
        case .service(let s): s
        case .again(_, let s): s
        case .address: nil
        }
    }

    private func form(_ target: ServiceTarget) -> some View {
        Form {
            if let entry = entry(target) {
                Section {
                    HStack(spacing: 12) {
                        ServiceMark(name: entry.name, category: entry.category)
                        Text(entry.about).foregroundStyle(Theme.text2)
                    }
                }
                if let warning = entry.warning { Section { Text(warning) } }
                if let note = entry.note { Section { Text(note) } }
            }
            Group {
                if target == .address { AddressFields(typed: $service.typed) }
                ForEach(target.fields(service.typed)) { f in
                    Section {
                        Asked(id: f.id, placeholder: f.placeholder, secret: f.secret, typed: $service.typed)
                    } header: { Text(f.label ?? String(localized: "Token")) } footer: { if let hint = f.hint { Text(hint) } }
                }
                if service.asksApp {
                    let callback = store.connections?.callback ?? ""
                    OwnApp(guide: ServiceCatalog.shared.guide(entry(target)?.app, callback: callback), callback: callback, typed: $service.typed)
                }
            }
            .disabled(busy)
            if let error { Section { Text(error).foregroundStyle(Theme.danger) } }
            Section { Text("Tudo o que os agentes fizerem lá sai na conta usada para entrar. O que dá acesso a ela fica criptografado e não aparece de novo.").font(.footnote).foregroundStyle(Theme.text2) }
        }
    }

    private func start(_ to: ServiceTarget?) {
        service = ServiceForm(to)
        failed = nil
        store.problem = nil
    }

    private func go(_ target: ServiceTarget) async {
        failed = nil
        do {
            guard let out = try await store.connect(target, service.typed) else { return }
            now = Date()
            service.answered(out, now: now)
            if out == .connected { dismiss() }
            if service.waited != nil {
                store.problem = nil
                SignInsUnderWay.here.begin(store.server.id.uuidString, now: now)
            }
        } catch { failed = error.localizedDescription }
    }
}

extension SignInsUnderWay {
    /// This phone's, across launches: a way back from one of them may open its server (Home).
    static var here: SignInsUnderWay {
        get { SignInsUnderWay(kept: UserDefaults.standard.dictionary(forKey: "signInsUnderWay")) }
        set { UserDefaults.standard.set(newValue.kept, forKey: "signInsUnderWay") }
    }
}

/// What is asked here is an address, a name of theirs or a key: nothing to correct, to suggest or to fill in.
private struct Asked: View {
    let id: String
    var placeholder = ""
    var secret = false
    @Binding var typed: [String: String]

    var body: some View {
        let value = Binding(get: { typed[id] ?? "" }, set: { typed[id] = $0 })
        Group {
            if secret { SecureField(placeholder, text: value).privacySensitive() } else { TextField(placeholder, text: value) }
        }
        .textInputAutocapitalization(.never).autocorrectionDisabled().textContentType(nil)
    }
}

private struct AddressFields: View {
    @Binding var typed: [String: String]

    var body: some View {
        Section {
            Asked(id: "url", placeholder: "https://mcp.example.com/mcp", typed: $typed).keyboardType(.URL)
        } header: { Text("Endereço do servidor MCP") } footer: { Text("O endereço MCP remoto do serviço, começando com https://.") }
        Section("Nome aqui") { Asked(id: "name", typed: $typed) }
        Section {
            Picker("Como entrar", selection: Binding(get: { typed["auth"] ?? ConnectionAuth.oauth.rawValue }, set: { typed["auth"] = $0 })) {
                Text("Na página do serviço (OAuth)").tag(ConnectionAuth.oauth.rawValue)
                Text("Com um token").tag(ConnectionAuth.token.rawValue)
                Text("Não pede entrada").tag(ConnectionAuth.none.rawValue)
            }
        }
    }
}

/// The company's own app at the service, for one that signs in no app it hasn't met: how to make it, and what it gave.
private struct OwnApp: View {
    let guide: OwnAppGuide?
    let callback: String
    @Binding var typed: [String: String]
    @State private var copied = false // said here: the app's own notice is under the sheet
    @Environment(\.openURL) private var openURL

    var body: some View {
        Section(guide?.title ?? String(localized: "Um aplicativo da sua empresa")) {
            Text(guide?.lead ?? String(localized: "Este serviço não cadastra aplicativos novos sozinho. Crie um nas configurações de desenvolvedor dele, com o endereço de retorno abaixo, e cole aqui o que ele der.")).foregroundStyle(Theme.text2)
            ForEach(Array((guide?.steps ?? []).enumerated()), id: \.offset) { i, step in
                VStack(alignment: .leading, spacing: 6) {
                    Text(verbatim: "\(i + 1). \(step.linkText ?? "")\(step.text)")
                    if let link = step.link.flatMap(URL.init(string:)), let words = step.linkText { Button(words) { openURL(link) }.font(.callout.weight(.semibold)) }
                }
            }
        }
        Section("Endereço de retorno") {
            Text(callback).font(.callout.monospaced()).textSelection(.enabled)
            Button(copied ? "Endereço copiado" : "Copiar endereço", systemImage: copied ? "checkmark" : "doc.on.doc") {
                UIPasteboard.general.string = callback
                copied = true
            }
        }
        ForEach(OwnAppGuide.fields(guide)) { f in
            Section {
                Asked(id: f.id, placeholder: f.placeholder, secret: f.secret, typed: $typed)
            } header: { Text(f.label ?? "") } footer: { if let hint = f.hint { Text(hint) } }
        }
    }
}

/// The service's own page, in the phone's browser. Only on https: with any other there is no button, and why is said.
private struct SignInStep: View {
    let page: String
    let wait: WaitedSignIn.Wait
    let again: () -> Void
    @Environment(\.openURL) private var openURL

    /// Nothing more comes of it, and why.
    private var ended: String? {
        switch wait {
        case .waiting, .connected: nil
        case .refused: String(localized: "A entrada foi recusada. Nada foi conectado.")
        case .over(let why): why ?? String(localized: "O prazo de 10 minutos para entrar passou.")
        }
    }

    var body: some View {
        if let ended {
            Section {
                Text(ended).foregroundStyle(Theme.danger)
                Button("Começar de novo", systemImage: "arrow.clockwise", action: again)
            }
        } else if let safe = SignInPage(page) {
            Section {
                Text("O serviço pede que você entre na página dele, em \(safe.host). Use uma conta que tenha só o que os agentes precisam.")
                Button("Abrir a página de entrada", systemImage: "safari") { openURL(safe.url) }
                HStack(spacing: 10) {
                    ProgressView()
                    Text("Esperando você entrar…").font(.footnote).foregroundStyle(Theme.text3)
                }
            } footer: { Text("Abre no navegador do celular. Se a página do servidor pedir, no fim, toque em “Abrir no app”. Quando a entrada terminar, esta tela fecha sozinha. O link vale por 10 minutos. Se o serviço recusar, feche e comece de novo.") }
        } else {
            Section { Text("O serviço deu uma página de entrada que não é um endereço https seguro, então o app não abre. Nada foi conectado.").foregroundStyle(Theme.danger) }
        }
    }
}

private struct ServiceCatalogList: View {
    let pick: (ServiceTarget?) -> Void
    @State private var query = ""

    var body: some View {
        let all = ServiceCatalog.shared, found = all.search(query)
        List {
            Section { Button("Conectar pelo endereço", systemImage: "link") { pick(.address) } }.listRowBackground(Theme.panel)
            if found.isEmpty {
                Section { Text("Nada com “\(query.trimmingCharacters(in: .whitespaces))” aqui. Se o serviço tem um servidor MCP, conecte pelo endereço.").foregroundStyle(Theme.text2) }
                    .listRowBackground(Theme.panel)
            }
            ForEach(all.categories) { k in
                let items = found.filter { $0.category == k.id }
                if !items.isEmpty {
                    Section(k.name) { ForEach(items) { s in Button { pick(.service(s)) } label: { row(s) }.buttonStyle(.plain) } }.listRowBackground(Theme.panel)
                }
            }
        }
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Buscar conectores")
        .autocorrectionDisabled()
    }

    private func row(_ s: CatalogService) -> some View {
        HStack(spacing: 12) {
            ServiceMark(name: s.name, category: s.category)
            VStack(alignment: .leading, spacing: 2) {
                Text(s.name).font(.body.weight(.medium)).foregroundStyle(Theme.text)
                Text(s.about).font(.caption).foregroundStyle(Theme.text3).lineLimit(2)
            }
            Spacer()
            Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(Theme.text3)
        }
        .contentShape(Rectangle())
    }
}
