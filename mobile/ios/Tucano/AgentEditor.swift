import SwiftUI
import TucanoCore
import UIKit

extension AiCatalog {
    /// The server's list of models, as the app carries it (Resources/ai-catalog.json).
    static let shared: AiCatalog = {
        guard let url = Bundle.main.url(forResource: "ai-catalog", withExtension: "json"), let data = try? Data(contentsOf: url) else { return AiCatalog() }
        return (try? AiCatalog(data)) ?? AiCatalog()
    }()
}

/// The drawn characters an agent can take (Open Bot Avatar's starters and gallery, MIT), as the desktop offers them.
enum Characters {
    static let all: [JSON] = {
        guard let url = Bundle.main.url(forResource: "avatars", withExtension: "json"), let data = try? Data(contentsOf: url),
              case .array(let list)? = try? JSONDecoder().decode(JSON.self, from: data) else { return [] }
        return list
    }()
    static func id(_ def: JSON?) -> String? { if case .object(let o)? = def { return o["id"]?.plain } else { return nil } }
    static func name(_ def: JSON) -> String { if case .object(let o) = def { return o["name"]?.plain ?? "" } else { return "" } }
}

/// Making an agent, or changing one: who it is, how it looks, what it runs on, where it talks. Only
/// what the server keeps of an agent, and only what changed is sent.
struct AgentEditor: View {
    var existing: Agent?
    var job = "" // what the person said the new agent will do: a draft is made of it at once
    var first = false // the installation's first agent
    var created: (String?) -> Void = { _ in } // made: its id, or nil when this person doesn't see it yet
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss

    @State private var form = AgentForm()
    @State private var was: AgentFields? // as it opened, to know what changed
    @State private var handleTyped = false
    @State private var options: AiOptions?
    @State private var unread = false // what is connected here couldn't be read
    @State private var asked = "" // the job, as typed here
    @State private var writing: Task<Void, Never>?
    @State private var picking = false
    @State private var busy = false
    @State private var error: String?
    @State private var archiving = false
    @State private var replacing: Overwrite? // what someone else changed too, as it is now
    @State private var known: [AgentFields.Known] = [] // what the person chose to replace, and what this form saved itself, or may have
    @State private var taken: Taken? // the server refused this name or handle
    @FocusState private var naming: Bool

    private struct Overwrite { let fields: [AgentFields.Sent]; let theirs: AgentFields }
    private struct Taken { let why: String; let name: String; let handle: String }

    private var f: AgentFields {
        get { form.fields }
        // While it is saved nothing moves: what isn't sent would be lost when the form closes.
        nonmutating set { if !busy { form.fields = newValue } }
    }
    private func field<V>(_ path: WritableKeyPath<AgentFields, V>) -> Binding<V> { Binding(get: { f[keyPath: path] }, set: { f[keyPath: path] = $0 }) }
    /// The agent as it is now, not as it was when the form opened.
    private var current: Agent? { existing.map { store.agent($0.id) ?? $0 } }
    private var testing: Bool { current.map(\.inTest) ?? (store.testsAgents(first: first) && f.testing) }
    /// Who may no longer do this, or was signed out, stops seeing the form.
    private var allowed: Bool { current.map { store.offers($0) == .edit } ?? store.managesAgents }

    /// The team's colors, each by its name.
    private static var colors: [(id: String, name: String)] { [
        ("sky", String(localized: "Azul")), ("indigo", String(localized: "Índigo")), ("violet", String(localized: "Violeta")), ("rose", String(localized: "Rosa")),
        ("amber", String(localized: "Âmbar")), ("green", String(localized: "Verde")), ("teal", String(localized: "Verde-água")), ("graphite", String(localized: "Grafite")),
    ] }
    private static var efforts: [(id: String, label: String)] { [("low", String(localized: "Baixo")), ("medium", String(localized: "Médio")), ("high", String(localized: "Alto"))] }
    static func effortName(_ id: String) -> String { efforts.first { $0.id == id }?.label ?? id }

    // Keep the original swatch selectable, even when it overrides the same named preset.
    private var custom: String? { was?.look.customColor }
    private var colors: [(id: String, name: String)] { (custom.map { [($0, String(localized: "Cor própria"))] } ?? []) + Self.colors }
    private var color: String { f.look.customColor ?? f.look.color }
    private var tint: String { color == custom ? color : Theme.hex(color) }

