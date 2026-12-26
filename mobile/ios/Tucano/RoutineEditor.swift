import SwiftUI
import TucanoCore
import UIKit

/// A routine, made or changed: who does it, where it posts, what it's asked, and when:
/// at set times, or when something new shows up in a connector.
struct RoutineEditor: View {
    var existing: Routine?
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss

    @State private var fields = RoutineFields()
    @State private var partial: ServerClock? // saved, and still to go once more by the clock that save told
    @State private var check: String?
    @State private var error: String?
    @State private var busy = false
    @State private var deleting = false
    @State private var start: RoutineFields? // as it opened, to know what changed
    @State private var sources: SourcesShelf?

    private var form: RoutineForm { RoutineForm(existing) }
    private let dayNames = Calendar.current.veryShortWeekdaySymbols // Sunday first, in the app's language

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Nome (ex.: Resumo da manhã)", text: $fields.name).font(.headline)
                    Picker("Quem faz", selection: $fields.agentId) {
                        ForEach(store.team) { a in Text(a.name).tag(a.id) }
                    }
                    Picker("Onde posta", selection: $fields.place) {
                        Text("Conversa direta").tag("dm")
                        ForEach(channels) { c in Text("# \(c.name)").tag(c.id) }
                    }
                }
                Section("O que pedir") {
                    TextEditor(text: $fields.prompt).frame(minHeight: 110)
                        .overlay(alignment: .topLeading) { if fields.prompt.isEmpty { Text("Ex.: Resuma os e-mails importantes de ontem.").foregroundStyle(Theme.text3).padding(.top, 8).padding(.leading, 5).allowsHitTesting(false) } }
                }
                if form.keepsSchedule {
                    Section("Quando") {
                        Text("Este agendamento avançado será mantido. Para alterar os horários, abra o Tucano completo.").font(.callout)
                        if let at = existing?.nextAt { Text(Date(timeIntervalSince1970: at / 1000).formatted()) }
                    }
                } else {
                    Section {
                        Picker("Quando", selection: $fields.when) {
                            Text("Em horários").tag(RoutineFields.When.time)
                            Text("Quando algo acontecer").tag(RoutineFields.When.poll)
                        }
                        .pickerStyle(.segmented)
                        .listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets())
                        if fields.when == .time {
                            DatePicker("Hora", selection: time, displayedComponents: .hourAndMinute)
                            HStack(spacing: 6) {
                                ForEach(0..<7, id: \.self) { d in
                                    let on = fields.days.contains(d)
                                    Text(dayNames[d]).font(.subheadline.weight(.semibold))
                                        .frame(maxWidth: .infinity, minHeight: 36)
                                        .foregroundStyle(on ? .white : Theme.text2)
                                        .background(on ? Theme.accent : Theme.bg, in: Circle())
                                        .onTapGesture {
                                            UISelectionFeedbackGenerator().selectionChanged()
                                            if on { fields.days.remove(d) } else { fields.days.insert(d) }
                                        }
                                }
                            }
                            Toggle("Só uma vez", isOn: $fields.once)
                            if fields.enabled && !fields.days.isEmpty {
                                VStack(alignment: .leading, spacing: 5) {
                                    Text("Previsão no horário local").font(.subheadline.weight(.semibold))
                                    ForEach(RoutineClock.upcoming(days: fields.days, minutes: fields.time, once: fields.once), id: \.self) { date in
                                        Text(date.formatted(.dateTime.weekday().day().month().hour().minute()))
                                    }
                                }.font(.callout).foregroundStyle(Theme.text2)
                            }
                        } else {
                            Picker("Conector", selection: $fields.connectorId) {
                                Text("Escolha").tag("")
                                ForEach(store.connectors) { c in Text(c.name).tag(c.id) }
                            }
                            if let c = store.connectors.first(where: { $0.id == fields.connectorId }) {
                                Picker("Ferramenta de leitura", selection: $fields.tool) {
                                    Text("Escolha").tag("")
                                    ForEach(c.tools.filter { $0.cls == "read" && $0.enabled }) { t in Text(t.name).tag(t.name) }
                                }
                            }
                            Picker("Olhar a cada", selection: $fields.every) { ForEach([1, 5, 15, 60], id: \.self) { Text($0 == 60 ? "1 hora" : "\($0) min").tag($0) } }
                            VStack(alignment: .leading, spacing: 4) {
                                Text("Filtro (JSON)").font(.caption).foregroundStyle(Theme.text3)
                                TextField("{\"label\": \"agente\"}", text: $fields.args, axis: .vertical).font(.system(.callout, design: .monospaced)).textInputAutocapitalization(.never).autocorrectionDisabled()
                                if RoutineForm.args(fields.args) == nil { Text("JSON inválido: use um objeto, ex.: {\"state\": \"Todo\"}").font(.caption).foregroundStyle(Theme.danger) }
                            }
                            if store.serves("checkTrigger") {
                                Button("Testar agora", systemImage: "magnifyingglass") { Task { await test() } }.disabled(form.trigger(fields) == nil)
                                if let check { Text(check).font(.caption).foregroundStyle(Theme.text2) }
                            }
                        }
                    } header: { Text("Quando") } footer: {
                        if fields.when == .poll { Text("O Tucano olha o conector de tempos em tempos; cada item novo vira um pedido pro agente.") }
                    }
                }
                RoutineSourcesSection(shelf: sources)
                Section { Toggle("Ligada", isOn: $fields.enabled) }
                if let error { Section { Text(error).foregroundStyle(Theme.danger) } }
                if existing != nil {
                    Section { Button("Apagar rotina", role: .destructive) { deleting = true } }
                }
            }
            .scrollContentBackground(.hidden).background(Theme.bg)
            .navigationTitle(existing == nil ? "Nova rotina" : "Rotina").navigationBarTitleDisplayMode(.inline)
            .routineSources($sources, of: existing)
            .discardGuard(dirty: start != nil && fields != start, busy: busy)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { SavingButton("Salvar", busy: busy, disabled: !form.canSave(fields)) { Task { await save() } } }
            }
            .confirmationDialog("Apagar \(fields.name)?", isPresented: $deleting, titleVisibility: .visible) {
                Button("Apagar", role: .destructive) {
                    Task {
                        do { if let r = existing { try await store.removeRoutine(r.id) }; dismiss() } catch { self.error = error.localizedDescription }
                    }
                }
            }
        }
        .tint(Theme.accent)
        .onAppear(perform: fill)
        .onChange(of: fields.agentId) { if fields.place != "dm" && !channels.contains(where: { $0.id == fields.place }) { fields.place = "dm" } }
    }

    /// The channels the chosen agent is in: a routine posts only where its agent is.
    private var channels: [Conversation] { store.conversations.filter { $0.isChannel && $0.members.contains(fields.agentId) }.sorted { $0.name < $1.name } }

    private func isChannel(_ id: String) -> Bool { store.conversation(id)?.isChannel == true }

    /// The time, on a day the picker can hold.
    private var time: Binding<Date> {
        Binding {
            Calendar.current.date(bySettingHour: fields.time / 60, minute: fields.time % 60, second: 0, of: .now) ?? .now
        } set: {
            let c = Calendar.current.dateComponents([.hour, .minute], from: $0)
            fields.time = (c.hour ?? 9) * 60 + (c.minute ?? 0)
        }
    }

    private func fill() {
        fields = form.opened(firstAgent: store.team.first?.id, isChannel: isChannel, routines: store.routines)
        start = fields
    }

    private func save() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        error = nil
        let form = form, f = fields
        do {
            var conversation = form.conversation(f, isChannel: isChannel)
            if conversation == nil, let a = store.agent(f.agentId) { conversation = await store.dm(with: a) }
            guard let conversation else { throw Refusal(String(localized: "Não consegui abrir a conversa com esse agente.")) }
            let clock = partial ?? form.clock(store.routines)
            let answer = try await store.request(.saveRoutine(form.routine(f, in: conversation, by: clock)))
            if let moved = form.moved(answer, f, by: clock) {
                partial = moved
                try await store.request(.saveRoutine(form.routine(f, in: conversation, by: moved)))
            }
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            dismiss()
        } catch { self.error = partial == nil ? error.localizedDescription : String(localized: "Rotina salva. Falta ajustar o horário. Salve de novo para concluir.") }
    }

    private func test() async {
        guard let trigger = form.trigger(fields) else { return }
        check = String(localized: "Olhando…")
        do { check = try await store.checkTrigger(trigger) } catch { check = error.localizedDescription }
    }
}
