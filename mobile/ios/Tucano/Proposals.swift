import SwiftUI
import TucanoCore
import UIKit

// A memory an agent proposes to keep (Proposals.tsx): exactly the words it would keep, and the yes or no of whoever asked.
// The server decides who sees it; this phone shows what it sends.

struct MemoryProposal: View {
    let reply: AgentReply
    var maxTextHeight: CGFloat? // the room its words have here: longer ones open whole on their own before anyone can approve them
    @Environment(Store.self) private var store
    @State private var tall: CGFloat? // the words, once measured
    @State private var reading = false

    var body: some View {
        let words = Text(reply.proposal?.text ?? "").font(.body).foregroundStyle(Theme.text).textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading).fixedSize(horizontal: false, vertical: true)
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                AgentFace(agent: store.agent(reply.agentId), size: 30)
                Text("Guardar na memória de \(store.agent(reply.agentId)?.name ?? String(localized: "O agente"))").font(.subheadline.bold()).foregroundStyle(Theme.text)
            }
            if let maxTextHeight {
                ScrollView { words.onGeometryChange(for: CGFloat.self) { $0.size.height } action: { tall = $0 } }
                    .frame(height: min(tall ?? maxTextHeight, maxTextHeight))
            } else { words }
            Text("Vale só para as próximas respostas nesta conversa, e quem lê a conversa pode ler esta memória. Nada é guardado antes da sua aprovação.")
                .font(.footnote).foregroundStyle(Theme.text2).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                button("Recusar", fill: Theme.chip, text: Theme.danger) { decide(false) }
                let whole = allInView(tall, room: maxTextHeight)
                if whole || tall == nil {
                    button("Aprovar", fill: Theme.action, text: .white) { decide(true) }.disabled(!whole)
                } else {
                    button("Ver tudo", fill: Theme.action, text: .white) { reading = true }
                }
            }
            .disabled(store.isDeciding(reply)).opacity(store.isDeciding(reply) ? 0.6 : 1)
        }
        .sheet(isPresented: $reading) {
            NavigationStack {
                ScrollView { MemoryProposal(reply: reply).padding(20) }
                    .background(Theme.bg)
                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Fechar") { reading = false } } }
            }
            .tint(Theme.accent)
        }
    }

    private func button(_ title: LocalizedStringKey, fill: Color, text: Color, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title).font(.system(size: 15, weight: .semibold)).foregroundStyle(text)
                .frame(maxWidth: .infinity, minHeight: 46).background(fill, in: Capsule()).contentShape(Capsule())
        }
        .buttonStyle(.plain)
    }

    private func decide(_ approve: Bool) {
        Task {
            do {
                guard let ended = try await store.decide(reply, approve: approve) else { return }
                if ended == "done" { UINotificationFeedbackGenerator().notificationOccurred(.success) }
                tell(ended)
            } catch { store.problem = error.localizedDescription }
        }
    }

    /// Says how it ended. The server may end it another way than asked.
    private func tell(_ ended: String) {
        switch ended {
        case "done": store.notice = String(localized: "Guardado. Você pode mudar ou apagar na página Memória.")
        case "refused": store.notice = String(localized: "Você recusou. Nada foi guardado.")
        case "expired": store.problem = String(localized: "Expirou sem decisão. Nada foi guardado.")
        case "revoked": store.problem = String(localized: "Nada foi guardado: seu acesso mudou antes da aprovação.")
        case "failed": store.problem = String(localized: "Nada foi guardado: este agente já guarda o máximo de memórias desta conversa. Apague uma na página Memória e peça de novo.")
        default: store.problem = String(localized: "Sua decisão foi enviada, mas não consegui ver como terminou. Confira na página Memória.")
        }
    }
}

/// Over the field, in the conversation it came from: the oldest one. The next shows once this is decided.
struct ChatProposal: View {
    let conversationId: String
    let thread: String?
    @Environment(Store.self) private var store

    var body: some View {
        if let reply = store.proposedMemories(conversationId, thread: thread).first {
            MemoryProposal(reply: reply, maxTextHeight: 150).id(reply.id)
                .padding(14)
                .background(Theme.panel, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                .padding(.horizontal, 12).padding(.bottom, 8)
        }
    }
}
