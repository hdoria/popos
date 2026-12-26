import SwiftUI
import TucanoCore
import UIKit

/// The first minutes on a Tucano, once per Tucano on this phone. RootView shows it in place of the
/// tabs until `done` (which is what records the agreement), and `leave` goes back to the servers.
///
/// - Anyone who connected by QR code or link: Achamos seu Tucano → O combinado. Who joined by an
///   invite (InviteSheet was their step 1) starts at O combinado.
/// - Then what is missing: Primeiro, você (without a name), the first agent (the owner, while the
///   server says there is none: FirstAgentFlow) and Conheça o time (who an invite just brought).
///
/// The steps are decided once (TucanoCore's OpeningStep), when the first snapshot arrives; until
/// then, a calm wait.
struct OnboardingFlow: View {
    @Environment(Store.self) private var store
    @Environment(Servers.self) private var servers
    let done: () -> Void
    let leave: () -> Void

    typealias Step = OpeningStep

    @State private var steps: [Step] = []
    @State private var at = 0
    @State private var forward = true
    @State private var invited = false

    var body: some View {
        ZStack {
            Theme.bg.ignoresSafeArea()
            if steps.isEmpty {
                OnboardingWait(phase: store.phase, home: store.server.pin != nil, leave: leave).transition(.opacity)
            } else {
                screen(steps[at])
                    .id(steps[at])
                    .transition(.asymmetric(
                        insertion: .move(edge: forward ? .trailing : .leading).combined(with: .opacity),
                        removal: .move(edge: forward ? .leading : .trailing).combined(with: .opacity)))
            }
        }
        .animation(.spring(duration: 0.45, bounce: 0.12), value: at)
        .animation(.easeInOut(duration: 0.3), value: steps.isEmpty)
        .onAppear(perform: plan)
        .onChange(of: store.phase) { plan() }
    }

    @ViewBuilder private func screen(_ step: Step) -> some View {
        switch step {
        case .found:
            FoundStep(next: { next() }, notThis: notThis, back: leave)
        case .deal:
            DealStep(back: at > 0 ? { back() } : nil, step: dot(of: .deal), of: dots, agree: agreed, decline: leave)
        case .you:
            YouStep(back: back, step: dot(of: .you), of: dots, next: { next() })
        case .firstAgent:
            FirstAgentFlow(done: { next() }, later: { next(later: true) }, gone: { if store.phase != .signedOut { next() } })
        case .team:
            TeamStep(step: dot(of: .team), of: dots, done: { next() })
        }
    }

    // MARK: the plan

    private func plan() {
        guard steps.isEmpty, store.phase == .live else { return }
        invited = OnboardingMemo.invited(store.server)
        let named = store.you == nil || (!store.needsName && store.me?.name.trimmingCharacters(in: .whitespaces).isEmpty == false)
        steps = Step.plan(joined: invited && !store.isAdmin, named: named, setup: store.firstSetup, agents: !store.team.isEmpty, arrival: store.arrival)
    }

    /// The steps with dots: all but "Achamos"; for the invitee, the invite was the first.
    private var dotted: [Step] { steps.filter { $0 != .found } }
    private var dots: Int { dotted.count + (invited && !steps.contains(.found) ? 1 : 0) }
    private func dot(of step: Step) -> Int { (dotted.firstIndex(of: step) ?? 0) + 1 + (invited && !steps.contains(.found) ? 1 : 0) }

    // MARK: moving

    private func go(_ to: Int) {
        guard steps.indices.contains(to) else { return }
        forward = to > at
        // The direction first, so the screen leaving takes it too; then the move.
        Task { @MainActor in at = to }
    }

    /// The app goes on even when what the server has to know of the step isn't saved.
    private func next(later: Bool = false) {
        if steps.indices.contains(at) {
            let step = steps[at]
            Task { await store.leftStep(step, later: later) }
        }
        if let to = Step.goes(steps, from: at, by: 1, lacksAgent: store.lacksFirstAgent) { go(to) } else { finish() }
    }
    private func back() { if let to = Step.goes(steps, from: at, by: -1, lacksAgent: store.lacksFirstAgent) { go(to) } }

