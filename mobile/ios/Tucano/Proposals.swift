import SwiftUI
import TucanoCore
import UIKit

// What an agent proposes (Proposals.tsx): all it would do, and the yes or no of whoever asked. What to show and how it
// ended is the core's to say (TucanoCore/Proposals.swift); here are the words. What comes from the agent goes in a box of
// its own, as plain text, under a name this app gives it: nothing in it can pass for this app, and a link shows where it goes.

private func heading(_ what: Proposed, _ agent: String) -> String {
    switch what {
    case .createChannel: String(localized: "Criar o canal fechado")
    case .createTask: String(localized: "Pôr no seu quadro")
    case .createRoutine: String(localized: "Pôr nas suas rotinas")
    case .createWikiPage: String(localized: "Criar a página da wiki")
    case .editWikiPage: String(localized: "Mudar a página da wiki")
    case .createDocument: String(localized: "Salvar o documento")
    case .remember: String(localized: "Guardar na memória de \(agent)")
    case .servicePropose: String(localized: "Executar em um serviço")
    }
}

private extension CardField.Kind {
    var label: String {
        switch self {
        case .channel: String(localized: "Canal")
        case .topic: String(localized: "Tema")
        case .task: String(localized: "O que é para fazer")
        case .details: String(localized: "Detalhes")
        case .routine: String(localized: "Rotina")
        case .request: String(localized: "O que é pedido a cada vez")
        case .page: String(localized: "Página")
        case .pageText: String(localized: "O que a página diz")
        case .before: String(localized: "Antes")
        case .after: String(localized: "Depois")
        case .document: String(localized: "Documento")
        case .folder: String(localized: "Pasta")
        case .documentText: String(localized: "O que o documento diz")
        case .memory: String(localized: "O que será guardado")
        case .service: String(localized: "Serviço")
        case .action: String(localized: "Ação")
        case .sent: String(localized: "O que será enviado")
        }
    }
}

private extension CardNote {
    func words(_ agent: String) -> String {
        switch self {
        case .channelOnlyYou: String(localized: "Só você vai estar nele, e nada é criado antes da sua aprovação.")
        case .taskByAgent: String(localized: "Quem faz: \(agent), quando você começar a tarefa no quadro.")
        case .taskUnassigned: String(localized: "Ninguém foi escolhido para fazer. Você escolhe no quadro.")
        case .taskOnlyYou: String(localized: "Só você lê o seu quadro, e nada é salvo antes da sua aprovação.")
        case .routineHere: String(localized: "\(agent) responde aqui, por conta própria, nesses horários. A cada vez, lê só este pedido, e não a conversa.")
        case .routineOnlyYou: String(localized: "Só você vê a sua rotina, e nada roda até você aprovar. Você pode mudá-la ou desligá-la em Rotinas.")
        case .pageRest: String(localized: "O resto da página fica como está.")
        case .pageEveryone: String(localized: "Toda a equipe lê a wiki. Nada é salvo antes da sua aprovação.")
        case .documentNoFolder: String(localized: "Você não vê mais a pasta em que ele entraria.")
        case .documentWaits: String(localized: "Nessa pasta, o que você salva aguarda a aprovação de um administrador.")
        case .documentReaders: String(localized: "Quem vê essa pasta pode ler o documento. Nada é salvo antes da sua aprovação.")
        case .memoryHere: String(localized: "Vale só para as próximas respostas nesta conversa, e quem lê a conversa pode ler esta memória. Nada é guardado antes da sua aprovação.")
        case .serviceAccount: String(localized: "Vai com a conta conectada a este serviço, que é a mesma para todos aqui.")
        case .serviceExactly: String(localized: "É exatamente isto que vai para o serviço, uma vez, e só se você aprovar.")
        case .serviceAfterCode: String(localized: "Um agente pode ter rodado código nesta conversa antes deste pedido e lido arquivos enviados aqui. O que está escrito num arquivo pode mudar o pedido, então confira os dados.")
        case .serviceAfterReading: String(localized: "Um agente pode ter lido uma imagem, um PDF ou uma página da web nesta conversa antes deste pedido. O que está escrito ali pode mudar o pedido, então confira os dados.")
        case .serviceAfterBoth: String(localized: "Um agente pode ter rodado código e lido arquivos ou páginas da web nesta conversa antes deste pedido. O que está escrito ali pode mudar o pedido, então confira os dados.")
        }
    }
}