    var body: some View {
        NavigationStack {
            Form {
                Group {
                    look
                    Section {
                        TextField("Nome", text: limited(\.name, AgentLimits.name)).font(.headline).focused($naming)
                            .onChange(of: f.name) { if !handleTyped && existing == nil { f.handle = AgentHandle.from(f.name) } }
                        HStack(spacing: 2) {
                            Text("@").foregroundStyle(Theme.text3)
                            TextField("apelido", text: Binding(get: { f.handle }, set: { new in
                                guard !busy, new != f.handle else { return }
                                f.handle = new.lowercased(); handleTyped = true
                            }))
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                        }
                        TextField("Papel (ex.: Revisora e QA)", text: limited(\.role, AgentLimits.role))
                    } footer: {
                        if let e = whoError { Text(e).foregroundStyle(Theme.danger) }
                    }
                    if existing == nil, store.draftsAgents { drafts }
                    Section("Como trabalha") {
                        TextEditor(text: limited(\.instructions, AgentLimits.instructions)).frame(minHeight: 140)
                            .overlay(alignment: .topLeading) { if f.instructions.isEmpty { Text("O que ele faz, como, o que evita…").foregroundStyle(Theme.text3).padding(.top, 8).padding(.leading, 5).allowsHitTesting(false) } }
                    }
                    if let options { if options.offers(was?.ai) { model(options) } } else if unread {
                        Section("Modelo") { Text("Não consegui carregar os modelos. O agente continua com o que tem.").foregroundStyle(Theme.text2) }
                    }
                    if store.serves("wiki") || (existing != nil && store.isAdmin) {
                        Section {
                            if store.serves("wiki") {
                                if let choices = was?.wikiChoices, !choices.isEmpty {
                                    Picker("Wiki da equipe", selection: field(\.wiki)) { ForEach(choices, id: \.self) { Text(Self.wikiName($0)).tag($0) } }
                                } else {
                                    Toggle("Permitir que este agente consulte a wiki da equipe pelo serviço de IA", isOn: Binding(get: { f.readsWiki }, set: { f.take(wiki: $0) }))
                                }
                            }
                            if existing != nil, store.isAdmin { Toggle("Abrir páginas da web", isOn: field(\.web)) }
                        } header: { Text("O que pode usar") } footer: {
                            if store.serves("wiki"), !f.wikiKnown { Text("O app não conhece a escolha atual deste agente sobre a wiki. Ela fica como está até você mudar aqui.") }
                        }
                    }
                    if existing == nil, store.testsAgents(first: first) { Section { TestFirst(testing: field(\.testing)) } }
                    if !channels.isEmpty {
                        Section {
                            ForEach(channels) { c in
                                Toggle("# \(c.name)", isOn: Binding(get: { !testing && f.channels.contains(c.id) }, set: { on in if on { f.channels.insert(c.id) } else { f.channels.remove(c.id) } }))
                            }
                            .disabled(testing)
                        } header: { Text("Canais") } footer: {
                            if testing { Text("Este agente está em teste. Ele só entra em canais depois de liberado para a equipe.") }
                        }
                    }
                    if let a = existing, store.serves("archiveAgent") {
                        Section {
                            Button("Arquivar \(a.name)", role: .destructive) { archiving = true }
                        } footer: {
                            Text("Sai do time: as respostas em andamento param e as rotinas desligam. Dá pra trazer de volta.")
                        }
                    }
                }
                .disabled(busy) // not the form, which still scrolls
            }
            .scrollContentBackground(.hidden).background(Theme.bg)
            .navigationTitle(existing.map { String(localized: "Editar \($0.name)") } ?? String(localized: "Novo agente"))
            .navigationBarTitleDisplayMode(.inline)
            .discardGuard(dirty: was != nil && (f != was || asked != job), busy: busy)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { SavingButton(existing == nil ? "Criar" : "Salvar", busy: busy, disabled: !canSave) { Task { await save() } } }
            }
            // Here, not at the bottom of a long form: a save that didn't go through has to be seen.
            .alert("Não deu certo", isPresented: Binding(get: { error != nil }, set: { if !$0 { error = nil } })) {
                Button("OK", role: .cancel) {}
            } message: { Text(error ?? "") }
            .alert("Este agente mudou", isPresented: Binding(get: { replacing != nil }, set: { if !$0 { replacing = nil } }), presenting: replacing) { other in
                Button("Cancelar", role: .cancel) {}
                Button("Salvar o meu", role: .destructive) { Task { known.append(.init(other.theirs, only: other.fields)); await save() } }
            } message: { other in
                Text("Alguém mudou isto enquanto você editava: \(other.fields.map(Self.fieldName).joined(separator: ", ")). Salvar troca o da outra pessoa pelo seu.")
            }
            .sheet(isPresented: $picking) { CharacterPicker(color: tint, selected: Binding(get: { f.look.avatar }, set: { f.look.take(avatar: $0) }), locked: busy) }
            .confirmationDialog("", isPresented: $archiving) {
                if let a = existing {
                    Button("Arquivar", role: .destructive) {
                        guard !busy else { return }
                        Task {
                            do { try await store.archiveAgent(a.id, true); dismiss() } catch { self.error = error.localizedDescription }
                        }
                    }
                }
            }
        }
        .tint(Theme.accent)
        .onAppear(perform: fill)
        .onChange(of: allowed, initial: true) { if !$1 { dismiss() } }
        // Brings what is said of the name into view, once its field takes the cursor again.
        .onChange(of: busy) { if !$1, taken != nil { naming = true } }
        .onDisappear { writing?.cancel() }
        // Without them the model stays as it is: the rest of the form doesn't wait.
        .task(id: "\(store.aiRevision)\(store.phase == .live)") { await readOptions() }
        #if DEBUG
        .task { if ProcessInfo.processInfo.environment["TUCANO_EDIT"] == "pick" { try? await Task.sleep(nanoseconds: 800_000_000); picking = true } }
        #endif
    }

    /// How it looks: the character (tap to pick) and its color.
    private var look: some View {
        Section {
            VStack(spacing: 10) {
                Button { picking = true } label: { preview }.buttonStyle(.plain)
                Text("Toque pra escolher o personagem").font(.caption).foregroundStyle(Theme.text3)
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 10) {
                        ForEach(colors, id: \.id) { c in
                            Button { withAnimation(.spring(duration: 0.25)) { f.look.take(color: c.id) }; UISelectionFeedbackGenerator().selectionChanged() } label: {
                                Circle().fill(Theme.agent(c.id, custom: c.id == custom ? c.id : nil)).frame(width: 30, height: 30)
                                    .overlay { if c.id == color { Circle().strokeBorder(Theme.text, lineWidth: 2.5).padding(-4) } }
                                    .padding(4)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(c.name)
                            .accessibilityAddTraits(c.id == color ? .isSelected : [])
                        }
                    }
                    .padding(.horizontal, 4)
                }
            }
            .frame(maxWidth: .infinity)
            .listRowBackground(Color.clear)
        }
    }

    /// The job in the person's words, and an AI service writing the role and the instructions from it.
    private var drafts: some View {
        Section {
            TextField("Ex.: responder dúvidas de clientes sobre prazos e trocas", text: Binding(get: { asked }, set: { if !busy { asked = $0.clipped(to: AgentLimits.job.upperBound) } }), axis: .vertical)
                .lineLimit(3...8).disabled(form.drafting)
            Button(action: writeDraft) {
                HStack {
                    Label(form.drafting ? "Escrevendo o rascunho…" : form.draft == nil ? "Escrever um rascunho" : "Escrever outro rascunho", systemImage: "sparkles")
                    if form.drafting { Spacer(); ProgressView() }
                }
            }
            .disabled(form.drafting || !JobDraft.takes(asked))
            if form.drafting { Button("Parar de esperar", action: leaveDraft) }
        } header: { Text("O que ele vai fazer") } footer: {
            VStack(alignment: .leading, spacing: 4) {
                if form.draft == nil { Text("Uma IA escreve o papel e as instruções, e você ajusta antes de criar.") }
                if form.kept { Text("O que você escreveu enquanto isso ficou no lugar do rascunho.") }
                if !form.drafting, !(f.role + f.instructions).isEmpty { Text("Um novo rascunho troca o papel e as instruções abaixo.") }
                if let draft = form.draft, !draft.access.isEmpty {
                    Text("Parece precisar de acesso a:")
                    ForEach(Array(draft.access.enumerated()), id: \.offset) { Text(Self.need($0.element)) }
                }
            }
        }
    }

    private func model(_ options: AiOptions) -> some View {
        let takes = options.efforts(.shared, now: f.ai)
        return Section {
            Picker("Modelo", selection: field(\.ai)) {
                ForEach(options.entries(.shared, now: was?.ai)) { Text(Self.label($0)).tag($0.value) }
            }
            if takes.count > 1 {
                Picker("Esforço", selection: field(\.effort)) {
                    ForEach(Self.efforts.filter { takes.contains($0.id) || $0.id == f.effort }, id: \.id) { Text($0.label).tag($0.id) }
                }
            }
        } header: { Text("Modelo") } footer: {
            if let note = options.note(f.ai) { Text(Self.told(note)).foregroundStyle(Theme.warn) }
        }
    }

    /// Why someone gets no answer from the model chosen, as the page says it.
    private static func told(_ note: AiOptions.Note) -> String {
        switch note {
        case .gone: String(localized: "O provedor deste agente não está conectado, então ele não responde. Escolha outro modelo ou peça a um administrador para conectar.")
        case .nobody(let name): String(localized: "\(name) não está respondendo a ninguém agora, então este agente não responde. Escolha outro modelo.")
        case .signedOut(let name): String(localized: "\(name) precisa que quem conectou a conta entre de novo, então este agente não responde. Você também pode escolher outro modelo.")
        case .onlyYou(let name): String(localized: "\(name) responde só a você. As outras pessoas ficam sem resposta deste agente.")
        case .onlyOne(let name): String(localized: "\(name) responde só à pessoa que conectou a conta. Todas as outras ficam sem resposta deste agente, inclusive você.")
        case .unset: String(localized: "Nenhum modelo padrão foi definido aqui, então este agente não responde. Escolha um modelo.")
        }
    }

    private func readOptions() async {
        guard store.serves("aiOptions") else { return }
        let read = try? await store.aiOptions()
        guard !Task.isCancelled else { return } // a newer one is on its way
        if let read { options = read }
        unread = read == nil
    }

    private static func label(_ e: AiEntry) -> String {
        if e.value == nil { return e.name.isEmpty ? String(localized: "Padrão") : String(localized: "Padrão (\(e.name))") }
        return e.gone ? String(localized: "\(e.name) · não conectado") : "\(e.name) · \(e.from)"
    }

    /// What a draft says the job seems to need. It gives access to nothing.
    private static func need(_ n: JobDraft.Need) -> String {
        switch n.kind {
        case "wiki": String(localized: "Wiki: \(n.what)")
        case "documents": String(localized: "Documentos: \(n.what)")
        default: String(localized: "Conectores: \(n.what)")
        }
    }

    private static func wikiName(_ choice: String) -> String {
        switch choice {
        case "none": String(localized: "Não consulta")
        case "read": String(localized: "Consulta")
        default: String(localized: "Fica como está")
        }
    }

    /// What the form calls a field that someone else changed too.
    private static func fieldName(_ field: AgentFields.Sent) -> String {
        switch field {
        case .name: String(localized: "Nome")
        case .handle: String(localized: "Apelido")
        case .role: String(localized: "Papel")
        case .instructions: String(localized: "Instruções")
        case .look: String(localized: "Aparência")
        case .effort: String(localized: "Esforço")
        case .web: String(localized: "Web")
        case .wiki: String(localized: "Wiki")
        case .ai: String(localized: "Modelo")
        }
    }

    private var channels: [Conversation] {
        store.serves("setChannelMembers") ? store.conversations.filter(store.editsChannel).sorted { $0.name < $1.name } : []
    }

    private func limited(_ field: WritableKeyPath<AgentFields, String>, _ most: Int) -> Binding<String> {
        Binding(get: { f[keyPath: field] }, set: { f[keyPath: field] = $0.clipped(to: most) })
    }

    private var preview: some View {
        ZStack {
            Circle().fill(LinearGradient(colors: [Theme.agent(color, custom: tint).opacity(0.35), Theme.agent(color, custom: tint).opacity(0.1)], startPoint: .top, endPoint: .bottom))
            if let avatar = f.look.avatar {
                LiveAvatar(definition: avatar, color: tint).padding(14).allowsHitTesting(false).id((Characters.id(avatar) ?? "") + color)
            } else {
                RoundedRectangle(cornerRadius: 21, style: .continuous).fill(Theme.agent(color, custom: tint)).frame(width: 70, height: 70).overlay { HStack(spacing: 11) { eye; eye }.offset(y: -3) }
            }
        }
        .frame(width: 130, height: 130)
        .overlay(alignment: .bottomTrailing) {
            Image(systemName: "paintbrush.pointed.fill").font(.system(size: 13, weight: .bold)).foregroundStyle(.white).frame(width: 34, height: 34).background(Theme.accent, in: Circle()).overlay(Circle().strokeBorder(Theme.bg, lineWidth: 3))
        }
    }

    private var eye: some View { RoundedRectangle(cornerRadius: 4, style: .continuous).fill(.white).frame(width: 9, height: 15) }

    /// One made by a call whose answer never came is this same agent: saving again goes on with it.
    private var id: String? { existing?.id ?? store.madeBefore(f.name)?.id }
    private var whoError: String? {
        // While it is being made, the agent that already arrived isn't another one with this name.
        if busy { return nil }
        return switch f.problem(since: was ?? f, of: id, among: store.agents) {
        case nil: taken?.name == f.name && taken?.handle == f.handle ? taken?.why : nil
        case .nameTaken: String(localized: "Já existe um agente com esse nome.")
        case .handle(.invalid): String(localized: "Escolha um apelido com 2 a 32 letras minúsculas, números, - ou _.")
        case .handle(.taken): String(localized: "@\(f.handle) já existe.")
        }
    }

    private var canSave: Bool { was.map { form.saves(since: $0, of: id, among: store.agents) } ?? false }

    private func fill() {
        guard was == nil else { return } // back from the character picker
        if let a = existing { f = AgentFields(a, in: store.conversations); handleTyped = true } else { f = .firstAsked }
        was = f
        asked = job
        if existing == nil, store.draftsAgents { writeDraft() }
    }

    private func writeDraft() {
        guard !busy, !form.drafting, JobDraft.takes(asked) else { return }
        let turn = form.ask()
        writing = Task {
            do {
                let d = try await store.draftAgent(asked, ai: f.ai)
                if !Task.isCancelled { form.take(d, turn) }
            } catch { if !Task.isCancelled, form.waits(for: turn) { self.error = error.localizedDescription } }
            form.drop(turn)
        }
    }

    /// The server may still be writing it: what it brings changes nothing here.
    private func leaveDraft() {
        writing?.cancel()
        form.drop()
    }

    private func save() async {
        guard let was, !busy, !form.drafting else { return }
        if let current {
            let fields = f.overwritten(current, since: was, known: known)
            if !fields.isEmpty { replacing = Overwrite(fields: fields, theirs: AgentFields(current, in: [])); return }
        }
        taken = nil
        let now = f
        busy = true
        defer { busy = false }
        do {
            var made: String?
            if let a = existing { try await store.updateAgent(a.id, from: was, to: now) { known.append(.init(now)) } } else { made = try await store.createAgent(now, handleTyped: handleTyped, first: first) }
            guard allowed else { return } // closed meanwhile: the person stays where they are
            if existing == nil { created(made) }
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            dismiss()
        } catch let e as NameTaken {
            taken = Taken(why: e.why, name: now.name, handle: now.handle)
        } catch { self.error = error.localizedDescription }
    }
}