    /// "Combinado, continuar". What an invitee said they do is saved now, as their "about".
    private func agreed() {
        if let about = OnboardingMemo.about(store.server), let me = store.me, me.about.isEmpty {
            Task { await store.tellAbout(me.name, about) }
        }
        OnboardingMemo.clearAbout(store.server)
        next()
    }

    private func finish() {
        OnboardingMemo.clear(store.server)
        done()
    }

    /// "Não é esse": this phone forgets that Tucano, and goes back.
    private func notThis() {
        let s = store.server
        servers.forget(s)
        Task { await ServerWebView.forget(s) }
        leave()
    }
}

// MARK: waiting for the first snapshot

/// Until the first snapshot. Never a dead end: when the Tucano doesn't answer (it's off, the phone
/// is away from the home Wi-Fi, the address changed), it says so after a few seconds, with a way back.
private struct OnboardingWait: View {
    let phase: Store.Phase
    let home: Bool // a Tucano on a computer at home (a pinned certificate): reached on its Wi-Fi only
    let leave: () -> Void
    @State private var breathe = false
    @State private var slow = false
    @Environment(\.accessibilityReduceMotion) private var still

    /// Not there yet: it said it can't reach the Tucano, or it has been trying for a while.
    private var stuck: Bool { phase == .offline || (phase == .connecting && slow) }

    var body: some View {
        VStack(spacing: 22) {
            Spacer()
            ToucanOnBlob(blob: 150, toucan: 110, shape: BlobShape(h: (0.44, 0.56, 0.52, 0.48), v: (0.50, 0.44, 0.56, 0.50)))
                .scaleEffect(breathe ? 1.04 : 0.97)
            VStack(spacing: 8) {
                Text(title).font(.display(24, .black)).foregroundStyle(Theme.text).multilineTextAlignment(.center)
                Text(subtitle).font(.system(size: 15)).foregroundStyle(Theme.text2).multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 32)
            if phase != .signedOut { ProgressView().tint(Theme.text3) }
            Spacer()
            if stuck || phase == .signedOut {
                VStack(spacing: 4) {
                    if home && stuck {
                        // The local network permission lives in the app's page of Settings.
                        Button("Abrir os Ajustes do iPhone") {
                            if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                        }
                        .buttonStyle(.soft)
                    }
                    Button("Voltar", action: leave).buttonStyle(.quiet)
                }
                .padding(.horizontal, 24).padding(.bottom, 8)
                .transition(.opacity)
            }
        }
        .animation(.easeInOut(duration: 0.3), value: stuck)
        .accessibilityElement(children: .contain)
        .onAppear {
            guard !still else { return }
            withAnimation(.easeInOut(duration: 1.4).repeatForever(autoreverses: true)) { breathe = true }
        }
        .task {
            try? await Task.sleep(nanoseconds: 8_000_000_000)
            slow = true
        }
    }

    private var title: String {
        if phase == .signedOut { return String(localized: "O acesso a este Tucano não vale mais") }
        if stuck { return home ? String(localized: "Não achei seu computador") : String(localized: "Seu Tucano não respondeu") }
        return home ? String(localized: "Procurando seu computador…") : String(localized: "Abrindo seu Tucano…")
    }

    private var subtitle: String {
        if phase == .signedOut { return String(localized: "Peça um novo convite, ou conecte de novo com o QR code.") }
        if stuck {
            return home
                ? String(localized: "Deixe o iPhone no mesmo Wi-Fi do computador, com o computador ligado e o Tucano aberto. Se você negou o acesso à rede local, ligue em Ajustes › Tucano › Rede local. Se o computador mudou de rede, volte e leia o QR de novo.")
                : String(localized: "Veja se o iPhone está na internet. Continuo tentando enquanto isso.")
        }
        return String(localized: "Só um instante.")
    }
}

// MARK: Achamos seu Tucano

