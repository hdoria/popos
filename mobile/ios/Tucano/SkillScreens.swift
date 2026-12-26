import SwiftUI
import TucanoCore

extension Store {
    /// Who follows a skill, by name; one that left the team says so.
    func followers(_ s: Skill) -> String { s.agents.compactMap { agent($0)?.followerName }.joined(separator: ", ") }
    func users(_ s: Skill) -> String { s.agents.isEmpty ? String(localized: "Todo o time usa") : String(localized: "Usam: \(followers(s))") }
}

extension Agent {
    var followerName: String { archived ? String(localized: "\(name) · Arquivado") : name }
}

/// Takes a screen out of the tab it is in (Root).
struct CloseRoute {
    var paths: Binding<[[Route]]>?
    @MainActor func callAsFunction(_ gone: Route) {
        guard let paths, paths.wrappedValue.contains(where: { $0.contains(gone) }) else { return }
        paths.wrappedValue = paths.wrappedValue.closing(gone)
    }
}

extension EnvironmentValues {
    @Entry var closeRoute = CloseRoute()
}

/// The skills: recipes the team follows. Everyone reads the ones in use; an admin writes them.
struct SkillsScreen: View {
    @Environment(Store.self) private var store
    @State private var adding = false

    var body: some View {
        let library = store.library
        let (active, archived) = (library.active, library.archived)
        List {
            if library.standing == .failed { LoadFailed { Task { await store.readSkills() } }.listRowBackground(Color.clear) }
            if library.standing == .reading { ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear) }
            Section(active.isEmpty ? "" : "Em uso") {
                ForEach(active) { s in row(s) }
                if active.isEmpty, library.standing == .here {
                    ContentUnavailableView("Nenhuma skill", systemImage: "wand.and.stars", description: Text("Uma skill é uma receita pra um tipo de tarefa (\"como rodar os testes\"). Os agentes leem quando precisam.")).listRowBackground(Color.clear)
                }
            }
            if !archived.isEmpty { Section("Arquivadas") { ForEach(archived) { s in row(s) } } }
        }
        .scrollContentBackground(.hidden).background(Theme.bg)
        .navigationTitle("Skills")
        .toolbar {
            if library.admin {
                ToolbarItem(placement: .primaryAction) {
                    Button { adding = true } label: { Image(systemName: "plus") }.accessibilityLabel("Nova skill")
                }
            }
        }
        .sheet(isPresented: $adding) { SkillEditor(store.skillDesk(nil)) }
        .onChange(of: library.admin) { _, admin in if !admin { adding = false } }
        .task { await store.readSkills() }
        .refreshable { await store.readSkills() }
    }

    private func row(_ s: Skill) -> some View {
        NavigationLink(value: Route.skill(s.id)) {
            VStack(alignment: .leading, spacing: 3) {
                Text(s.name).font(.body.weight(.semibold).monospaced())
                Text(s.description).font(.caption).foregroundStyle(Theme.text2).lineLimit(2)
                Text(s.agents.isEmpty ? String(localized: "Todo o time") : store.followers(s)).font(.caption2).foregroundStyle(Theme.text3)
            }
            .padding(.vertical, 2)
        }
        .listRowBackground(Theme.panel)
    }
}

/// One skill: when to use it, who uses it, the recipe; its versions.
struct SkillScreen: View {
    let id: String
    @Environment(Store.self) private var store
    @Environment(\.closeRoute) private var closeRoute
    // As they were when the person asked: what arrives meanwhile doesn't change what is saved over or deleted.
    @State private var editing: Skill?
    @State private var removing: Skill?
    @State private var retry = 0
    @State private var failed = false
    @State private var versions: [SkillVersion] = []
    @State private var busy = false

