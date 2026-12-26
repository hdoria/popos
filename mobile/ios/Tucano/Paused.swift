import SwiftUI
import TucanoCore

// That someone paused every agent, said to everyone and not only to who can resume them, where the page says it
// (Paused.tsx): on the tabs as over its list of conversations (Sidebar.tsx), over the field (PostgresAgents.tsx
// ReplyLines), and by the agents that @ offers, over the routines and in the arrival (agents-off.ts).

/// On a tab: everyone reads it, and an administrator lets them go on.
struct AgentsPaused: View {
    @Environment(Store.self) private var store

    var body: some View {
        if store.paused {
            HStack(spacing: 8) {
                Image(systemName: "pause.circle.fill").font(.system(size: 16)).foregroundStyle(Theme.warn).accessibilityHidden(true)
                Text("Agentes pausados").font(.system(size: 14, weight: .semibold)).foregroundStyle(Theme.text)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if store.isAdmin, store.serves("pauseAgents") {
                    Button { Task { await store.setPaused(false) } } label: {
                        Text("Retomar").font(.system(size: 14, weight: .bold)).foregroundStyle(Theme.actionText)
                            .frame(minHeight: 44).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 14).frame(minHeight: 44)
            .background(Theme.panel, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        }
    }
}

/// Over the field, when no reply comes to what is written there.
struct PausedOver: View {
    let conversationId: String
    let thread: String?
    @Environment(Store.self) private var store

    var body: some View {
        let paused = store.pausedOver(conversationId, thread: thread)
        VStack(spacing: 0) {
            if paused {
                Text(words).font(.system(size: 14)).foregroundStyle(Theme.text2)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 16).padding(.vertical, 8)
            }
        }
        .announces(paused ? words : nil)
    }

    private var words: String {
        guard let c = store.conversation(conversationId), !c.isChannel, let a = store.agent(c.name) else { return String(localized: "Os agentes estão pausados agora.") }
        return String(localized: "Os agentes estão pausados. Suas mensagens para \(a.name) ficam salvas, mas não vai ter resposta.")
    }
}

/// By the agents that @ offers, unless it is already said over the field, or it isn't the pause that stops them.
struct PausedMention: View {
    let conversationId: String
    let thread: String?
    @Environment(Store.self) private var store

    var body: some View {
        if store.saysPaused, !store.pausedOver(conversationId, thread: thread) {
            Text("Os agentes estão pausados agora.").font(.system(size: 13)).foregroundStyle(Theme.text2)
                .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16)
        }
    }
}

/// Over the routines: none of them runs until the pause ends.
struct PausedNow: View {
    static var words: String { String(localized: "Os agentes estão pausados agora.") }

    var body: some View {
        Text(Self.words).font(.system(size: 14)).foregroundStyle(Theme.text2)
            .fixedSize(horizontal: false, vertical: true)
    }
}

extension View {
    /// VoiceOver says it when it changes with this on screen, as the page's `aria-live` does. What was there already is read in its place.
    func announces(_ words: String?) -> some View { modifier(Announces(words: words)) }
}

private struct Announces: ViewModifier {
    let words: String?
    @State private var shown = false // not under another screen, which may say the same

    func body(content: Content) -> some View {
        content
            .onAppear { shown = true }
            .onDisappear { shown = false }
            .onChange(of: words) { if shown, let words { UIAccessibility.post(notification: .announcement, argument: words) } }
    }
}