private struct FoundStep: View {
    @Environment(Store.self) private var store
    let next: () -> Void
    let notThis: () -> Void
    let back: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            OnboardingBar(back: back).padding(.horizontal, 24).padding(.top, 8)
            ScrollView {
                VStack(spacing: 0) {
                    ZStack(alignment: .bottomTrailing) {
                        ToucanOnBlob(blob: 180, toucan: 132, shape: BlobShape(h: (0.44, 0.56, 0.52, 0.48), v: (0.50, 0.44, 0.56, 0.50)))
                        Image(systemName: "checkmark").font(.system(size: 20, weight: .heavy)).foregroundStyle(.white)
                            .frame(width: 46, height: 46).background(Theme.good, in: Circle())
                            .overlay(Circle().strokeBorder(Theme.bg, lineWidth: 4))
                            .offset(x: -4, y: -6)
                            .accessibilityHidden(true)
                    }
                    .frame(width: 180, height: 180)
                    .padding(.top, 30)

                    Text("Achamos seu Tucano").font(.display(34, .black)).foregroundStyle(Theme.text)
                        .multilineTextAlignment(.center).padding(.top, 30)
                    Text(found)
                        .font(.system(size: 16)).foregroundStyle(Theme.text2).multilineTextAlignment(.center)
                        .padding(.top, 10)

                    VStack(spacing: 0) {
                        row(store.server.name, place) {
                            Circle().fill(Theme.good).frame(width: 10, height: 10).frame(width: 22)
                        }
                        line
                        row(roleTitle, roleDetail) {
                            Image(systemName: roleIcon).font(.system(size: 18, weight: .semibold)).foregroundStyle(Theme.actionText).frame(width: 22)
                        }
                        line
                        row(teamTitle, teamDetail) {
                            if store.team.isEmpty {
                                Image(systemName: "square.on.square").font(.system(size: 18, weight: .semibold)).foregroundStyle(Theme.text2).frame(width: 22)
                            } else {
                                FaceStack(agents: store.team, size: 30, max: 3, ring: Theme.panel)
                            }
                        }
                    }
                    .padding(.horizontal, 18).padding(.vertical, 6)
                    .background(Theme.panel, in: RoundedRectangle(cornerRadius: 26, style: .continuous))
                    .padding(.top, 28)
                }
                .padding(.horizontal, 24).padding(.bottom, 20)
            }
        }
        .safeAreaInset(edge: .bottom) {
            VStack(spacing: 4) {
                Button("Conectar", action: next).buttonStyle(.big)
                Button("Não é esse", action: notThis).buttonStyle(.quiet)
            }
            .padding(.horizontal, 24).padding(.top, 8).padding(.bottom, 8)
            .background(Theme.bg)
        }
    }

    private var line: some View { Rectangle().fill(Theme.bg).frame(height: 1) }

    /// On a computer at home it's the person's own Tucano, maybe with no team at all: no talk of one.
    private var found: String {
        if store.server.pin != nil {
            return store.team.isEmpty ? String(localized: "Ele está no seu computador e pronto pra ganhar agentes.") : String(localized: "Ele está no seu computador, com seus agentes.")
        }
        return store.team.isEmpty ? String(localized: "Ele está no ar e pronto pra ganhar um time.") : String(localized: "Ele está no ar, com o time pronto pra trabalhar.")
    }

    private func row<Icon: View>(_ title: String, _ detail: String, @ViewBuilder icon: () -> Icon) -> some View {
        HStack(spacing: 12) {
            icon()
            VStack(alignment: .leading, spacing: 1) {
                Text(title).font(.system(size: 15, weight: .bold)).foregroundStyle(Theme.text).lineLimit(1).minimumScaleFactor(0.8)
                Text(detail).font(.system(size: 13)).foregroundStyle(Theme.text3).lineLimit(2)
            }
            Spacer(minLength: 0)
        }
        .frame(minHeight: 60)
        .accessibilityElement(children: .combine)
    }

    /// Where it runs: Tucano Pro (hosted for you), a computer at home, or a server of one's own.
    private var place: String {
        if store.server.origin.host?.hasSuffix(".pro.tucano.sh") == true { return String(localized: "Tucano Pro · no ar") }
        if store.server.pin != nil { return String(localized: "No seu computador · no ar") }
        return String(localized: "No seu servidor · no ar")
    }

    private var role: String { store.isOwner ? "owner" : store.me?.role ?? "member" }
    private var roleIcon: String { role == "owner" ? "crown" : role == "admin" ? "person.badge.key" : "person" }
    private var roleTitle: String {
        switch role {
        case "owner": String(localized: "Você entra como dono")
        case "admin": String(localized: "Você entra como admin")
        default: String(localized: "Você entra como membro")
        }
    }
    private var roleDetail: String {
        switch role {
        case "owner" where store.server.pin != nil: String(localized: "Suas conversas e aprovações, aqui no iPhone")
        case "owner": String(localized: "Quem cria agentes e chama o time é você")
        case "admin": String(localized: "Você também cria agentes e chama o time")
        default: String(localized: "Você conversa com os agentes e o time")
        }
    }

    private var teamTitle: String {
        store.team.isEmpty ? String(localized: "Nenhum agente ainda") : store.team.count == 1 ? String(localized: "1 agente no time") : String(localized: "\(store.team.count) agentes no time")
    }
    private var teamDetail: String {
        if store.team.isEmpty {
            if store.lacksFirstAgent, store.firstSetup?.later == false { return String(localized: "A gente monta o primeiro junto, em 1 minuto") }
            return store.managesAgents ? String(localized: "Você cria o primeiro quando quiser") : String(localized: "Quem cuida do Tucano cria os agentes")
        }
        return store.team.prefix(4).map(\.name).formatted(.list(type: .and))
    }
}