    var body: some View {
        let library = store.library
        // The form stays open over a skill that someone deletes meanwhile: what was written isn't lost.
        ZStack {
            Theme.bg.ignoresSafeArea()
            if let skill = library.find(id) { page(skill, library.actions(skill)) } else if !busy { missing(library.standing) }
        }
        .navigationBarTitleDisplayMode(.inline)
        .tint(Theme.accent)
        .sheet(item: $editing) { SkillEditor(store.skillDesk($0)) }
        .confirmationDialog("Apagar \(removing?.name ?? "")?", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), titleVisibility: .visible, presenting: removing) { s in
            Button("Apagar", role: .destructive) { change({ await store.removeSkill(s) }, done: { closeRoute(.skill(s.id)) }) }
        }
        .onChange(of: store.isAdmin) { _, admin in if !admin { editing = nil; removing = nil } }
    }

    /// Where the skill was: it is gone, or no one knows yet.
    @ViewBuilder private func missing(_ standing: SkillsStanding) -> some View {
        switch standing {
        case .reading: ProgressView()
        case .failed: LoadFailed { Task { await store.readSkills() } }
        case .here:
            ContentUnavailableView("Esta skill não está mais aqui", systemImage: "wand.and.stars", description: Text("Ela pode ter sido apagada ou arquivada, ou você não tem mais acesso a ela."))
        }
    }

    private func page(_ s: Skill, _ actions: [SkillAction]) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                VStack(alignment: .leading, spacing: 6) {
                    Text(s.name).font(.title2.bold().monospaced())
                    Text(s.description).font(.body).foregroundStyle(Theme.text2)
                    Text(store.users(s)).font(.caption).foregroundStyle(Theme.text3)
                }
                MarkdownView(text: s.body, size: 15).card()
                if failed {
                    Button("Não consegui carregar as versões. Tentar novamente") { retry += 1 }
                }
                if !versions.isEmpty { history(s) }
            }
            .padding(20)
        }
        .toolbar {
            if !actions.isEmpty {
                ToolbarItem(placement: .primaryAction) {
                    Menu {
                        ForEach(actions, id: \.self) { action in
                            switch action {
                            case .edit: Button("Editar", systemImage: "pencil") { editing = s }
                            case .archive: Button("Arquivar", systemImage: "archivebox") { change { await store.archiveSkill(s, true) } }
                            case .unarchive: Button("Desarquivar", systemImage: "archivebox") { change { await store.archiveSkill(s, false) } }
                            case .remove: Button("Apagar", systemImage: "trash", role: .destructive) { removing = s }
                            }
                        }
                    } label: { Image(systemName: "ellipsis.circle") }
                    .disabled(busy)
                }
            }
        }
        .task(id: "\(s.updatedAt)-\(retry)-\(store.isAdmin)") {
            do {
                let list = try await store.skillVersions(s.id)
                guard !Task.isCancelled else { return }
                versions = list
                failed = false
            } catch { if !Task.isCancelled { failed = true; versions = [] } }
        }
    }

    private func history(_ s: Skill) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Versões").font(.headline)
            ForEach(versions) { v in
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(When.ago(v.at)).font(.subheadline.weight(.medium))
                        Text(store.name(ofPerson: v.by)).font(.caption).foregroundStyle(Theme.text3)
                    }
                    Spacer()
                    if v.text != s.text {
                        Button("Voltar a esta") { change { await store.restoreSkill(s, v) } }
                            .font(.caption.weight(.semibold)).buttonStyle(.bordered).buttonBorderShape(.capsule).controlSize(.small).disabled(busy)
                    }
                }
                .padding(.vertical, 4)
                if v.text != s.text {
                    DisclosureGroup("Comparar com a atual") {
                        Text("Versão anterior").font(.caption.bold())
                        Text(v.text).font(.callout).textSelection(.enabled)
                        Text("Versão atual").font(.caption.bold())
                        Text(s.text).font(.callout).textSelection(.enabled)
                    }
                }
            }
        }
        .card()
    }

    private func change(_ go: @escaping () async -> Bool, done: @escaping () -> Void = {}) {
        guard !busy else { return }
        busy = true
        Task {
            let went = await go()
            busy = false
            if went { done() }
        }
    }
}

