import SwiftUI
import TucanoCore

// Around a conversation, the marks of work one agent handed another: what a reply asked of whom,
// where a request's answer goes, and the answer that came back, folded.

/// Under a reply: what it asked of other agents (each opens its thread), where a request's answer
/// goes and how it stands, and where an answer that came back was worked on.
struct AskNotes: View {
    let message: Message
    let run: Run
    @Environment(Store.self) private var store

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(run.asks, id: \.id) { ref in
                chip(asked: true, ref)
                // The approval its work waits on, decided right here (Tucano 0.2.34 keeps it on the request).
                if let id = store.asks.first(where: { $0.id == ref.id && $0.isOpen })?.approval,
                   let a = store.approvals.first(where: { $0.id == id && $0.isPending }) {
                    ApprovalCard(approval: a)
                }
            }
            if let ref = run.ask {
                if ref.rootId == message.id { note(ref) } else if ref.conversationId != message.conversationId { chip(asked: false, ref) }
            }
        }
    }

    private func chip(asked: Bool, _ ref: AskRef) -> some View {
        let place = store.place(ref.conversationId)
        let label = asked ? String(localized: "Pediu a") : String(localized: "Do pedido a")
        let name = store.agent(ref.to)?.name ?? String(localized: "um agente")
        // Under the reply that asked: how it stands now, as on the computer.
        let ask = asked ? store.asks.first { $0.id == ref.id } : nil
        return Button { store.open(ref) } label: {
            HStack(spacing: 6) {
                Image(systemName: "person.2.fill").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.text3)
                Text(label).font(.caption.weight(.semibold)).foregroundStyle(Theme.text2)
                Text(name).font(.caption.weight(.bold)).foregroundStyle(Theme.text).lineLimit(1)
                if let place { Text(place).font(.caption).foregroundStyle(Theme.text3) }
                if let ask {
                    let (text, tint) = Self.state(ask, waiting: waitsOnMe(ask))
                    HStack(spacing: 4) {
                        Circle().fill(tint).frame(width: 6, height: 6)
                        Text(text).font(.caption.weight(.semibold)).foregroundStyle(Theme.text2).lineLimit(1)
                    }
                }
                if place != nil { Image(systemName: "chevron.right").font(.system(size: 10, weight: .bold)).foregroundStyle(Theme.actionText) }
            }
            .padding(.horizontal, 12).frame(minHeight: 34)
            .background(Theme.panel, in: Capsule())
        }
        .buttonStyle(.plain).disabled(place == nil)
    }

    /// The request itself, where it was delivered: how it stands, and where its answer goes.
    private func note(_ ref: AskRef) -> some View {
        let ask = store.asks.first { $0.id == ref.id }
        let from = store.agent(message.author.agentId)?.name
        return Flow(spacing: 6) {
            Image(systemName: "person.2.fill").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.text3).frame(height: 22)
            Text("Pedido").font(.caption.weight(.bold)).foregroundStyle(Theme.text2).frame(height: 22)
            if let ask {
                let (text, tint) = Self.state(ask)
                HStack(spacing: 5) {
                    Circle().fill(tint).frame(width: 6, height: 6)
                    Text(text).font(.caption.weight(.semibold)).foregroundStyle(Theme.text2).fixedSize()
                }
                .padding(.horizontal, 8).frame(height: 22).background(Theme.chip, in: Capsule())
            }
            Text(from.map { String(localized: "a resposta volta pra \($0)") } ?? String(localized: "a resposta volta pra quem pediu")).font(.caption).foregroundStyle(Theme.text3).fixedSize().frame(height: 22)
        }
        .padding(.leading, 4)
    }

    /// Its work stopped on an approval that is still mine to give.
    private func waitsOnMe(_ ask: Ask) -> Bool {
        guard ask.isOpen, let id = ask.approval else { return false }
        return store.approvals.contains { $0.id == id && $0.isPending }
    }

    static func state(_ ask: Ask, waiting: Bool = false) -> (String, Color) {
        switch ask.state {
        case "open": ask.asking != nil ? (String(localized: "com uma dúvida"), Theme.warn) : waiting ? (String(localized: "esperando sua aprovação"), Theme.warn) : (String(localized: "trabalhando"), Theme.action)
        case "done": (String(localized: "concluído"), Theme.good)
        case "cancelled": (String(localized: "cancelado"), Theme.text3)
        default: (String(localized: "não terminou"), Theme.warn)
        }
    }
}

/// What came back from handed work, where it was asked: a line saying who answered (or asks), with
/// the whole of it one tap away and a way to its thread. Whoever was asked says what came of it after.
struct ReturnedLine: View {
    @Environment(Store.self) private var store
    let message: Message
    let ref: AskRef
    let text: String
    @State private var open = false

    /// Without the line that says which request it is about ("Sobre o pedido em #canal:").
    private var body_: String {
        guard let cut = text.range(of: ":\n\n") else { return text }
        return String(text[cut.upperBound...])
    }

    var body: some View {
        let agent = store.agent(ref.to)
        let name = agent?.name ?? String(localized: "um agente")
        let answer = ref.back == "result"
        VStack(alignment: .leading, spacing: 8) {
            Flow(spacing: 10) {
                HStack(spacing: 6) {
                    AgentFace(agent: agent, size: 18)
                    Text(answer ? String(localized: "\(name) respondeu") : String(localized: "\(name) tem uma pergunta")).font(.footnote.weight(.semibold)).foregroundStyle(Theme.text2)
                }
                Button { withAnimation(.spring(duration: 0.3)) { open.toggle() } } label: {
                    Text(open ? String(localized: "Recolher") : answer ? String(localized: "Ver resposta") : String(localized: "Ver pergunta")).font(.footnote.weight(.semibold)).foregroundStyle(Theme.actionText)
                }
                .buttonStyle(.plain)
                if store.conversation(ref.conversationId) != nil {
                    Button { store.open(ref) } label: { Text("Abrir a thread").font(.footnote.weight(.semibold)).foregroundStyle(Theme.actionText) }
                        .buttonStyle(.plain)
                }
            }
            if open {
                MarkdownView(text: body_, size: 16).foregroundStyle(Theme.text)
                    .padding(.horizontal, 16).padding(.vertical, 12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Theme.panel, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 18).padding(.vertical, 8)
    }
}