// MARK: O combinado

private struct DealStep: View {
    let back: (() -> Void)?
    let step: Int
    let of: Int
    let agree: () -> Void
    let decline: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            OnboardingBar(back: back, step: step, of: of).padding(.horizontal, 24).padding(.top, 8)
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    Headline(title: String(localized: "O combinado"), subtitle: String(localized: "Quatro coisas antes de começar. Leva 20 segundos."))
                        .padding(.top, 26)
                    VStack(alignment: .leading, spacing: 22) {
                        point("sparkles", tint: Theme.agentText("violet"), fill: Theme.agentSoft("violet"),
                              String(localized: "Seus agentes são IA"),
                              String(localized: "O que você manda vai pros provedores de IA deste Tucano, como Anthropic, OpenAI ou Google, pra gerar as respostas."))
                        point("person.badge.key", tint: Theme.actionText, fill: Theme.accentSoft,
                              String(localized: "Quem cuida do Tucano decide"),
                              String(localized: "Os provedores e o que os agentes acessam são escolha do dono do time."))
                        point("lock", tint: Theme.agentText("teal"), fill: Theme.agentSoft("teal"),
                              String(localized: "Sem anúncio, sem rastreamento"),
                              String(localized: "O app só fala com o seu Tucano."))
                        point("flag", tint: Theme.danger, fill: Theme.danger.opacity(0.14),
                              String(localized: "Respeito, sem exceção"),
                              String(localized: "Conteúdo ofensivo ou abusivo tira o acesso. Pra denunciar algo, toque e segure."))
                    }
                    .padding(.top, 26)
                }
                .padding(.horizontal, 24).padding(.bottom, 20)
            }
        }
        .safeAreaInset(edge: .bottom) {
            VStack(spacing: 4) {
                Link("Ler a política de privacidade", destination: Help.privacy)
                    .font(.system(size: 14, weight: .semibold)).foregroundStyle(Theme.actionText)
                    .frame(minHeight: 44).padding(.bottom, 2)
                Button("Combinado, continuar", action: agree).buttonStyle(.big)
                Button("Agora não", action: decline).buttonStyle(.quiet)
            }
            .padding(.horizontal, 24).padding(.top, 4).padding(.bottom, 8)
            .background(Theme.bg)
        }
    }

    private func point(_ icon: String, tint: Color, fill: Color, _ title: String, _ text: String) -> some View {
        HStack(alignment: .top, spacing: 14) {
            Image(systemName: icon).font(.system(size: 20, weight: .semibold)).foregroundStyle(tint)
                .frame(width: 44, height: 44).background(fill, in: RoundedRectangle(cornerRadius: 15, style: .continuous))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text(title).font(.system(size: 17, weight: .bold)).foregroundStyle(Theme.text)
                Text(text).font(.system(size: 15)).lineSpacing(2).foregroundStyle(Theme.text2).fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

// MARK: Primeiro, você

private struct YouStep: View {
    @Environment(Store.self) private var store
    let back: () -> Void
    let step: Int
    let of: Int
    let next: () -> Void
    @State private var name = ""
    @State private var busy = false
    @State private var problem: String?
    @FocusState private var typing: Bool

    private var ready: Bool { !name.trimmingCharacters(in: .whitespaces).isEmpty }

    var body: some View {
        VStack(spacing: 0) {
            OnboardingBar(back: back, step: step, of: of).disabled(busy).padding(.horizontal, 24).padding(.top, 8)
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    Headline(title: String(localized: "Primeiro, você"), subtitle: String(localized: "Os agentes usam isso pra saber com quem falam e pra quem trabalham."))
                        .padding(.top, 26)
                    Text("Como te chamam?").font(.system(size: 14, weight: .semibold)).foregroundStyle(Theme.text2).padding(.top, 26)
                    BigField(placeholder: String(localized: "Seu nome"), text: $name, focused: typing)
                        .focused($typing)
                        .textContentType(.name).autocorrectionDisabled().submitLabel(.continue)
                        .onSubmit(save)
                        .onChange(of: name) { before, now in name = limited(before, now, max: 60, saved: store.me?.name ?? "") }
                        .disabled(busy)
                        .padding(.top, 8)
                    if let problem {
                        Label(problem, systemImage: "exclamationmark.circle.fill")
                            .font(.system(size: 15, weight: .medium)).foregroundStyle(Theme.danger)
                            .fixedSize(horizontal: false, vertical: true).padding(.top, 18)
                    }
                }
                .padding(.horizontal, 24).padding(.bottom, 20)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .safeAreaInset(edge: .bottom) {
            Button(action: save) {
                if busy { ProgressView().tint(.white) } else { Text("Continuar") }
            }
            .buttonStyle(.big)
            .disabled(busy || !ready)
            .opacity(ready ? 1 : 0.5)
            .padding(.horizontal, 24).padding(.top, 8).padding(.bottom, 8)
            .background(Theme.bg)
        }
        .onAppear {
            if name.isEmpty { name = store.me?.name ?? "" }
            if name.isEmpty { typing = true }
        }
    }

    private func save() {
        guard ready, !busy else { return }
        busy = true
        problem = nil
        typing = false
        let name = name.trimmingCharacters(in: .whitespaces)
        Task {
            defer { busy = false }
            do {
                if name != store.me?.name || store.needsName { try await store.setMyName(name) }
                next()
            } catch { problem = error.localizedDescription }
        }
    }
}

// MARK: Conheça o time

private struct TeamStep: View {
    @Environment(Store.self) private var store
    let step: Int
    let of: Int
    let done: () -> Void
    @State private var page: String?
    @State private var kept: Arrival? // as it was when it opened: writing to an agent from another device ends it, and this step stays

    private var arrival: Arrival? { store.arrival ?? kept }
    private var team: [Agent] { (arrival?.agentIds ?? []).compactMap { store.agent($0) }.filter { !$0.archived } }
    private var by: Person? { arrival?.by(in: store.people) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            OnboardingBar(step: step, of: of, skip: done).padding(.horizontal, 24).padding(.top, 8)
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    Text(hello).font(.display(32, .black)).foregroundStyle(Theme.text)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, 24).padding(.top, 22)
                    Text(words)
                        .font(.system(size: 16)).foregroundStyle(Theme.text2).fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, 24).padding(.top, 10)

                    carousel.padding(.top, 24)

                    if team.count > 1 {
                        HStack(spacing: 6) {
                            ForEach(team) { a in
                                Capsule().fill(a.id == (page ?? team.first?.id) ? Theme.ink : Theme.track)
                                    .frame(width: a.id == (page ?? team.first?.id) ? 18 : 6, height: 6)
                            }
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.top, 16)
                        .animation(.spring(duration: 0.3), value: page)
                        .accessibilityHidden(true)
                    }

                    if !others.isEmpty {
                        HStack(spacing: 12) {
                            HStack(spacing: -10) {
                                ForEach(others.prefix(3)) { p in
                                    PersonFace(person: p, size: 34).overlay(Circle().strokeBorder(Theme.bg, lineWidth: 2))
                                }
                            }
                            .accessibilityHidden(true)
                            Text(alsoHere).font(.system(size: 14)).foregroundStyle(Theme.text2).fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(.horizontal, 24).padding(.top, 22)
                    }
                }
                .padding(.bottom, 20)
            }
        }
        .safeAreaInset(edge: .bottom) {
            Button("Começar", action: done).buttonStyle(.big)
                .padding(.horizontal, 24).padding(.top, 8).padding(.bottom, 8)
                .background(Theme.bg)
        }
        .onChange(of: store.arrival, initial: true) { if let now = store.arrival { kept = now } }
        .announces(words)
    }

    /// Who invited them, and what to do with who answers them (or whom to ask, when nobody does).
    private var words: String {
        var said: [String] = []
        if let by { said.append(String(localized: "\(by.firstName) te chamou.")) }
        switch Arrival.Team(agents: team.count, paused: store.saysPaused) {
        case .meet: said.append(String(localized: "Cada agente faz uma coisa bem. Fale com eles como falaria com um colega."))
        case .paused: said.append(PausedNow.words)
        case .nobody:
            said.append(String(localized: "Ainda não há agente que responda a você."))
            if let who = arrival?.helps(in: store.people) { said.append(String(localized: "Peça acesso a \(who.firstName).")) }
        }
        return said.joined(separator: " ")
    }

    private var hello: String {
        let first = store.me?.firstName ?? ""
        return first.isEmpty ? String(localized: "Esse é o seu time.") : String(localized: "Oi, \(first)!\nEsse é o seu time.")
    }

    private var carousel: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(alignment: .top, spacing: 14) {
                ForEach(team) { a in
                    AgentCard(agent: a).frame(width: 300).frame(maxHeight: .infinity, alignment: .top).id(a.id)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .scrollTargetLayout()
        }
        .contentMargins(.horizontal, 24, for: .scrollContent)
        .scrollTargetBehavior(.viewAligned)
        .scrollPosition(id: $page)
    }

    private var others: [Person] { store.people.filter { $0.id != store.you && !$0.name.isEmpty } }

    /// "Eduardo, Ana e Rafa também estão aqui."
    private var alsoHere: String {
        let names = others.map(\.firstName)
        if names.count == 1 { return String(localized: "\(names[0]) também está aqui.") }
        if names.count <= 3 { return String(localized: "\(names.formatted(.list(type: .and))) também estão aqui.") }
        return String(localized: "\(names.prefix(3).joined(separator: ", ")) e mais \(names.count - 3) também estão aqui.")
    }
}