/// A skill, written: its name, when to use it, the recipe, and who follows it.
struct SkillEditor: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var desk: SkillDesk

    init(_ desk: SkillDesk) { _desk = State(initialValue: desk) }

    var body: some View {
        let form = desk.form
        let team = form.pickable(store.agents)
        // What a field says doesn't fade by itself when it is disabled, as a toggle does.
        let ink = desk.busy ? Color.secondary : Color.primary
        NavigationStack {
            Form {
                Section {
                    TextField("nome-curto", text: $desk.form.name).font(.body.monospaced()).textInputAutocapitalization(.never).autocorrectionDisabled().foregroundStyle(ink)
                    TextField("Quando usar, numa linha", text: $desk.form.description, axis: .vertical).foregroundStyle(ink)
                }
                .disabled(desk.busy)
                Section("A receita (Markdown)") {
                    TextEditor(text: $desk.form.body).font(.callout.monospaced()).foregroundStyle(ink).frame(minHeight: 220)
                    if form.excess > 0 {
                        Text("Receita longa: \(form.length.formatted()) caracteres, \(form.excess.formatted()) acima do recomendado de \(SkillForm.recommended.formatted()). Recomendamos encurtar; a receita inteira será mantida.")
                            .font(.footnote).foregroundStyle(Theme.warn)
                    }
                }
                .disabled(desk.busy)
                Section {
                    Toggle("Todo o time", isOn: Binding(get: { form.everyone }, set: { desk.form.forEveryone($0, store.agents) })).disabled(form.everyone && team.isEmpty)
                    if !form.everyone {
                        ForEach(team) { a in
                            Toggle(a.followerName, isOn: Binding(get: { form.agents.contains(a.id) }, set: { if $0 != desk.form.agents.contains(a.id) { desk.form.flip(a.id, store.agents) } }))
                                .disabled(form.isLast(a.id, store.agents))
                        }
                    }
                } header: { Text("Quem usa") } footer: { if !form.everyone { Text("Pelo menos um agente usa a skill.") } }
                .disabled(desk.busy)
            }
            .scrollContentBackground(.hidden).background(Theme.bg)
            // Above the form and not in it: it is seen from wherever the form was scrolled to.
            .safeAreaInset(edge: .top, spacing: 0) {
                if let notice = desk.notice { SaveNotice(notice: notice, ready: form.ready) { close { await desk.saveOver() } } }
            }
            .navigationTitle(desk.new ? "Nova skill" : "Editar skill").navigationBarTitleDisplayMode(.inline)
            .discardGuard(dirty: form.dirty, busy: desk.busy)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { SavingButton("Salvar", busy: desk.busy, disabled: !form.ready) { close { await desk.save() } } }
            }
        }
        .tint(Theme.accent)
    }

    private func close(_ saved: @escaping () async -> Bool) {
        Task { if await saved() { dismiss() } }
    }
}

/// Why the form is still open, and the way on when the skill has another version: to see it, or to save over it.
private struct SaveNotice: View {
    let notice: SkillNotice
    let ready: Bool
    let saveOver: () -> Void
    @Environment(Store.self) private var store
    @State private var seeing: Skill?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(words).font(.subheadline).foregroundStyle(Theme.danger).fixedSize(horizontal: false, vertical: true)
            if case .changed(let now) = notice {
                HStack {
                    Button("Ver a versão atual") { seeing = now }
                    Button("Salvar por cima", role: .destructive, action: saveOver).disabled(!ready)
                }
                .font(.subheadline.weight(.semibold)).buttonStyle(.bordered).buttonBorderShape(.capsule)
            }
        }
        .padding(.horizontal, 20).padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.panel)
        .overlay(alignment: .bottom) { Divider() }
        .sheet(item: $seeing) { now in
            NavigationStack {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        Text(store.users(now)).font(.caption).foregroundStyle(Theme.text3)
                        Text(now.text).font(.callout).textSelection(.enabled)
                    }
                    .padding(20).frame(maxWidth: .infinity, alignment: .leading)
                }
                .background(Theme.bg)
                .navigationTitle("Versão atual").navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Fechar") { seeing = nil } } }
            }
            .tint(Theme.accent)
        }
    }

    private var words: String {
        switch notice {
        case .changed(let now) where now.state == "archived":
            String(localized: "Esta skill foi arquivada depois que você abriu o formulário. Nada foi salvo, e o seu texto continua aqui. Salvar por cima também coloca a skill de novo em uso.")
        case .changed:
            String(localized: "Esta skill mudou depois que você abriu o formulário. Nada foi salvo, e o seu texto continua aqui. Salvar por cima troca a versão atual pela sua.")
        case .gone: String(localized: "Esta skill foi apagada depois que você abriu o formulário. Nada foi salvo. Copie o seu texto se quiser guardar.")
        case .lost: String(localized: "A conexão caiu e a skill não foi salva. Tente de novo.")
        case .unsure: String(localized: "A conexão caiu, e não consegui conferir se a skill foi salva. Salve de novo: antes de enviar, o app confere o que ficou no servidor.")
        case .refused(let error): error.localizedDescription
        }
    }
}
