import SwiftUI
import TucanoCore

// That someone paused every agent, said to everyone and not only to who can resume them, where the page says it
// (Paused.tsx): on the tabs as over its list of conversations (Sidebar.tsx), over the field (PostgresAgents.tsx
// ReplyLines) and by the agents that @ offers (agents-off.ts).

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
        if store.pausedOver(conversationId, thread: thread) {
            Text(words).font(.system(size: 14)).foregroundStyle(Theme.text2)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16).padding(.vertical, 8)
        }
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
        if store.paused, store.agentAccess.answers, !store.pausedOver(conversationId, thread: thread) {
            Text("Os agentes estão pausados agora.").font(.system(size: 13)).foregroundStyle(Theme.text2)
                .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16)
        }
    }
}