private extension Ending {
    var words: String {
        switch self {
        case .channelDone: String(localized: "Canal criado.")
        case .taskDone: String(localized: "Está no seu quadro.")
        case .routineDone: String(localized: "Está ligada, nas suas rotinas.")
        case .pageDone: String(localized: "Está na wiki.")
        case .documentDone: String(localized: "Está na pasta.")
        case .documentDoneWaits: String(localized: "Foi para a pasta, onde o que você salva aguarda a aprovação de um administrador.")
        case .memoryDone: String(localized: "Guardado. Você pode mudar ou apagar na página Memória.")
        case .serviceDone: String(localized: "O serviço confirmou.")
        case .channelFailed: String(localized: "Nada foi criado: esse nome já é de um canal que você lê.")
        case .taskFailed: String(localized: "Nada foi salvo: seu quadro está cheio. Tire uma tarefa e peça de novo ao agente.")
        case .routineFailed: String(localized: "Nada foi criado: esse agente já tem todas as rotinas que pode rodar, ou a data já passou.")
        case .pageFailed: String(localized: "Nada foi salvo: a wiki já tem uma página com esse título ou não tem espaço para mais páginas.")
        case .pageEditFailed: String(localized: "Nada foi salvo: a wiki não aceitou essa mudança. Peça de novo ao agente.")
        case .documentFailed: String(localized: "Nada foi salvo: não há espaço para mais um arquivo, ou a pasta não aceitou este.")
        case .memoryFailed: String(localized: "Nada foi guardado: este agente já guarda o máximo de memórias desta conversa. Apague uma na página Memória e peça de novo.")
        case .serviceFailed: String(localized: "Não deu certo: não foi possível falar com o serviço, ou ele respondeu com um erro.")
        case .refusedCreated: String(localized: "Você recusou. Nada foi criado.")
        case .refusedSaved: String(localized: "Você recusou. Nada foi salvo.")
        case .refusedKept: String(localized: "Você recusou. Nada foi guardado.")
        case .refusedSent: String(localized: "Você recusou. Nada foi enviado.")
        case .expiredCreated: String(localized: "Expirou sem decisão. Nada foi criado.")
        case .expiredSaved: String(localized: "Expirou sem decisão. Nada foi salvo.")
        case .expiredKept: String(localized: "Expirou sem decisão. Nada foi guardado.")
        case .expiredSent: String(localized: "Expirou sem decisão. Nada foi enviado.")
        case .revokedCreated: String(localized: "Nada foi criado: seu acesso mudou antes da aprovação.")
        case .revokedSaved: String(localized: "Nada foi salvo: o seu acesso, ou o do agente, mudou antes da aprovação.")
        case .revokedKept: String(localized: "Nada foi guardado: seu acesso mudou antes da aprovação.")
        case .revokedSent: String(localized: "Nada foi enviado: o acesso a este serviço mudou antes da execução.")
        case .pageChanged: String(localized: "Nada foi salvo: a página mudou depois que o agente leu. Peça de novo, e ele parte da página como está agora.")
        case .documentChanged: String(localized: "Nada foi salvo: depois da proposta, a pasta foi movida, renomeada ou apagada, ou mudou quem a vê, quem pode mudá-la ou quais agentes a leem. Peça de novo.")
        case .serviceChanged: String(localized: "Nada foi enviado: o serviço mudou esta ferramenta depois da proposta. Peça de novo ao agente.")
        case .serviceRunning: String(localized: "Executando no serviço agora.")
        case .serviceUnknown: String(localized: "O resultado é desconhecido: foi enviado, mas o serviço não confirmou. Confira lá antes de pedir de novo. Não será enviado outra vez.")
        case .serviceReconnected: String(localized: "Nada foi enviado: alguém entrou de novo neste serviço depois da proposta, talvez com outra conta. Peça de novo ao agente.")
        case .serviceBlocked: String(localized: "Nada foi enviado: este serviço, ou o endereço que renova a entrada dele, não está entre os destinos que a sua equipe permite. O dono ou um administrador pode incluir, e aí é só pedir de novo ao agente.")
        case .unseen: String(localized: "Este pedido terminou, mas esta versão do app não mostra como. Confira no computador.")
        }
    }

    /// As asked, or on its way.
    var well: Bool {
        let all: Set<Ending> = [.channelDone, .taskDone, .routineDone, .pageDone, .documentDone, .documentDoneWaits, .memoryDone, .serviceDone, .serviceRunning, .refusedCreated, .refusedSaved, .refusedKept, .refusedSent]
        return all.contains(self)
    }
}