/// The characters, in the agent's color: tap one to take it.
struct CharacterPicker: View {
    let color: String
    @Binding var selected: JSON?
    var locked = false // the agent is being saved
    @Environment(\.dismiss) private var dismiss
    @State private var art = AvatarArt.shared
    private let columns = [GridItem(.adaptive(minimum: 92), spacing: 12)]

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVGrid(columns: columns, spacing: 12) {
                    tile(nil)
                    ForEach(Array(Characters.all.enumerated()), id: \.offset) { _, def in tile(def) }
                }
                .padding(16)
                .disabled(locked)
            }
            .background(Theme.bg)
            .navigationTitle("Personagem")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Pronto") { dismiss() } } }
        }
        .tint(Theme.accent)
        .presentationDetents([.medium, .large])
    }

    private func tile(_ def: JSON?) -> some View {
        let on = Characters.id(def) == Characters.id(selected)
        return Button {
            UISelectionFeedbackGenerator().selectionChanged()
            selected = def
        } label: {
            VStack(spacing: 4) {
                Group {
                    if let def, let img = art.image(def, color: color) { Image(uiImage: img).resizable().scaledToFit() }
                    else if def == nil { Image(systemName: "face.smiling").font(.system(size: 34)).foregroundStyle(Theme.text3) }
                    else { ProgressView() }
                }
                .frame(width: 64, height: 64)
                Text(def.map(Characters.name) ?? String(localized: "Rosto simples")).font(.caption2).foregroundStyle(Theme.text2).lineLimit(1)
            }
            .frame(maxWidth: .infinity).padding(.vertical, 10)
            .background(on ? Theme.accentSoft : Theme.panel, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(on ? Theme.accent : Theme.border, lineWidth: on ? 2 : 1))
        }
        .buttonStyle(.plain)
    }
}
