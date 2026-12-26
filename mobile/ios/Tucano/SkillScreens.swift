import SwiftUI
import TucanoCore

extension Store {
    /// Who follows a skill, by name; one that left the team says so.
    func followers(_ s: Skill) -> String { s.agents.compactMap { agent($0)?.followerName }.joined(separator: ", ") }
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
            Section(active.isEmpty ? "" : "Em uso") {
                ForEach(active) { s in row(s) }
                if active.isEmpty {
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
        .sheet(isPresented: $adding) { SkillEditor(existing: nil) }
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
            if let skill = library.find(id) { page(skill, library.actions(skill)) }
        }
        .navigationBarTitleDisplayMode(.inline)
        .tint(Theme.accent)
        .sheet(item: $editing) { SkillEditor(existing: $0) }
        .confirmationDialog("Apagar \(removing?.name ?? "")?", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), titleVisibility: .visible, presenting: removing) { s in
            Button("Apagar", role: .destructive) { change({ await store.removeSkill(s) }, done: { closeRoute(.skill(s.id)) }) }
        }
        .onChange(of: store.isAdmin) { _, admin in if !admin { editing = nil; removing = nil } }
    }

    private func page(_ s: Skill, _ actions: [SkillAction]) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                VStack(alignment: .leading, spacing: 6) {
                    Text(s.name).font(.title2.bold().monospaced())
                    Text(s.description).font(.body).foregroundStyle(Theme.text2)
                    Text(s.agents.isEmpty ? "Todo o time usa" : "Usam: \(store.followers(s))").font(.caption).foregroundStyle(Theme.text3)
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
    private let new: Bool
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var form: SkillForm
    @State private var error: String?
    @State private var busy = false

    init(existing: Skill?) {
        new = existing == nil
        _form = State(initialValue: SkillForm(existing))
    }

    var body: some View {
        let team = form.pickable(store.agents)
        NavigationStack {
            Form {
                Section {
                    TextField("nome-curto", text: $form.name).font(.body.monospaced()).textInputAutocapitalization(.never).autocorrectionDisabled()
                    TextField("Quando usar, numa linha", text: $form.description, axis: .vertical)
                }
                Section("A receita (Markdown)") { TextEditor(text: $form.body).font(.callout.monospaced()).frame(minHeight: 220) }
                Section {
                    Toggle("Todo o time", isOn: Binding(get: { form.everyone }, set: { form.forEveryone($0, store.agents) })).disabled(form.everyone && team.isEmpty)
                    if !form.everyone {
                        ForEach(team) { a in
                            Toggle(a.followerName, isOn: Binding(get: { form.agents.contains(a.id) }, set: { if $0 != form.agents.contains(a.id) { form.flip(a.id, store.agents) } }))
                                .disabled(form.isLast(a.id, store.agents))
                        }
                    }
                } header: { Text("Quem usa") } footer: { if !form.everyone { Text("Pelo menos um agente usa a skill.") } }
                if let error { Section { Text(error).foregroundStyle(Theme.danger) } }
            }
            .scrollContentBackground(.hidden).background(Theme.bg)
            .navigationTitle(new ? "Nova skill" : "Editar skill").navigationBarTitleDisplayMode(.inline)
            .discardGuard(dirty: form.dirty, busy: busy)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { SavingButton("Salvar", busy: busy, disabled: !form.ready) { save() } }
            }
        }
        .tint(Theme.accent)
    }

    private func save() {
        guard !busy else { return }
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do { try await store.saveSkill(form); dismiss() } catch { self.error = error.localizedDescription }
        }
    }
}