/// "2026-12-31" in words: a day of the calendar, the same wherever this phone is.
private func dayWords(_ date: String) -> String {
    let part = date.split(separator: "-").compactMap { Int($0) }
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = .gmt
    guard part.count == 3, let day = calendar.date(from: DateComponents(year: part[0], month: part[1], day: part[2])) else { return date }
    var style = Date.FormatStyle.dateTime.weekday(.wide).day().month(.wide).year()
    style.timeZone = .gmt
    style.calendar = calendar
    return day.formatted(style)
}

private extension RoutineTimes {
    /// Every time it runs, on the server's clock, which it names.
    func words(_ zone: String) -> String {
        let days = switch on {
        case .everyDay: String(localized: "Todo dia")
        case .weekdays: String(localized: "Seg a sex")
        case .weekends: String(localized: "Fim de semana")
        case .days(let all): all.map { Calendar.current.weekdaySymbols[$0] }.joined(separator: ", ")
        case .monthDay(let day): String(localized: "Todo dia \(day) do mês")
        case .date(let date): String(localized: "Uma vez, \(dayWords(date))")
        }
        let times = at.joined(separator: ", ")
        return String(localized: "\(days) às \(times), pelo relógio do servidor (\(zone))")
    }
}

/// One field: this app's name for it, and what the agent wrote, whole unless `lines` cuts it.
private struct FieldRow: View {
    let field: CardField
    let zone: String
    var lines: Int?

    var body: some View {
        switch field {
        case .due(let day): row(String(localized: "Prazo"), dayWords(day))
        case .when(let times): row(String(localized: "Quando"), times.words(zone))
        case .text(let kind, let text): row(kind.label, text, mono: kind == .sent || kind == .action, nothing: kind == .after && text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
    }

    private func row(_ label: String, _ text: String, mono: Bool = false, nothing: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).font(.footnote.weight(.semibold)).foregroundStyle(Theme.text2)
            if nothing {
                Text("Nada: esse trecho sai da página.").font(.subheadline).foregroundStyle(Theme.text2)
            } else {
                Text(verbatim: text).font(mono ? .footnote.monospaced() : .subheadline).foregroundStyle(Theme.text).textSelection(.enabled).lineLimit(lines)
                    .frame(maxWidth: .infinity, alignment: .leading).fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 12).padding(.vertical, 9)
                    .background(Theme.sunk, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            }
        }
    }
}

/// The words of a proposal that was opened to be read whole.
private struct Opened: Identifiable { let id: Data }

/// All it would do, and the decision. A long one shows its beginning here and opens whole: only there can it be approved,
/// while it says what it said when it was opened.
struct ProposalView: View {
    let reply: AgentReply
    /// The words this view shows whole, in the sheet that was opened to read them.
    var wholeOf: Data?
    /// What it is in a list with, so a tap meant for the one that was in its place decides nothing.
    var among = ""
    /// Whether the card it was decided on stays to say how it ended.
    var staysToTell: () -> Bool = { false }
    var onDecided: () -> Void = {}
    @Environment(Store.self) private var store
    @State private var opened: Opened?
    @State private var editing = false
    @State private var refused: String?
    @State private var standing = Standing()

    var body: some View {
        if let p = reply.proposal {
            // As this person would approve it: in the agent's words, or in theirs once they changed some.
            let own = store.ownWords[p.id].flatMap { p.reworded($0) }.flatMap { $0.texts.isEmpty ? nil : $0 }
            let shown = own?.proposal ?? p
            let words = shown.card?.words
            let sight = shown.sight(opened: wholeOf)
            let cut = sight.lines != nil
            VStack(alignment: .leading, spacing: 10) {
                title(shown)
                if let card = shown.card {
                    ForEach(card.fields, id: \.self) { FieldRow(field: $0, zone: store.serverZone ?? "UTC", lines: sight.lines) }
                    if own != nil { small(String(localized: "Você mudou o texto. Se aprovar, ele vai exatamente como está aqui.")).fontWeight(.semibold) }
                    if !p.waits, p.edited { small(String(localized: "Você mudou o texto antes de aprovar.")) }
                    if !cut { ForEach(card.notes, id: \.self) { small($0.words(name)) } }
                } else if p.waits {
                    small(String(localized: "Este pedido espera a sua decisão, mas esta versão do app não mostra tudo o que ele faria. Decida no computador."))
                }
                if let ending = p.ending {
                    Text(ending.words).font(.subheadline.weight(.semibold)).foregroundStyle(ending.well ? Theme.text : Theme.danger).fixedSize(horizontal: false, vertical: true)
                }
                if let refused { Text(refused).font(.subheadline).foregroundStyle(Theme.danger).fixedSize(horizontal: false, vertical: true) }
                if p.decidable {
                    actions(p, shown, own?.texts ?? [:], approve: sight.approve) { opened = words.map(Opened.init) }.disabled(store.isDeciding(reply)).opacity(store.isDeciding(reply) ? 0.6 : 1)
                } else if cut {
                    Button("Ver tudo") { opened = words.map(Opened.init) }.buttonStyle(.quiet).accessibilityLabel(named(String(localized: "Ver tudo"), shown))
                }
            }
            .sheet(item: $opened) { whole in
                NavigationStack {
                    ScrollView { ProposalView(reply: reply, wholeOf: whole.id, staysToTell: staysToTell) { opened = nil }.padding(20) }
                        .background(Theme.bg)
                        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Fechar") { opened = nil } } }
                }
                .tint(Theme.accent)
            }
            .sheet(isPresented: $editing) { WordsEditor(proposal: p, started: own?.texts ?? [:]) }
            // It says something else now: closed, to be opened and read again.
            .onChange(of: words) { opened = nil }
            .onChange(of: among, initial: true) { standing.seen(among, at: ProcessInfo.processInfo.systemUptime) }
            .onChange(of: p.decidable) { _, can in if !can { editing = false } }
        }
    }

