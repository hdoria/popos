import SwiftUI
import TucanoCore
import UIKit

// A Tucano shared by several people (src/core/people.ts): who they are, the questions agents ask
// them, joining by an invite, and covering for each other.

/// Someone of the team: their picture, or their initials on a color of their own.
struct PersonFace: View {
    let person: Person?
    var size: CGFloat = 36

    var body: some View {
        Group {
            if let picture = BrowserScreen.image(person?.picture) {
                Image(uiImage: picture).resizable().scaledToFill().frame(width: size, height: size).clipShape(Circle())
            } else {
                Text(initials).font(.system(size: size * 0.4, weight: .bold, design: .rounded)).foregroundStyle(.white)
                    .frame(width: size, height: size)
                    .background(LinearGradient(colors: [tint, tint.opacity(0.75)], startPoint: .topLeading, endPoint: .bottomTrailing), in: Circle())
            }
        }
        .accessibilityLabel(person?.name ?? String(localized: "Alguém"))
    }

    private var initials: String {
        let words = (person?.name ?? "?").split(separator: " ")
        return words.prefix(2).compactMap(\.first).map(String.init).joined().uppercased().ifEmpty("?")
    }

    // The same person, the same color, on every phone.
    private var tint: Color {
        let palette: [UInt32] = [0x3B9EEA, 0x5B6CF0, 0x8B5CF6, 0xE5557A, 0xD08A08, 0x22A35A, 0x14A3A3, 0x5D6470]
        let n = (person?.id ?? "").unicodeScalars.reduce(UInt32(7)) { ($0 &* 31) &+ $1.value }
        return Color(hex: palette[Int(n % UInt32(palette.count))])
    }
}

// MARK: questions agents ask people

/// One question, on Today: who asks, what, and for whom it waits.
struct AskedRow: View {
    let question: Question
    @Environment(Store.self) private var store

    var body: some View {
        let agent = store.agent(question.agentId)
        HStack(spacing: 12) {
            AgentFace(agent: agent, size: 40)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 4) {
                    Text(agent?.name ?? String(localized: "Um agente")).font(.subheadline.weight(.bold))
                    Text(headline).font(.subheadline).foregroundStyle(Theme.text2).lineLimit(1)
                }
                Text(question.headline.replacingOccurrences(of: "\n", with: " ")).font(.subheadline).foregroundStyle(Theme.text3).lineLimit(1)
            }
            Spacer(minLength: 4)
            if late { Image(systemName: "clock.badge.exclamationmark").foregroundStyle(Theme.warn) }
            Image(systemName: "chevron.right").font(.caption.weight(.bold)).foregroundStyle(Theme.text3)
        }
    }

    private var late: Bool { question.deadlineAt > 0 && question.deadlineAt < Date.now.timeIntervalSince1970 * 1000 }

    private var headline: String {
        if question.askedTo == store.you { return question.requestedBy == store.you || question.requestedBy.isEmpty ? String(localized: "perguntou") : String(localized: "perguntou a você") }
        return String(localized: "perguntou a \(store.name(ofPerson: question.askedTo))") // someone I cover for, or late
    }
}

/// Answering a question, or closing it without an answer, right here.
struct AnswerSheet: View {
    let question: Question
    var openConversation: (String) -> Void = { _ in }
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var busy = false
    @State private var problem: String?
    @FocusState private var focused: Bool

