import SwiftUI
import TucanoCore
import UIKit

// An agent in test: made, and seen only by who manages agents, until one of them releases it to the team. There is no way
// back to test.

extension Store: AgentServer {}

/// Whether a new agent starts in test, where that is offered (Store.testsAgents(first:)).
struct TestFirst: View {
    @Binding var testing: Bool

    var body: some View {
        Toggle(isOn: $testing) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Testar antes de liberar para a equipe")
                Text("Até você liberar, só quem gerencia agentes vê este agente, e ele não lê o que está aberto a todos os agentes.").font(.footnote).foregroundStyle(Theme.text3)
            }
        }
    }
}

/// "Em teste", by the agent's name.
struct TestBadge: View {
    let agent: Agent

    var body: some View {
        if agent.shownInTest {
            Text("Em teste").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.text2).lineLimit(1).fixedSize()
                .padding(.horizontal, 8).padding(.vertical, 2)
                .background(Theme.panel, in: Capsule())
        }
    }
}

/// What being in test means, on its page and over the field of its conversation, with the way out for who may give it.
struct AgentInTest: View {
    let agent: Agent
    @Environment(Store.self) private var store

    var body: some View {
        if agent.shownInTest {
            VStack(alignment: .leading, spacing: 8) {
                Text("\(String(localized: "Em teste. Só quem gerencia agentes vê \(agent.name), e só em conversa privada.")) \(String(localized: "Até ser liberado, não lê o que está aberto a todos os agentes."))" as String)
                    .font(.system(size: 14)).foregroundStyle(Theme.text2).fixedSize(horizontal: false, vertical: true)
                if store.releases(agent) {
                    Button("Liberar para a equipe") { Task { await release() } }
                        .font(.system(size: 14, weight: .semibold)).foregroundStyle(Theme.actionText)
                        .frame(minHeight: 44).contentShape(Rectangle())
                        .buttonStyle(.plain)
                        .disabled(store.releasing(agent.id))
                        .opacity(store.releasing(agent.id) ? 0.5 : 1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 14).padding(.vertical, 10)
            .background(Theme.panel, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        }
    }

    private func release() async {
        do {
            guard try await store.releaseAgent(agent.id) else { return }
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            store.notice = String(localized: "\(agent.name) já está disponível para a equipe.")
        } catch { store.problem = error.localizedDescription }
    }
}