    private var name: String { store.agent(reply.agentId)?.name ?? String(localized: "O agente") }

    private func small(_ words: String) -> some View {
        Text(verbatim: words).font(.footnote).foregroundStyle(Theme.text2).fixedSize(horizontal: false, vertical: true)
    }

    private func title(_ p: ToolProposal) -> some View {
        HStack(spacing: 10) {
            AgentFace(agent: store.agent(reply.agentId), size: 30)
            VStack(alignment: .leading, spacing: 0) {
                if let what = p.what {
                    if p.tool != "remember" { Text(verbatim: name).font(.footnote).foregroundStyle(Theme.text2) }
                    Text(heading(what, name)).font(.subheadline.bold()).foregroundStyle(Theme.text)
                } else {
                    Text(String(localized: "Pedido de \(name)")).font(.subheadline.bold()).foregroundStyle(Theme.text)
                }
            }
            .accessibilityElement(children: .combine).accessibilityAddTraits(.isHeader)
        }
    }

    /// Which one a button is for, to who hears it.
    private func named(_ title: String, _ p: ToolProposal) -> Text {
        guard let what = p.what, let card = p.card else { return Text(verbatim: title) }
        return Text(verbatim: "\(title). \(heading(what, name)): \(card.brief)")
    }

    private func say(_ words: String) { UIAccessibility.post(notification: .announcement, argument: words) }

    @ViewBuilder private func actions(_ p: ToolProposal, _ shown: ToolProposal, _ texts: [String: String], approve: Bool, open: @escaping () -> Void) -> some View {
        HStack(spacing: 8) {
            Button("Recusar") { decide(false, texts) }.accessibilityLabel(named(String(localized: "Recusar"), shown)).buttonStyle(SoftButtonStyle(text: Theme.danger))
            if approve {
                Button("Aprovar") { decide(true, texts) }.accessibilityLabel(named(String(localized: "Aprovar"), shown)).buttonStyle(SoftButtonStyle(color: Theme.action, text: .white))
            } else {
                Button("Ver e aprovar", action: open).accessibilityLabel(named(String(localized: "Ver e aprovar"), shown)).buttonStyle(SoftButtonStyle(color: Theme.action, text: .white))
            }
        }
        if !p.editableTexts.isEmpty { Button("Editar o texto") { editing = true }.accessibilityLabel(named(String(localized: "Editar o texto"), shown)).buttonStyle(.quiet) }
        if !texts.isEmpty { Button("Desfazer minhas mudanças") { store.ownWords[p.id] = nil }.accessibilityLabel(named(String(localized: "Desfazer minhas mudanças"), shown)).buttonStyle(.quiet) }
    }

    private func decide(_ approve: Bool, _ texts: [String: String]) {
        guard standing.takes(at: ProcessInfo.processInfo.systemUptime) else { return }
        refused = nil
        Task {
            do {
                guard let ended = try await store.decide(reply, approve: approve, texts: texts) else { return }
                guard case .ended(let p) = ended, let ending = p.ending else {
                    store.problem = String(localized: "Sua decisão foi enviada, mas não consegui ver como terminou. Confira antes de pedir de novo.")
                    onDecided()
                    return
                }
                if ending.well, approve { UINotificationFeedbackGenerator().notificationOccurred(.success) }
                if staysToTell() || ending.well { say(ending.words) } // a problem is said by the bar that shows it
                if !staysToTell() {
                    if ending.well { store.notice = ending.words } else { store.problem = ending.words }
                }
                onDecided()
            } catch {
                // Said here too: the notice may be under this sheet.
                if wholeOf != nil { refused = error.localizedDescription }
                store.problem = error.localizedDescription
            }
        }
    }
}