    var body: some View {
        let agent = store.agent(question.agentId)
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if open {
                        HStack(spacing: 10) {
                            AgentFace(agent: agent, size: 36)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(agent?.name ?? String(localized: "Um agente")).font(.headline)
                                Text(context).font(.caption).foregroundStyle(Theme.text3)
                            }
                        }
                    }
                    if !open { Text("Carregando…").font(.subheadline).foregroundStyle(Theme.text3) }
                    if !question.decisions.isEmpty {
                        // With decisions, their card: answered there. It stays, out of sight, while the inbox is unknown:
                        // the answers given and not sent yet are only there.
                        AskCard(messageId: question.id, questions: question.decisions, saved: question.answers,
                                badge: question.askedTo == store.you ? String(localized: "Esperando você") : String(localized: "Respondendo no lugar de \(store.name(ofPerson: question.askedTo))")) { dismiss() }
                            .frame(height: open ? nil : 0, alignment: .top).clipped()
                            .disabled(!open).accessibilityHidden(!open)
                    } else if open {
                        MarkdownView(text: question.text).foregroundStyle(Theme.text)
                            .padding(14).frame(maxWidth: .infinity, alignment: .leading)
                            .background(Theme.panel, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    }
                    if question.decisions.isEmpty {
                        TextField("Sua resposta", text: $text, axis: .vertical).lineLimit(3...10).focused($focused)
                            .padding(12).background(Theme.panel, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Theme.border))
                        Button { send() } label: { Text("Responder").frame(maxWidth: .infinity) }
                            .buttonStyle(.borderedProminent).controlSize(.large)
                            .disabled(!open || busy || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                    Button { dismissQuestion() } label: { Text("Dispensar").frame(maxWidth: .infinity) }
                        .buttonStyle(.bordered).controlSize(.large).disabled(!open || busy)
                    if let problem { Text(problem).font(.footnote).foregroundStyle(Theme.danger) }
                    if open, let c = question.conversationId, store.conversation(c) != nil {
                        Button("Abrir a conversa", systemImage: "bubble.left.and.bubble.right") { dismiss(); openConversation(c) }.font(.subheadline)
                    }
                }
                .padding(20)
            }
            .background(Theme.bg)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Fechar") { dismiss() } } }
        }
        .tint(Theme.accent)
        .presentationDetents([.medium, .large])
        .onAppear { focused = question.decisions.isEmpty }
        // Answered elsewhere (another phone, the page, someone covering): nothing left to do here. After an access
        // that changed, only what was typed stays until the inbox is read again and says whether the question does.
        .onChange(of: standing == .over) { if $1 { dismiss() } }
    }

    private var standing: Standing { Standing(of: question.id, asked: store.asked, known: store.inboxKnown) }
    private var open: Bool { standing == .open }

    private var context: String {
        let requester = question.requestedBy.isEmpty || question.requestedBy == store.you ? nil : String(localized: "a pedido de \(store.name(ofPerson: question.requestedBy))")
        let place = question.conversationId.flatMap { store.conversation($0) }.map { $0.isChannel ? String(localized: "em #\($0.name)") : String(localized: "na conversa direta") }
        return [requester, place].compactMap { $0 }.joined(separator: " · ").ifEmpty(String(localized: "pergunta pra você"))
    }

    private func send() {
        busy = true
        Task {
            do {
                try await store.answer(question, text.trimmingCharacters(in: .whitespacesAndNewlines))
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                dismiss()
            } catch { problem = error.localizedDescription }
            busy = false
        }
    }

    private func dismissQuestion() {
        busy = true
        Task {
            do { try await store.dismiss(question); dismiss() } catch { problem = error.localizedDescription }
            busy = false
        }
    }
}

// MARK: joining by an invite

// MARK: the people

/// Who has access, who covers for me while I'm away, and (admins) inviting someone.
struct PeopleScreen: View {
    @Environment(Store.self) private var store
    @State private var inviting = false

    var body: some View {
        ScrollView {
            PeopleContent(inviting: $inviting).padding(.horizontal, 20).padding(.top, 8).padding(.bottom, 32)
        }
        .background(Theme.bg)
        .refreshable { await store.reload() }
        .navigationTitle("Pessoas")
        .toolbar { if store.startsInvites { ToolbarItem(placement: .primaryAction) { Button("Convidar", systemImage: "person.badge.plus") { inviting = true } } } }
    }
}

/// The people, as soft cards: me, the team, and leaving. Its own sheets and
/// dialogs come with it, so a screen can show it inside its own scroll (the Team tab's Pessoas).
struct PeopleContent: View {
    @Binding var inviting: Bool
    @Environment(Store.self) private var store
    @Environment(Servers.self) private var servers
    @State private var leaving = false
    @State private var problem: String?
    @State private var editingMe = false
    @State private var removing: Person?
    @State private var access = InviteAccess()

    init(inviting: Binding<Bool> = .constant(false)) { _inviting = inviting }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let me = store.me {
                GroupLabel(text: String(localized: "Você"))
                VStack(spacing: 0) {
                    Button { editingMe = true } label: {
                        HStack(spacing: 12) {
                            PersonFace(person: me, size: 44)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(me.name.ifEmpty(String(localized: "Você"))).font(.system(size: 17, weight: .bold)).foregroundStyle(Theme.text)
                                Text([role(me.role), me.about.isEmpty ? nil : me.about].compactMap { $0 }.joined(separator: " · ")).font(.system(size: 13)).foregroundStyle(Theme.text3).lineLimit(2)
                            }
                            Spacer(minLength: 4)
                            Image(systemName: "chevron.right").font(.system(size: 13, weight: .bold)).foregroundStyle(Theme.text3)
                        }
                        .frame(minHeight: 56).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("Mudar seu nome")
                }
                .card()
            }

