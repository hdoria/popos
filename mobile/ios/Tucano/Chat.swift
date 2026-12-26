import PhotosUI
import SwiftUI
import TucanoCore
import UIKit
import UniformTypeIdentifiers

/// A conversation: its messages, live as the agents write, and the field to talk to them.
struct ChatScreen: View {
    let conversationId: String
    var threadRootId: String? = nil // a thread: its first message on top, its replies below
    @Environment(Store.self) private var store
    @State private var channelSettings = false
    @State private var gallery = false
    @State private var favorites = false
    @State private var summary = false
    @Environment(\.dismiss) private var dismiss
    @Environment(\.tabShown) private var tabShown

    @State private var highlight: String?
    @State private var shown = 50 // the latest ones; earlier ones on demand
    @State private var atBottom = true // the end of the conversation is on screen
    @State private var loadingOlder = false

    /// The thread's first message as it is now.
    private var threadRoot: Message? { threadRootId.flatMap { store.messageById($0) } }

    var body: some View {
        let all = threadRoot.map { [$0] + store.thread($0.id) } ?? store.timeline(conversationId)
        list(all)
        .background(Theme.bg)
        .safeAreaInset(edge: .bottom) {
            VStack(spacing: 0) {
                if ReplyReader.shared.current != nil {
                    Button("Parar leitura", systemImage: "stop.circle.fill") { ReplyReader.shared.stop() }
                        .font(.subheadline.bold()).padding(8).background(Theme.panel, in: Capsule())
                }
                if let c = store.conversation(conversationId), !c.isChannel, let a = store.agent(c.name) { AgentInTest(agent: a).padding(.horizontal, 12).padding(.bottom, 8) }
                ChatProposal(conversationId: conversationId, thread: threadRootId)
                PausedOver(conversationId: conversationId, thread: threadRootId)
                ReplyAttempts(conversationId: conversationId, thread: threadRootId)
                Composer(conversationId: conversationId, thread: threadRootId, draft: store.draft(conversationId, thread: threadRootId))
            }
        }
        .navigationTitle(threadRootId == nil ? title : String(localized: "Thread"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbarRole(.editor) // the back button without the last screen's name: the header is the agent
        // The messages go under a solid bar of whoever you're talking to.
        .toolbarBackground(headerTint, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .toolbar {
            if threadRootId == nil, let c = store.conversation(conversationId) {
                ToolbarItem(placement: .principal) { header(c) }
                ToolbarItem(placement: .primaryAction) {
                    Menu {
                        if c.isChannel { Button("Canal", systemImage: "info.circle") { channelSettings = true } }
                        if !c.isChannel, let a = store.agent(c.name) { Button("Ver \(a.name)", systemImage: "person.crop.circle") { store.go(.agent(a.id)) } }
                        Button(store.chatPins.contains(c.id) ? "Desafixar conversa" : "Fixar conversa", systemImage: "pin") { store.toggleChatPin(c.id) }
                        Button("Mídias e arquivos", systemImage: "photo.on.rectangle") { gallery = true }
                        Button("Mensagens favoritas", systemImage: "bookmark") { favorites = true }
                        if store.serves("setPush") { Button(store.muted.contains(c.id) ? "Ativar avisos da conversa" : "Silenciar conversa", systemImage: "bell.slash") { store.toggleMute(c.id) } }
                        Button("Resumo da conversa", systemImage: "text.alignleft") { summary = true }
                    } label: { Image(systemName: "ellipsis") }
                    .accessibilityLabel("Mais opções")
                }
            }
            if let threadRootId, !store.hidesSummary(threadRootId) {
                ToolbarItem(placement: .primaryAction) { Button("Resumo", systemImage: "text.alignleft") { summary = true } }
            }
        }
        .sheet(isPresented: $channelSettings) { ChannelSettings(id: conversationId) }
        .sheet(isPresented: $gallery) { GalleryPanel(chat: conversationId) }
        .sheet(isPresented: $favorites) { FavoritesPanel(chat: conversationId) }
        .sheet(isPresented: $summary) { SummarySheet(conversationId: conversationId, threadRoot: threadRoot) }
        .onChange(of: store.conversation(conversationId) == nil) { if store.conversation(conversationId) == nil { dismiss() } } // deleted
        // On screen only while its tab is the one shown (the others stay alive, hidden).
        .onAppear { if tabShown { store.opened(conversationId) } }
        .onDisappear { ReplyReader.shared.stop(); if tabShown { store.closed(conversationId) } }
        .onChange(of: tabShown) { if tabShown { store.opened(conversationId) } else { ReplyReader.shared.stop(); store.closed(conversationId) } }
        .onChange(of: all.count) { if store.openConversation == conversationId { store.markRead(conversationId) } }
    }

    private func list(_ all: [Message]) -> some View {
        let messages = Array(all.suffix(shown))
        let more = all.count > messages.count || (threadRootId == nil && !store.wholeHistory.contains(conversationId) && all.count >= 50)
        return ScrollViewReader { proxy in
            ScrollView {
                // A plain stack, not a lazy one: with rows of unknown height a lazy stack anchored at
                // the bottom guessed wrong, opened blank and, while going back, laid itself out
                // forever. What's shown is a window (the latest 50, more on demand), so this stays light.
                VStack(alignment: .leading, spacing: 0) {
                    if more {
                        Button { earlier(all, messages, proxy) } label: {
                            if loadingOlder { ProgressView().controlSize(.small) } else {
                                Label("Mostrar anteriores", systemImage: "arrow.up.circle").font(.footnote.weight(.semibold))
                            }
                        }
                        .buttonStyle(.bordered).buttonBorderShape(.capsule).tint(Theme.accent)
                        .disabled(loadingOlder)
                        .frame(maxWidth: .infinity).padding(.vertical, 12)
                    } else if threadRootId == nil, let c = store.conversation(conversationId), let topic = c.topic, !topic.isEmpty {
                        Text(topic).font(.footnote).foregroundStyle(Theme.text2).padding(.horizontal, 20).padding(.vertical, 12)
                    }
                    if all.isEmpty, threadRootId == nil, let c = store.conversation(conversationId), !c.isChannel, let a = store.agent(c.name) {
                        Hello(agent: a, conversationId: conversationId)
                    }
                    ForEach(Array(messages.enumerated()), id: \.element.id) { i, m in
                        let grouped = i > 0 && Self.together(messages[i - 1], m)
                        let tail = i + 1 >= messages.count || !Self.together(m, messages[i + 1])
                        MessageRow(message: m, grouped: grouped, tail: tail, inThread: threadRootId != nil) { store.go(.thread(conversationId, m.id)) }
                            .equatable()
                            .background(highlight == m.id ? Theme.accentSoft : .clear)
                            .id(m.id)
                        if threadRootId != nil && i == 0 && all.count > 1 {
                            HStack {
                                Rectangle().fill(Theme.border).frame(height: 1)
                                Text(all.count == 2 ? String(localized: "1 resposta") : String(localized: "\(all.count - 1) respostas")).font(.caption).foregroundStyle(Theme.text3)
                                Rectangle().fill(Theme.border).frame(height: 1)
                            }
                            .padding(.horizontal, 20).padding(.vertical, 8)
                        }
                    }
                    GoingReplies(conversationId: conversationId, thread: threadRootId)
                    Color.clear.frame(height: 8).id("end")
                }
                .padding(.vertical, 8)
            }
            .scrollDismissesKeyboard(.interactively)
            .task(id: tabShown ? store.focusMessage : nil) {
                guard tabShown, let id = store.focusMessage, let i = all.firstIndex(where: { $0.id == id }) else { return }
                shown = max(shown, all.count - i)
                atBottom = false
                highlight = id
                try? await Task.sleep(for: .milliseconds(180))
                guard !Task.isCancelled else { return }
                proxy.scrollTo(id, anchor: .center)
                store.focusMessage = nil
            }
            .defaultScrollAnchor(.bottom) // opens at the latest, as a chat does
            .modifier(FollowsEnd(atBottom: $atBottom, proxy: proxy))
            .onChange(of: all.last?.id) { if atBottom || all.last.map({ store.isMine($0.author) }) == true { withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo("end", anchor: .bottom) } } }
            .background { ForEach(store.goingReplies(conversationId, thread: threadRootId)) { FollowTail(live: store.live($0), atBottom: atBottom, proxy: proxy) } }
            .refreshable { await store.reload() }
        }
        // A soft tap when a message arrives, a success one when it's an agent's answer.
        .sensoryFeedback(trigger: all.count) { old, new in new > old ? (all.last?.isAnswer == true ? .success : .impact(weight: .light)) : nil }
    }

    /// Fifty more from what's here, or from the server once what's here is all shown.
    private func earlier(_ all: [Message], _ messages: [Message], _ proxy: ScrollViewProxy) {
        let first = messages.first?.id
        if all.count > messages.count {
            shown += 50
            DispatchQueue.main.async { if let first { proxy.scrollTo(first, anchor: .top) } }
            return
        }
        loadingOlder = true
        Task {
            if await store.loadOlder(conversationId) { shown += 50 }
            loadingOlder = false
            if let first { proxy.scrollTo(first, anchor: .top) }
        }
    }

    /// One after the other from the same author, close in time: one group, one name over it.
    private static func together(_ a: Message, _ b: Message) -> Bool {
        a.author == b.author && b.at - a.at < 5 * 60_000
    }

    private var title: String { store.conversation(conversationId).map(store.title) ?? "" }

    /// The bar's color: a DM's agent's, soft; a channel's, the panel.
    private var headerTint: Color {
        guard threadRootId == nil, let c = store.conversation(conversationId) else { return Theme.bg }
        if !c.isChannel, let a = store.agent(c.name) { return Theme.agentSoft(a.color, custom: a.customColor) }
        return Theme.panel
    }

    private func members(_ c: Conversation) -> [Agent] { c.members.compactMap { store.agent($0) } }

    @ViewBuilder private func header(_ c: Conversation) -> some View {
        if c.isChannel {
            let busy = store.workingIn(c.id).compactMap { store.agent($0) }
            HStack(spacing: 10) {
                GroupFace(agents: members(c), size: 40, working: !busy.isEmpty, ring: Theme.panel)
                VStack(alignment: .leading, spacing: 0) {
                    Text("# \(c.name)").font(.system(size: 17, weight: .bold)).foregroundStyle(Theme.text).lineLimit(1)
                    Text(busy.isEmpty ? (c.members.count == 1 ? String(localized: "1 agente") : String(localized: "\(c.members.count) agentes")) : busy.count == 1 ? "\(busy[0].name) está trabalhando…" : "\(busy.count) trabalhando…")
                        .font(.system(size: 13)).foregroundStyle(busy.isEmpty ? Theme.text3 : Theme.actionText).lineLimit(1)
                }
                Spacer(minLength: 0)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
            .onTapGesture { channelSettings = true }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isButton)
            .accessibilityHint("Abre o canal")
        } else if let a = store.agent(c.name) {
            let work = store.working.first { $0.conversationId == c.id }
            let working = work != nil
            HStack(spacing: 10) {
                AgentFace(agent: a, size: 40, working: working)
                VStack(alignment: .leading, spacing: 0) {
                    Text(a.name).font(.system(size: 17, weight: .bold)).foregroundStyle(Theme.text).lineLimit(1)
                    Text(work.map(Activity.word) ?? a.role).font(.system(size: 13, weight: working ? .semibold : .regular))
                        .foregroundStyle(working ? Theme.actionText : Theme.agentText(a.color, custom: a.customColor)).lineLimit(1)
                        .contentTransition(.opacity)
                }
                Spacer(minLength: 0)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
            .onTapGesture { store.go(.agent(a.id)) }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isButton)
            .accessibilityHint(String(localized: "Abre a página de \(a.name)"))
        }
    }
}

/// A conversation with an agent that hasn't started: its hello, and a few things to ask it, a tap away.
struct Hello: View {
    let agent: Agent
    let conversationId: String
    @Environment(Store.self) private var store
    @State private var sending: String? // the example on its way: one tap, one message

    var body: some View {
        let examples = agent.kind == "tuca" || store.pausedOver(conversationId, thread: nil) ? [] : Suggestions.examples(for: agent)
        VStack(alignment: .leading, spacing: 10) {
            Text(Greeting.line(for: agent, you: store.me?.firstName))
                .font(.system(size: 16)).lineSpacing(3).foregroundStyle(Theme.text)
                .padding(.horizontal, 16).padding(.vertical, 13)
                .background(Theme.panel, in: Bubble(mine: false))
                .frame(maxWidth: 300, alignment: .leading)
            if !examples.isEmpty {
                Flow(spacing: 8) {
                    ForEach(examples, id: \.self) { e in
                        Button {
                            guard sending == nil else { return }
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            sending = e
                            Task { await store.send(e, to: conversationId); sending = nil }
                        } label: {
                            Text(e).font(.system(size: 14, weight: .semibold)).foregroundStyle(Theme.agentText(agent.color, custom: agent.customColor))
                                .multilineTextAlignment(.leading)
                                .padding(.horizontal, 14).padding(.vertical, 9).frame(minHeight: 36)
                                .background(Theme.agentSoft(agent.color, custom: agent.customColor), in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityHint("Envia esta mensagem")
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16).padding(.top, 10)
    }
}

/// Copies a message's text to the wiki, where the server takes it. A view of its own: only it follows the conversations,
/// which change with every message, and not each row.
private struct KeepInWiki: View {
    let message: Message
    @Environment(Store.self) private var store

    var body: some View {
        if store.keepsInWiki(message) {
            Button("Guardar na wiki", systemImage: "books.vertical") {
                Task {
                    do {
                        if try await store.keepInWiki(message) { UINotificationFeedbackGenerator().notificationOccurred(.success) }
                    } catch { store.problem = error.localizedDescription }
                }
            }
        }
    }
}

/// One message: who, when, what.
struct MessageRow: View, Equatable {
    let message: Message
    var grouped = false // not the first of its group: no name over it
    var tail = true // the last of its group: the tighter corner by the speaker
    var inThread = false
    var openThread: () -> Void = {}
    @Environment(Store.self) private var store
    @Environment(\.openURL) private var openURL
    @State private var allSources = false

    // Redrawn by its parent only when what it shows changed.
    nonisolated static func == (a: MessageRow, b: MessageRow) -> Bool {
        a.message == b.message && a.grouped == b.grouped && a.tail == b.tail && a.inThread == b.inThread
    }

    private var text: String { message.text }

    var body: some View {
        Group {
            switch message.author {
            case _ where store.isMine(message.author): mine
            case .person(let id): someone(id)
            case .me: mine
            case .system: system
            default: theirs
            }
        }
        .contextMenu {
            let saved = store.favorites.contains(.init(chat: message.conversationId, id: message.id))
            Button(saved ? "Remover dos favoritos" : "Salvar nos favoritos", systemImage: saved ? "bookmark.fill" : "bookmark") {
                store.toggleFavorite(message.conversationId, message.id)
            }
            if !text.isEmpty {
                Button("Ouvir mensagem", systemImage: "speaker.wave.2") { ReplyReader.shared.read(text) }
                Button("Copiar", systemImage: "doc.on.doc") { UIPasteboard.general.string = text }
                KeepInWiki(message: message)
            }
            // Something an agent or someone else said that shouldn't be there: an e-mail to us.
            if let author = reportable {
                Button("Denunciar", systemImage: "flag", role: .destructive) {
                    openURL(Help.report(message, by: author, server: store.server.name))
                }
            }
        }
    }

    /// Who said it, when it's someone else's words: an agent's reply or a teammate's message.
    private var reportable: String? {
        if store.isMine(message.author) { return nil }
        if let id = message.author.agentId { return store.agent(id)?.name ?? String(localized: "Agente") }
        if let id = message.author.personId { return store.name(ofPerson: id) }
        return nil
    }

    private var mine: some View {
        HStack {
            Spacer(minLength: 56)
            VStack(alignment: .trailing, spacing: 4) {
                let made = store.artifacts(of: message.id)
                if !made.isEmpty { ArtifactStrip(artifacts: made) }
                if !text.isEmpty || made.isEmpty {
                    MarkdownView(text: text, size: 16, links: .white)
                        .foregroundStyle(.white)
                        .padding(.horizontal, 16).padding(.vertical, 12)
                        .background(Theme.action, in: Bubble(mine: true, tail: tail))
                }
                threadChip
            }
        }
        .padding(.horizontal, 16).padding(.top, grouped ? 3 : 12)
    }

    /// Someone else of the team: their initials, their name, their words on the left.
    private func someone(_ id: String) -> some View {
        let p = store.person(id)
        return HStack(alignment: .bottom, spacing: 8) {
            if !tail { Color.clear.frame(width: 34, height: 1) } else { PersonFace(person: p, size: 34) }
            VStack(alignment: .leading, spacing: 6) {
                if !grouped {
                    HStack(spacing: 6) {
                        Text(p?.name ?? String(localized: "Alguém que saiu")).font(.subheadline.weight(.bold)).foregroundStyle(Theme.text)
                        Text(When.ago(message.at)).font(.caption).foregroundStyle(Theme.text3)
                    }
                    .padding(.leading, 4)
                }
                if !text.isEmpty {
                    MarkdownView(text: text).foregroundStyle(Theme.text)
                        .padding(.horizontal, 16).padding(.vertical, 12)
                        .background(Theme.accentSoft, in: Bubble(mine: false, tail: tail))
                }
                let made = store.artifacts(of: message.id)
                if !made.isEmpty { ArtifactStrip(artifacts: made) }
                threadChip
            }
            Spacer(minLength: 28)
        }
        .padding(.horizontal, 14).padding(.top, grouped ? 3 : 14)
    }

    private var system: some View {
        Text((try? AttributedString(markdown: text)) ?? AttributedString(text)).font(.footnote).foregroundStyle(Theme.text3)
            .multilineTextAlignment(.center)
            .padding(.horizontal, 12).padding(.vertical, 6)
            .background(Theme.sunk.opacity(0.7), in: Capsule())
            .frame(maxWidth: .infinity).padding(.horizontal, 24).padding(.vertical, 8)
    }

    /// An agent's reply. In a channel, its face and name over it; in a DM the header already says who.
    private var theirs: some View {
        let agent = store.agent(message.author.agentId)
        let routine = routineOfMessage
        let color = routine == nil ? Theme.agentText(agent?.color ?? "graphite", custom: agent?.customColor) : Theme.actionText
        let named = inChannel || routine != nil
        return HStack(alignment: .bottom, spacing: 8) {
            if named {
                if !tail { Color.clear.frame(width: 34, height: 1) } else if routine != nil {
                    Image(systemName: "clock.arrow.circlepath").font(.system(size: 16, weight: .semibold)).foregroundStyle(Theme.actionText).frame(width: 34, height: 34).background(Theme.accentSoft, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                } else {
                    AgentFace(agent: agent, size: 34)
                }
            }
            VStack(alignment: .leading, spacing: 8) {
                if named && !grouped {
                    HStack(spacing: 6) {
                        Text(routine.map { String(localized: "Rotina · \($0.name)") } ?? agent?.name ?? String(localized: "Agente")).font(.subheadline.weight(.bold)).foregroundStyle(color)
                        Text(When.ago(message.at)).font(.caption).foregroundStyle(Theme.text3)
                    }
                    .padding(.leading, 4)
                }
                if !text.isEmpty {
                    VStack(alignment: .leading, spacing: 12) {
                        MarkdownView(text: text, size: 16).foregroundStyle(Theme.text)
                        sources
                    }
                    .padding(.horizontal, 16).padding(.vertical, 13)
                    .background(Theme.panel, in: Bubble(mine: false, tail: tail))
                }
                let made = store.artifacts(of: message.id)
                if !made.isEmpty { ArtifactStrip(artifacts: made) }
                // Its run found nothing new, and no answer will come.
                if message.noNews { Text("Sem novidade.").font(.footnote).foregroundStyle(Theme.text3).padding(.leading, 4) }
                threadChip
            }
            Spacer(minLength: 28)
        }
        .padding(.horizontal, named ? 14 : 16).padding(.top, grouped ? 3 : 14)
    }

    /// The sites the reply cites, as small chips: two, and how many more (a tap shows them all).
    @ViewBuilder private var sources: some View {
        let links = Sources.links(text)
        if !links.isEmpty {
            let shown = allSources || links.count <= 3 ? links : Array(links.prefix(2))
            Flow(spacing: 6) {
                ForEach(shown, id: \.absoluteString) { url in
                    Button { openURL(url) } label: {
                        HStack(spacing: 6) {
                            Circle().fill(Sources.color(url)).frame(width: 14, height: 14)
                            Text(Sources.site(url)).lineLimit(1)
                        }
                        .modifier(SourceChip())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(String(localized: "Abrir \(Sources.site(url))"))
                }
                if shown.count < links.count {
                    Button { withAnimation(.spring(duration: 0.3)) { allSources = true } } label: {
                        Text(verbatim: "+\(links.count - shown.count)").modifier(SourceChip())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(String(localized: "Mostrar mais \(links.count - shown.count) fontes"))
                }
            }
        }
    }

    /// The routine that posted it, when one did.
    private var routineOfMessage: Routine? {
        guard case .routine(let id) = message.author else { return nil }
        return store.routines.first { $0.id == id }
    }

    // Threads are a channel's thing: in a direct conversation the replies are already in line.
    private var inChannel: Bool { store.conversation(message.conversationId)?.isChannel == true }

    @ViewBuilder private var threadChip: some View {
        let n = inThread || !inChannel ? 0 : store.replies(to: message.id)
        if n > 0, let last = store.lastReply(to: message.id) {
            let who = store.agent(last.author.agentId)
            let work = store.working.first { $0.threadId == message.id }
            Button(action: openThread) {
                HStack(spacing: 8) {
                    if let work { AgentFace(agent: store.agent(work.agentId), size: 18, working: true) } else if let id = last.author.personId, !store.isMine(last.author) { PersonFace(person: store.person(id), size: 18) } else if last.author.isHuman { Image(systemName: "person.fill").font(.caption2) } else { AgentFace(agent: who, size: 18) }
                    VStack(alignment: .leading, spacing: 1) {
                        Text(n == 1 ? "1 resposta · \(When.ago(last.at))" : "\(n) respostas · \(When.ago(last.at))").font(.caption2.weight(.semibold)).foregroundStyle(Theme.actionText)
                        Text(work != nil ? "\(store.agent(work?.agentId)?.name ?? String(localized: "Agente")) está respondendo…" : "\(last.author.isHuman ? store.name(ofPerson: last.author.personId ?? store.you) : who?.name ?? String(localized: "Agente")): \(last.text.replacingOccurrences(of: #"[*_`#>]"#, with: "", options: .regularExpression))")
                            .font(.caption).foregroundStyle(Theme.text2).lineLimit(1)
                    }
                    Image(systemName: "chevron.right").font(.caption2.weight(.bold)).foregroundStyle(Theme.text3)
                }
                .padding(.horizontal, 12).padding(.vertical, 8)
                .background(Theme.panel, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .frame(maxWidth: 300, alignment: .leading)
            }
            .buttonStyle(.plain)
        } else if !inThread, inChannel, message.author.agentId != nil || (message.author.personId != nil && !store.isMine(message.author)) {
            Button(action: openThread) { Text("Responder em thread").font(.caption).frame(minHeight: 28) }.foregroundStyle(Theme.text3)
        }
    }
}

extension EnvironmentValues {
    /// The tab this view is in is the one on screen (Root keeps the others alive, hidden).
    @Entry var tabShown = true
}

/// A source's chip: small, round, on the paper.
private struct SourceChip: ViewModifier {
    func body(content: Content) -> some View {
        content.font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.text2)
            .padding(.horizontal, 10).frame(minHeight: 28)
            .background(Theme.bg, in: Capsule())
            .contentShape(Capsule())
    }
}

/// The field: what you type (or say), photos and files, and who you're calling with @.
struct Composer: View {
    let conversationId: String
    var thread: String? = nil
    @Environment(Store.self) private var store
    @Bindable var draft: ChatDraft
    @State private var photos: [PhotosPickerItem] = []
    @State private var dictation = Dictation()
    @FocusState private var focused: Bool
    @State private var pickPhotos = false
    @State private var pickFiles = false

    var body: some View {
        let offer = store.fileOffer(draft, in: conversationId)
        let attached = !draft.images.isEmpty || !draft.docs.isEmpty
        VStack(spacing: 10) {
            OutboxRows(conversation: conversationId, thread: thread, draft: draft)
            if let q = mentionQuery {
                let options = store.team.filter { q.isEmpty || $0.name.lowercased().hasPrefix(q) || $0.handle.lowercased().hasPrefix(q) }.prefix(6)
                // Someone of the team too, with a server shared by several people: @ana asks Ana.
                let people = store.people.filter { $0.id != store.you && !$0.handle.isEmpty && (q.isEmpty || $0.handle.hasPrefix(q) || $0.name.lowercased().hasPrefix(q)) }.prefix(4)
                if !options.isEmpty { PausedMention(conversationId: conversationId, thread: thread) }
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(Array(options)) { a in
                            Button { mention(a.handle) } label: {
                                HStack(spacing: 6) { AgentFace(agent: a, size: 24); Text(a.name).font(.system(size: 14, weight: .semibold)).foregroundStyle(Theme.text) }
                                    .padding(.leading, 6).padding(.trailing, 12).frame(minHeight: 36).background(Theme.panel, in: Capsule())
                            }
                            .buttonStyle(.plain)
                        }
                        ForEach(Array(people)) { p in
                            Button { mention(p.handle) } label: {
                                HStack(spacing: 6) { PersonFace(person: p, size: 24); Text(p.name).font(.system(size: 14, weight: .semibold)).foregroundStyle(Theme.text) }
                                    .padding(.leading, 6).padding(.trailing, 12).frame(minHeight: 36).background(Theme.panel, in: Capsule())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 12)
                }
            }
            if let sending = draft.sending {
                HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Enviando \(sending)…").font(.caption).foregroundStyle(Theme.text2); Spacer() }.padding(.horizontal, 16)
            }
            if let p = dictation.problem {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "mic.slash").foregroundStyle(Theme.danger)
                    Text(p).font(.caption).foregroundStyle(Theme.text2).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                    if dictation.needsSettings {
                        Button("Abrir os Ajustes") { if let u = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(u) } }.font(.caption.weight(.semibold))
                    }
                    Button { dictation.problem = nil } label: { Image(systemName: "xmark").font(.caption2.weight(.bold)).foregroundStyle(Theme.text3) }
                        .accessibilityLabel("Fechar")
                }
                .padding(.horizontal, 16)
            }
            if !draft.images.isEmpty || draft.loadingPhotos > 0 {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack {
                        ForEach(0..<draft.loadingPhotos, id: \.self) { _ in
                            ProgressView().frame(width: 56, height: 56).background(Theme.panel, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                        }
                        ForEach(Array(draft.images.enumerated()), id: \.offset) { i, img in
                            if let ui = UIImage(data: img.data) {
                                Image(uiImage: ui).resizable().scaledToFill().frame(width: 56, height: 56).clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                                    .overlay(alignment: .topTrailing) {
                                        Button { draft.images.remove(at: i) } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.white, .black.opacity(0.6)) }
                                            .offset(x: 6, y: -6).accessibilityLabel("Tirar a foto")
                                    }
                            }
                        }
                    }
                    .padding(.horizontal, 16).padding(.top, 6)
                }
            }
            if !draft.docs.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(Array(draft.docs.enumerated()), id: \.offset) { i, doc in
                            HStack(spacing: 6) {
                                Image(systemName: "doc.fill").font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.text3)
                                Text(doc.name).font(.footnote.weight(.semibold)).foregroundStyle(Theme.text).lineLimit(1).frame(maxWidth: 180, alignment: .leading)
                                Button { draft.docs.remove(at: i) } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(Theme.text3) }
                                    .accessibilityLabel("Tirar o arquivo")
                            }
                            .padding(.leading, 11).padding(.trailing, 8).frame(height: 36)
                            .background(Theme.panel, in: Capsule())
                        }
                    }
                    .padding(.horizontal, 16).padding(.top, 6)
                }
            }
            if let offer { SendFiles(offer: offer, draft: draft) }
            if draft.leaveCleared {
                Text(Self.leaveCleared).font(.caption).foregroundStyle(Theme.text2)
                    .fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16)
            }
            HStack(alignment: .bottom, spacing: 8) {
                Menu {
                    Button("Fotos", systemImage: "photo.on.rectangle") { pickPhotos = true }
                        .disabled(draft.images.count >= Attach.maxPhotos)
                    Button("Arquivo", systemImage: "doc") { pickFiles = true }
                } label: {
                    Image(systemName: draft.sending == nil ? "plus" : "arrow.up").font(.system(size: 19, weight: .bold)).foregroundStyle(Theme.text)
                        .frame(width: 44, height: 44).background(Theme.panel, in: Circle())
                        .symbolEffect(.pulse, isActive: draft.sending != nil)
                }
                .accessibilityLabel("Anexar")
                .disabled(draft.busy)
                .padding(.bottom, 2)
                .photosPicker(isPresented: $pickPhotos, selection: $photos, maxSelectionCount: max(1, Attach.maxPhotos - draft.images.count), matching: .images)
                .fileImporter(isPresented: $pickFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
                    if case .success(let urls) = result, let first = urls.first, !draft.busy {
                        draft.sending = first.lastPathComponent
                        Task { await send(files: urls) }
                    }
                }
                .onChange(of: photos) { load() }
                HStack(alignment: .bottom, spacing: 6) {
                    TextField(dictation.listening ? String(localized: "Ouvindo…") : placeholder, text: $draft.text, axis: .vertical)
                        .font(.system(size: 16))
                        .lineLimit(1...6)
                        .focused($focused)
                        .accessibilityIdentifier("composer")
                        .padding(.leading, 16).padding(.vertical, 13)
                    if dictation.listening || (draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && draft.images.isEmpty && draft.docs.isEmpty) {
                        Button { ReplyReader.shared.stop(); dictation.toggle { draft.text = $0 } } label: {
                            Image(systemName: dictation.listening ? "stop.fill" : "mic.fill").font(.system(size: 16, weight: .semibold)).foregroundStyle(.white)
                                .frame(width: 38, height: 38).background(dictation.listening ? Theme.danger : Theme.action, in: Circle())
                                .symbolEffect(.pulse, isActive: dictation.listening)
                        }
                        .accessibilityLabel(dictation.listening ? "Parar de ditar" : "Ditar")
                        .padding(dictation.listening && canSend ? 0 : 5)
                        .padding(.vertical, dictation.listening && canSend ? 5 : 0)
                    }
                    if canSend {
                        Button(action: send) {
                            Group {
                                if draft.busy { ProgressView().tint(.white) } else { Image(systemName: "arrow.up").font(.system(size: 16, weight: .bold)) }
                            }
                            .foregroundStyle(.white)
                            .frame(width: 38, height: 38).background(Theme.action, in: Circle())
                        }
                        .disabled(draft.busy)
                        .accessibilityLabel("Enviar")
                        .padding(5)
                        .transition(.scale.combined(with: .opacity))
                    }
                }
                .frame(minHeight: 48)
                .background(Theme.panel, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 24, style: .continuous).strokeBorder(dictation.listening ? Theme.action : .clear, lineWidth: 2))
            }
            .padding(.horizontal, 12).padding(.bottom, 8)
            .animation(.spring(duration: 0.25), value: draft.text.isEmpty)
        }
        .padding(.top, 10)
        .background(Theme.bg)
        .tint(Theme.accent)
        .disabled(draft.posting)
        .onChange(of: offer?.leave) { draft.offered(offer?.leave) }
        .onChange(of: draft.text) { draft.offered(offer?.leave) }
        .onChange(of: draft.leaveCleared) { if draft.leaveCleared { UIAccessibility.post(notification: .announcement, argument: Self.leaveCleared) } }
        // Whether the agents have a computer to open any file on.
        .task(id: attached) { if attached { await store.computers.read() } }
        .onDisappear { dictation.stop(); draft.leave = nil }
    }

    private var canSend: Bool { draft.hasContent }

    private static var leaveCleared: String { String(localized: "Mudou quem receberia os arquivos ou o que pode ir, e a opção de enviar os arquivos foi desmarcada.") }

    private var placeholder: String {
        guard let c = store.conversation(conversationId) else { return String(localized: "Mensagem") }
        if thread != nil { return String(localized: "Responder na thread") }
        return c.isChannel ? String(localized: "Mensagem em #\(c.name)") : String(localized: "Mensagem para \(store.title(of: c))")
    }

    /// What's typed after the last @, while it's being typed.
    private var mentionQuery: String? {
        guard let at = draft.text.range(of: "@", options: .backwards) else { return nil }
        let after = draft.text[at.upperBound...]
        guard !after.contains(" "), at.lowerBound == draft.text.startIndex || draft.text[draft.text.index(before: at.lowerBound)].isWhitespace else { return nil }
        return after.lowercased()
    }

    private func mention(_ handle: String) {
        guard let at = draft.text.range(of: "@", options: .backwards) else { return }
        draft.text.replaceSubrange(at.lowerBound..., with: "@\(handle) ")
    }

    private func load() {
        let picked = photos
        guard !picked.isEmpty else { return }
        photos = []
        draft.loadingPhotos += picked.count
        Task {
            var failed = 0
            for p in picked {
                defer { draft.loadingPhotos -= 1 }
                guard let data = try? await p.loadTransferable(type: Data.self), let jpeg = await Self.jpeg(data) else { failed += 1; continue }
                draft.images.append((name: "foto.jpg", mime: "image/jpeg", data: jpeg))
            }
            if failed > 0 { store.problem = failed == 1 ? String(localized: "Não consegui abrir uma das fotos. Se ela está no iCloud, espere baixar e tente de novo.") : String(localized: "Não consegui abrir \(failed) fotos. Se elas estão no iCloud, espere baixar e tente de novo.") }
        }
    }

    /// A photo as the agents get it: at most 1600 px on its longest side, under the server's 5 MB.
    nonisolated static func jpeg(_ data: Data) async -> Data? {
        guard let ui = UIImage(data: data) else { return nil }
        let small = ui.resized(maxSide: 1600)
        for quality in [0.82, 0.65, 0.5, 0.35] as [CGFloat] {
            if let jpeg = small.jpegData(compressionQuality: quality), jpeg.count < 4_500_000 { return jpeg }
        }
        return nil
    }

    /// A file that isn't a photo goes with the message, as on the desktop: it shows as an attachment
    /// and the agents read what it says. Only one too big for that (TucanoCore's Attach) goes up to the
    /// server (~/Enviados) and the message says where: an agent with a computer opens it there.
    private func send(files: [URL]) async {
        for url in files {
            draft.sending = url.lastPathComponent
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            let data: Data?
            do { data = try await Attach.readForMessage(url, held: draft.docs.map(\.data.count)) }
            catch { store.problem = String(localized: "Não consegui ler \(url.lastPathComponent)."); continue }
            if let data {
                draft.docs.append((name: url.lastPathComponent, data: data))
                continue
            }
            do {
                let path = try await store.upload(url)
                draft.text = (draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "" : draft.text.trimmingCharacters(in: .whitespacesAndNewlines) + "\n") + String(localized: "Arquivo enviado: `\(path)`")
            } catch { store.problem = error.localizedDescription }
        }
        draft.sending = nil
        focused = true
    }

    private func send() {
        guard draft.beginSend() else { return }
        dictation.stop()
        draft.offered(store.fileOffer(draft, in: conversationId)?.leave)
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        draft.finishSend(accepted: store.queue(draft, to: conversationId, thread: thread))
    }
}

/// Above the field: the person lets the agents this message calls have its files, or reads why they can't go.
private struct SendFiles: View {
    let offer: FileOffer
    let draft: ChatDraft

    private var on: Bool { draft.leave != nil && draft.leave == offer.leave }
    private var hint: String {
        offer.takesTurns
            ? String(localized: "Vão para o computador dos agentes só com esta mensagem. Enquanto um usa, o outro responde sem rodar código. O serviço de IA recebe as imagens, os PDFs e o que eles lerem nos outros arquivos.")
            : offer.any
            ? String(localized: "Vão para o computador do agente só com esta mensagem. O serviço de IA recebe as imagens, os PDFs e o que o agente ler nos outros arquivos.")
            : String(localized: "Vão para o serviço de IA só com esta mensagem, nunca com as anteriores.")
    }

    var body: some View {
        Group {
            switch offer.over {
            case .count: Text("Até \(FileOffer.count) imagens e PDFs por mensagem vão para o agente.").font(.caption)
            case .size: Text("Cada imagem ou PDF enviado ao agente pode ter até \(FileOffer.sizeMB) MB.").font(.caption)
            case .total: Text("As imagens e os PDFs enviados ao agente somam no máximo \(FileOffer.totalMB) MB.").font(.caption)
            case nil: option
            }
        }
        .foregroundStyle(Theme.text2)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16)
    }

    private var title: Text {
        let names = offer.agents.map(\.name).formatted(.list(type: .and))
        if offer.takesTurns { return Text("Enviar os arquivos para \(names). Só um por vez roda código") }
        return Text(offer.any ? "Enviar os arquivos para \(names)" : "Enviar imagens e PDFs para \(names)")
    }

    private var option: some View {
        Button { draft.leave = on ? nil : offer.leave } label: {
            HStack(spacing: 10) {
                Image(systemName: on ? "checkmark.circle.fill" : "circle").font(.system(size: 20)).foregroundStyle(on ? Theme.accent : Theme.text3)
                VStack(alignment: .leading, spacing: 2) {
                    title.font(.subheadline.weight(.medium)).foregroundStyle(Theme.text)
                    if on { Text(hint).font(.caption) }
                }
                Spacer(minLength: 0)
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        // A switch, which says that it is off too.
        .accessibilityRepresentation {
            Toggle(isOn: Binding(get: { on }, set: { draft.leave = $0 ? offer.leave : nil })) { title }.accessibilityHint(hint)
        }
    }
}

extension UIImage {
    func resized(maxSide: CGFloat) -> UIImage {
        let scale = min(1, maxSide / max(size.width, size.height))
        guard scale < 1 else { return self }
        let target = CGSize(width: (size.width * scale).rounded(), height: (size.height * scale).rounded())
        // In pixels, not points: the screen's 3x would make a 1600 px photo 4800 px.
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1
        return UIGraphicsImageRenderer(size: target, format: format).image { _ in draw(in: CGRect(origin: .zero, size: target)) }
    }
}


/// Takes the view along while the reply being written grows, only when the person is at the end:
/// someone reading further up isn't pulled down. Only this redraws as the words arrive. iOS 17 can't
/// tell where the person is reading, so there the view stays where it is.
private struct FollowTail: View {
    let live: LiveText
    let atBottom: Bool
    let proxy: ScrollViewProxy
    var body: some View {
        Color.clear
            .onChange(of: live.text) { if #available(iOS 18.0, *), atBottom { proxy.scrollTo("end", anchor: .bottom) } }
    }
}

/// Whether the end of the conversation is on screen, from where the scroll is (iOS 18), and the
/// view kept there while what's below grows (a reply, a picture that loads). iOS 17 can't read the
/// scroll: there only a new message takes the view to the end.
private struct FollowsEnd: ViewModifier {
    @Binding var atBottom: Bool
    let proxy: ScrollViewProxy
    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content
                .onScrollGeometryChange(for: Bool.self) { g in
                    g.contentOffset.y + g.containerSize.height - g.contentInsets.bottom >= g.contentSize.height - 60
                } action: { _, end in
                    if atBottom != end { atBottom = end }
                }
                .onScrollGeometryChange(for: CGFloat.self) { $0.contentSize.height } action: { old, new in
                    if atBottom && new > old { proxy.scrollTo("end", anchor: .bottom) }
                }
        } else {
            content
        }
    }
}

private struct GalleryPanel: View {
    let chat: String
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss

    private var files: [Artifact] {
        store.artifacts.filter { file in
            if let id = file.conversationId { return id == chat }
            guard let id = file.messageId else { return false }
            return store.messageById(id)?.conversationId == chat
        }.sorted { ($0.createdAt ?? 0) > ($1.createdAt ?? 0) }
    }

    var body: some View {
        let items = files
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 16) {
                    if items.isEmpty { Text("Nenhum arquivo nesta conversa.").foregroundStyle(Theme.text2) }
                    ForEach(items) { file in ArtifactStrip(artifacts: [file]) }
                }.padding()
            }
            .navigationTitle("Mídias e arquivos")
            .toolbar { Button("Fechar") { dismiss() } }
            .onChange(of: store.page) { if store.page != nil { dismiss() } }
        }
    }
}

private struct FavoritesPanel: View {
    let chat: String
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let items = store.favorites.filter { $0.chat == chat }
        NavigationStack {
            List {
                if items.isEmpty { Text("Nenhuma mensagem favorita.").foregroundStyle(Theme.text2) }
                ForEach(items, id: \.self) { item in
                    HStack {
                        Button {
                            dismiss()
                            Task {
                                if store.messageById(item.id) == nil { _ = await store.loadOlder(chat, through: item.id) }
                                if let m = store.messageById(item.id), m.conversationId == chat { store.openResult(m) }
                                else { store.problem = String(localized: "Mensagem indisponível. Atualize a conversa.") }
                            }
                        } label: {
                            if let m = store.messageById(item.id), m.conversationId == chat, !m.text.isEmpty {
                                Text(verbatim: m.text).lineLimit(3)
                            } else { Text("Abrir mensagem") }
                        }
                        Spacer()
                        Button { store.toggleFavorite(chat, item.id) } label: {
                            Image(systemName: "xmark").frame(width: 44, height: 44)
                        }.accessibilityLabel("Remover dos favoritos")
                    }.buttonStyle(.borderless)
                }
            }
            .navigationTitle("Mensagens favoritas")
            .toolbar { Button("Fechar") { dismiss() } }
        }
    }
}