/// Other words for it. Nothing here approves: using them goes back to the card, which then reads as it would run.
private struct WordsEditor: View {
    let proposal: ToolProposal
    let started: [String: String]
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var wrong: String?

    private var typed: [String: String] { store.typedWords[proposal.id] ?? [:] }

    var body: some View {
        let fields = proposal.editableTexts
        NavigationStack {
            Form {
                if proposal.tool == "service_propose" {
                    Section { Text("Só os textos mudam, mas um endereço, uma data ou uma opção podem ser um deles. Confira para onde vai antes de aprovar.").font(.footnote).foregroundStyle(Theme.text2) }
                }
                ForEach(fields) { f in
                    Section {
                        TextField(label(f), text: text(f), axis: f.lines ? .vertical : .horizontal).lineLimit(f.lines ? 1...10 : 1...1)
                            .textInputAutocapitalization(f.kind == .argument || f.kind == .name ? .never : .sentences)
                            .autocorrectionDisabled(f.kind == .argument || f.kind == .name)
                    } header: { Text(verbatim: label(f)).textCase(nil) } footer: {
                        if wrong == f.at {
                            Text(f.kind == .name ? "O nome do canal precisa de pelo menos uma letra de A a Z, ou um número." : "Este texto é obrigatório, ou passou do tamanho.").foregroundStyle(Theme.danger)
                        }
                    }
                }
            }
            .scrollContentBackground(.hidden).background(Theme.bg)
            .navigationTitle("Editar o texto").navigationBarTitleDisplayMode(.inline)
            .discardGuard(dirty: fields.contains { f in typed[f.at].map { $0 != started[f.at] ?? f.text } ?? false }) { store.typedWords[proposal.id] = nil }
            .toolbar { ToolbarItem(placement: .confirmationAction) { SavingButton("Usar", busy: false, action: use) } }
        }
        .tint(Theme.accent)
    }

    private func text(_ f: EditableText) -> Binding<String> {
        Binding { typed[f.at] ?? started[f.at] ?? f.text } set: { store.typedWords[proposal.id, default: [:]][f.at] = $0; wrong = nil }
    }

    private func label(_ f: EditableText) -> String {
        switch f.kind {
        case .name: String(localized: "Nome do canal")
        case .topic: String(localized: "Tema (opcional)")
        case .title: String(localized: "O que é para fazer")
        case .details: String(localized: "Detalhes (opcional)")
        case .argument: f.label
        }
    }

    private func use() {
        let all = started.merging(typed) { $1 }
        guard let own = proposal.reworded(all) else {
            wrong = proposal.wrongText(all)
            return
        }
        store.ownWords[proposal.id] = own.texts.isEmpty ? nil : own.texts
        store.typedWords[proposal.id] = nil
        dismiss()
    }
}

/// Over the field, in the conversation it came from: the one that waits the longest, and the next once this is decided.
/// With none waiting, the last one says how it ended, here or anywhere, until it is closed.
struct ChatProposal: View {
    let conversationId: String
    let thread: String?
    @Environment(Store.self) private var store

    var body: some View {
        let waiting = store.proposals(conversationId, thread: thread).first
        if let reply = waiting ?? store.endedProposal(conversationId, thread: thread) {
            let card = VStack(spacing: 0) {
                ProposalView(reply: reply, staysToTell: { ended(reply.id) })
                if waiting == nil { Button("Fechar") { store.closeProposal(reply.proposal?.id ?? "") }.buttonStyle(.quiet) }
            }
            .padding(14)
            // As tall as it is, up to the limit: then it scrolls.
            ViewThatFits(in: .vertical) { card; ScrollView { card } }
                .frame(maxHeight: 340)
                .background(Theme.panel, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                .padding(.horizontal, 12).padding(.bottom, 8)
                .id(reply.id)
        }
    }

    /// The next one waiting takes the place of the one just decided.
    private func ended(_ replyId: String) -> Bool {
        store.proposals(conversationId, thread: thread).isEmpty && store.endedProposal(conversationId, thread: thread)?.id == replyId
    }
}