            GroupLabel(text: String(localized: "No time")).padding(.top, 14)
            VStack(spacing: 0) {
                let others = store.people.filter { $0.id != store.you }
                ForEach(others) { p in
                    HStack(spacing: 12) {
                        PersonFace(person: p, size: 40)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(p.name).font(.system(size: 15, weight: .semibold)).foregroundStyle(Theme.text)
                            Text([role(p.role), p.about.isEmpty ? nil : p.about, store.person(p.covering()).map { String(localized: "coberto por \($0.firstName)") }, p.covering() == nil ? nil : p.delegateUntil.map { Date(timeIntervalSince1970: $0 / 1000).formatted(date: .abbreviated, time: .shortened) }].compactMap { $0 }.joined(separator: " · "))
                                .font(.system(size: 13)).foregroundStyle(Theme.text3).lineLimit(2)
                        }
                        Spacer(minLength: 4)
                        // An admin takes someone out of the Tucano (abuse, or they left the company).
                        if store.isAdmin && p.role != "owner" {
                            Menu {
                                Button("Remover do Tucano", systemImage: "person.badge.minus", role: .destructive) { removing = p }
                            } label: {
                                Image(systemName: "ellipsis").font(.system(size: 15, weight: .bold)).foregroundStyle(Theme.text2)
                                    .frame(width: 44, height: 44).contentShape(Rectangle())
                            }
                            .accessibilityLabel(String(localized: "Mais sobre \(p.name)"))
                        }
                    }
                    .frame(minHeight: 56)
                    .contentShape(Rectangle())
                    .contextMenu {
                        if store.isAdmin && p.role != "owner" {
                            Button("Remover do Tucano", systemImage: "person.badge.minus", role: .destructive) { removing = p }
                        }
                    }
                }
                if others.isEmpty {
                    Text("Só você por enquanto.").font(.system(size: 15)).foregroundStyle(Theme.text3)
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                }
                if store.serves("invitePerson"), access.rights(store.me)?.issues ?? store.startsInvites {
                    Button { inviting = true } label: {
                        HStack(spacing: 12) {
                            IconTile(systemImage: "person.badge.plus", size: 40)
                            Text("Chamar alguém do time").font(.system(size: 15, weight: .bold)).foregroundStyle(Theme.actionText)
                            Spacer(minLength: 4)
                        }
                        .frame(minHeight: 52).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .padding(.top, others.isEmpty ? 2 : 6)
                }
            }
            .card()

            if let rights = access.rights(store.me), rights.reads, store.serves("openInvites") { InvitesCard(store: store, rights: rights) }

            VStack(alignment: .leading, spacing: 8) {
                if store.isOwner {
                    Text("Este Tucano é seu: ele não tem como sair de você. Pra apagar tudo, desligue o servidor e apague a pasta de dados dele. Neste iPhone, dá pra só esquecer o servidor em Você › Trocar de servidor.")
                        .font(.system(size: 13)).foregroundStyle(Theme.text3).padding(.horizontal, 4)
                } else {
                    Button("Sair deste Tucano", role: .destructive) { leaving = true }
                        .buttonStyle(SoftButtonStyle(color: Theme.chip, text: Theme.danger))
                    Text("Seu acesso acaba na hora, em todos os aparelhos. Suas conversas diretas, memórias e rotinas são apagadas. O que você disse nos canais fica com o time.")
                        .font(.system(size: 13)).foregroundStyle(Theme.text3).padding(.horizontal, 4)
                }
                if let problem { Text(problem).font(.footnote).foregroundStyle(Theme.danger).padding(.horizontal, 4) }
            }
            .padding(.top, 18)
        }
        .confirmationDialog("Sair deste Tucano?", isPresented: $leaving, titleVisibility: .visible) {
            Button("Sair e apagar meus dados", role: .destructive) {
                Task {
                    do {
                        try await store.leave()
                        let s = store.server
                        servers.forget(s)
                        await ServerWebView.forget(s)
                    } catch { problem = error.localizedDescription }
                }
            }
        } message: {
            Text("Suas conversas diretas, memórias e rotinas vão embora agora, e não dá pra desfazer. Pra voltar, só com um convite novo.")
        }
        .confirmationDialog(String(localized: "Remover \(removing?.name ?? "") do Tucano?"), isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), titleVisibility: .visible) {
            Button("Remover", role: .destructive) {
                guard let p = removing else { return }
                Task {
                    do { _ = try await store.request("removePerson", ["id": .string(p.id)]) } catch { problem = error.localizedDescription }
                }
            }
        } message: {
            Text("O acesso acaba na hora, em todos os aparelhos dessa pessoa.")
        }
        .inviteAccess(access, store)
        .sheet(isPresented: $inviting) { InviteMaker() }
        .sheet(isPresented: $editingMe) { NameSheet() }
    }

    private func role(_ r: String) -> String? { ["owner": String(localized: "dono"), "admin": String(localized: "admin"), "member": String(localized: "membro")][r] }
}