/// An agent of the team, as the invitee meets it: its face, name, role, and what to ask it.
private struct AgentCard: View {
    let agent: Agent

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 14) {
                AgentFace(agent: agent, size: 76)
                    .shadow(color: Theme.agent(agent.color, custom: agent.customColor).opacity(0.3), radius: 11, y: 10)
                VStack(alignment: .leading, spacing: 2) {
                    Text(agent.name).font(.display(26, .black)).foregroundStyle(Theme.text).lineLimit(1).minimumScaleFactor(0.7)
                    if !agent.role.isEmpty {
                        Text(agent.role).font(.system(size: 14, weight: .semibold)).foregroundStyle(tint).lineLimit(2)
                    }
                }
            }
            Text(String(localized: "Peça coisas como").uppercased()).font(.system(size: 12, weight: .bold)).tracking(0.6).foregroundStyle(tint)
                .padding(.top, 18)
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Suggestions.examples(for: agent), id: \.self) { e in
                    Text(e).font(.system(size: 14)).lineSpacing(1).foregroundStyle(Theme.text)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, 14).padding(.vertical, 11)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Theme.raised, in: UnevenRoundedRectangle(topLeadingRadius: 16, bottomLeadingRadius: 4, bottomTrailingRadius: 16, topTrailingRadius: 16, style: .continuous))
                }
            }
            .padding(.top, 10)
        }
        .padding(22)
        .background(Theme.agentSoft(agent.color, custom: agent.customColor), in: RoundedRectangle(cornerRadius: 32, style: .continuous))
        .accessibilityElement(children: .combine)
    }

    private var tint: Color { Theme.agentText(agent.color, custom: agent.customColor) }
}
