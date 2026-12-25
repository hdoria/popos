import SwiftUI
import TucanoCore
import UIKit
import CoreImage.CIFilterBuiltins

// Inviting someone, and the invites no one used yet, as the page does it
// (src/renderer/src/components/PeopleRoles.tsx). The rules are in TucanoCore's Invites.swift.

/// An invite just made, for the sheet that shows it. Its link lives only there.
struct ReadyInvite: Identifiable {
    let id = UUID()
    let link: URL
    let name: String
    let email: String
    let mail: InviteMail?
}

extension Store {
    /// A new invite's code as a link, or the server's no (Refusal).
    fileprivate func readyInvite(_ method: String, _ params: [String: JSON], name: String, email: String) async throws -> ReadyInvite {
        let answer = try await request(method, params)
        guard let made = try? answer?.decode(NewInvite.self), let link = inviteLink(origin: server.origin, code: made.code) else { throw Refusal(String(localized: "O servidor não devolveu o convite.")) }
        return ReadyInvite(link: link, name: name, email: email, mail: made.mail)
    }
}

extension View {
    /// What this person may do about invites, as the server last said it; nil until it comes, or while their role changes.
    func inviteRights(_ rights: Binding<InviteRights?>) -> some View { modifier(InviteRightsReader(rights: rights)) }
}

private struct InviteRightsReader: ViewModifier {
    @Binding var rights: InviteRights?
    @Environment(Store.self) private var store
    @State private var said: InviteRights?

    private struct Moment: Equatable { let people: [Person]; let invites: Int }

    func body(content: Content) -> some View {
        content
            .task(id: Moment(people: store.people, invites: store.invitesRevision)) {
                show()
                // Without an answer, what it said last.
                guard let r = try? await store.request("myAccess", as: InviteRights.self), !Task.isCancelled else { return }
                said = r
                show()
            }
    }

    private func show() {
        guard let said, let me = store.me, said.role == me.role else { rights = nil; return }
        rights = said.within(me.limited)
    }
}

private func roleName(_ r: InviteRole) -> String { r == .admin ? String(localized: "Admin") : String(localized: "Membro") }

/// Whom an invite is for, what they do and see; made, its link to send.
struct InviteMaker: View {
    @Environment(Store.self) private var store
    // As it opened: a change of role meanwhile never turns a limited draft into an open invite, the server refuses it.
    @State private var rights: InviteRights?
    @State private var draft = InviteDraft()
    @State private var emails = false
    @State private var teams: [InviteTeam] = []
    @State private var teamsLost = false
    @State private var tries = 0
    @State private var busy = false
    @State private var ready: ReadyInvite?

    var body: some View {
        Group {
            if let ready { InviteReady(ready: ready) } else { form(rights ?? InviteRights(role: "member")) }
        }
        .tint(Theme.accent)
        .presentationDetents([.large])
        .onAppear { if rights == nil { rights = InviteRights(role: store.me?.role ?? "member") } }
        // Only a server that sends email answers this: without it the address would go nowhere.
        .task { emails = (try? await store.request("myEmail")) != nil }
        .task(id: tries) {
            teamsLost = false
            do {
                teams = try await store.request("teams", as: [InviteTeam].self).filter(\.offered)
            } catch {
                if !Task.isCancelled { teamsLost = (error as? Refusal)?.offline == true }
            }
        }
    }

    private func form(_ rights: InviteRights) -> some View {
        let member = draft.role == .member
        let scoped = member && rights.scopes
        let here = InviteChoices(agents: store.agents, conversations: store.conversations)
        let stale = scoped && draft.stale(here)
        return NavigationStack {
            Form {
                Section {
                    ForEach(rights.roles, id: \.self) { r in
                        roleCard(r, detail: r == .admin ? String(localized: "Gerencia membros e papéis. Só o dono pode convidar administradores.") : String(localized: "Conversa e pede"))
                    }
                    .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                } header: { Text("Entra como") }
                Section {
                    field("Nome", \.name, limit: InviteLimits.name).textInputAutocapitalization(.words)
                    field("O que a pessoa faz", \.about, limit: InviteLimits.about)
                } footer: { Text("A pessoa confirma o nome ao entrar.") }
                if emails {
                    Section {
                        field("E-mail (opcional)", \.email, limit: InviteLimits.email)
                            .keyboardType(.emailAddress).textInputAutocapitalization(.never).autocorrectionDisabled()
                    } footer: { Text("Com ele, a pessoa também pode entrar com um código enviado a esse e-mail.") }
                }
                if scoped { access(here, stale: stale) }
                if member && !teams.isEmpty {
                    Section {
                        ForEach(teams) { t in Toggle(isOn: picked(\.teams, t.id)) { Text(verbatim: t.name) } }
                    } header: { Text("Equipes") } footer: {
                        if !scoped || draft.seesAll {
                            Text("A pessoa já entra nessas equipes. Como vai ver tudo, elas não mudam o que ela vê.")
                        } else {
                            Text("A pessoa já entra nessas equipes e vê também o que elas dão.")
                        }
                    }
                }
                if member && teamsLost { Section { LoadFailed { tries += 1 } } }
            }
            .disabled(busy)
            .scrollContentBackground(.hidden).background(Theme.bg)
            .navigationTitle("Convidar alguém").navigationBarTitleDisplayMode(.inline)
            .discardGuard(dirty: draft.dirty, busy: busy)
            .toolbar { ToolbarItem(placement: .confirmationAction) { SavingButton("Criar", busy: busy, disabled: stale) { make(rights) } } }
        }
    }

    @ViewBuilder private func access(_ here: InviteChoices, stale: Bool) -> some View {
        let teamGives = teams.contains { $0.gives && draft.teams.contains($0.id) }
        let nothing = !draft.seesAll && (draft.agents + draft.channels).isEmpty && !teamGives
        Section {
            Toggle("Todos os agentes e canais abertos", isOn: $draft.seesAll)
        } header: { Text("O que a pessoa vê") } footer: {
            VStack(alignment: .leading, spacing: 4) {
                Text("Os canais fechados continuam restritos aos participantes.")
                if nothing { Text("Sem seleção, o membro fica sem acesso a agentes e canais abertos.") }
            }
        }
        if stale {
            Section { Text("A lista de agentes ou canais mudou. Abra o formulário de novo para revisar o acesso.").font(.footnote).foregroundStyle(Theme.danger) }
        }
        if !draft.seesAll {
            if !here.channels.isEmpty {
                Section("Canais") { ForEach(here.channels) { c in Toggle(isOn: picked(\.channels, c.id)) { Text(verbatim: "#\(c.name)") } } }
            }
            if !here.agents.isEmpty {
                Section("Agentes") { ForEach(here.agents) { a in Toggle(isOn: picked(\.agents, a.id)) { Text(verbatim: a.name) } } }
            }
        }
    }

    private func field(_ title: LocalizedStringKey, _ key: WritableKeyPath<InviteDraft, String>, limit: Int) -> some View {
        TextField(title, text: Binding(get: { draft[keyPath: key] }, set: { draft[keyPath: key] = String($0.prefix(limit)) }))
    }

    private func picked(_ kind: WritableKeyPath<InviteDraft, [String]>, _ id: String) -> Binding<Bool> {
        Binding(get: { draft[keyPath: kind].contains(id) }, set: { if $0 != draft[keyPath: kind].contains(id) { draft.flip(kind, id) } })
    }

    private func roleCard(_ r: InviteRole, detail: String) -> some View {
        let on = draft.role == r
        return Button {
            guard !on else { return }
            UISelectionFeedbackGenerator().selectionChanged()
            draft.role = r
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                Text(roleName(r)).font(.system(size: 15, weight: .bold)).foregroundStyle(on ? Theme.onInk : Theme.text)
                Text(detail).font(.system(size: 12)).foregroundStyle(on ? Theme.onInk.opacity(0.75) : Theme.text2).fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 14).padding(.vertical, 12)
            .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
            .background(on ? Theme.ink : Theme.sunk, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
    }

    private func make(_ rights: InviteRights) {
        guard !busy else { return }
        busy = true
        Task {
            do {
                ready = try await store.readyInvite("invitePerson", draft.params(scopes: rights.scopes), name: draft.name.trimmed, email: draft.email.trimmed)
                UINotificationFeedbackGenerator().notificationOccurred(.success)
            } catch { store.problem = error.localizedDescription }
            busy = false
        }
    }
}

private extension String {
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
}

private struct LoadFailed: View {
    let retry: () -> Void
    var body: some View {
        VStack(spacing: 2) {
            Text("Não deu pra carregar agora.").font(.system(size: 13)).foregroundStyle(Theme.danger)
            Button("Tentar de novo", action: retry).buttonStyle(QuietButtonStyle(color: Theme.actionText))
        }
        .frame(maxWidth: .infinity)
    }
}

/// An invite ready to send: its link, good once, for a week, or a QR code for someone right there.
private struct InviteReady: View {
    let ready: ReadyInvite
    @Environment(\.dismiss) private var dismiss
    @State private var copied = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                HStack {
                    Spacer()
                    Button("Fechar") { dismiss() }
                        .font(.system(size: 16, weight: .semibold)).foregroundStyle(Theme.text2)
                        .frame(minWidth: 44, minHeight: 44)
                }
                Text(ready.name.isEmpty ? String(localized: "Convite pronto") : String(localized: "Convite pra \(ready.name) pronto"))
                    .font(.display(30, .black)).foregroundStyle(Theme.text).padding(.top, 4)
                if let mail = ready.mail {
                    Text(mail == .failed
                        ? String(localized: "Foram muitos convites por e-mail em pouco tempo, e este não foi enviado para \(ready.email). Mande você o link.")
                        : String(localized: "O convite também vai por e-mail para \(ready.email). Se não puder ser enviado, a lista de convites avisa."))
                        .font(.system(size: 15)).foregroundStyle(mail == .failed ? Theme.danger : Theme.text2).lineSpacing(2).fixedSize(horizontal: false, vertical: true)
                        .padding(.top, 8)
                }
                HStack(spacing: 16) {
                    if let qr = QRCode.image(for: ready.link.absoluteString) {
                        Image(uiImage: qr).interpolation(.none).resizable().scaledToFit()
                            .padding(6)
                            .background(Color(hex: 0xFFFDF9), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .accessibilityLabel("QR code do convite")
                            .frame(width: 112, height: 112)
                    }
                    Text("Do lado? Peça pra pessoa apontar a câmera do iPhone aqui.")
                        .font(.system(size: 14)).foregroundStyle(Theme.text2).lineSpacing(2).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                }
                .card()
                .padding(.top, 18)
                Text("O link só aparece agora. Se perder, gere outro em Pessoas.")
                    .font(.system(size: 13)).foregroundStyle(Theme.text3).padding(.top, 12)
            }
            .padding(.horizontal, 22).padding(.top, 6).padding(.bottom, 16)
        }
        .safeAreaInset(edge: .bottom) {
            VStack(spacing: 4) {
                ShareLink(item: ready.link, message: Text("Entre no nosso Tucano por este link (vale uma vez, por 7 dias)")) {
                    Label("Mandar o convite", systemImage: "square.and.arrow.up")
                }
                .buttonStyle(.big)
                Button(copied ? String(localized: "Link copiado") : String(localized: "Copiar o link")) {
                    UIPasteboard.general.url = ready.link
                    UINotificationFeedbackGenerator().notificationOccurred(.success)
                    withAnimation { copied = true }
                    Task { try? await Task.sleep(nanoseconds: 2_000_000_000); withAnimation { copied = false } }
                }
                .buttonStyle(QuietButtonStyle(color: Theme.text))
                Text("Vale por 7 dias, pra uma pessoa.").font(.system(size: 13)).foregroundStyle(Theme.text3)
            }
            .padding(.horizontal, 22).padding(.top, 8).padding(.bottom, 6)
            .background(Theme.bg)
        }
        .background(Theme.bg.ignoresSafeArea())
        .tint(Theme.accent)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
    }
}

/// The invites no one used yet: another link for one, or taking it back. Never their codes.
struct InvitesCard: View {
    let rights: InviteRights
    @Environment(Store.self) private var store
    @State private var list: [OpenInvite]?
    @State private var lost = false
    @State private var tries = 0
    // Held until the list catches up: another link gives the invite another id, and the old one would cancel nothing.
    @State private var held = InviteHolds()
    @State private var canceling: OpenInvite?
    @State private var ready: ReadyInvite?

    private struct Moment: Equatable { let invites: Int; let tries: Int }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            GroupLabel(text: String(localized: "Convites")).padding(.top, 14)
            VStack(alignment: .leading, spacing: 14) {
                if let list {
                    if list.isEmpty { Text("Nenhum convite pendente.").font(.system(size: 15)).foregroundStyle(Theme.text3) }
                    ForEach(list) { row($0) }
                } else if !lost {
                    Text("Carregando…").font(.system(size: 15)).foregroundStyle(Theme.text3)
                }
                if lost { LoadFailed { tries += 1 } }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .card()
        }
        .task(id: Moment(invites: store.invitesRevision, tries: tries)) { await read() }
        .confirmationDialog(canceling.flatMap(named).map { String(localized: "Cancelar o convite pra \($0)?") } ?? String(localized: "Cancelar este convite?"),
                            isPresented: Binding(get: { canceling != nil }, set: { if !$0 { canceling = nil } }), titleVisibility: .visible, presenting: canceling) { i in
            Button("Cancelar convite", role: .destructive) { change(i) { try await store.request("revokeInvite", ["id": .string(i.id)]) } }
            Button("Voltar", role: .cancel) {}
        } message: { _ in
            Text("O link para de funcionar. Dá pra convidar de novo quando quiser.")
        }
        .sheet(item: $ready) { InviteReady(ready: $0) }
    }

    private func row(_ i: OpenInvite) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text([title(i), i.about.trimmed].filter { !$0.isEmpty }.joined(separator: " · ")).font(.system(size: 15, weight: .semibold)).foregroundStyle(Theme.text)
                Spacer(minLength: 4)
                if i.expired {
                    Pill(text: String(localized: "Vencido"), color: Theme.warn)
                } else if i.mail == .failed {
                    Pill(text: String(localized: "O e-mail não foi enviado"), color: Theme.warn)
                }
            }
            Text(line(i)).font(.system(size: 13)).foregroundStyle(Theme.text3)
            if rights.handles(i) {
                Group {
                    if rights.renews(i) {
                        Button("Gerar outro link") {
                            change(i) { ready = try await store.readyInvite("renewInvite", ["id": .string(i.id)], name: (i.name ?? "").trimmed, email: i.email ?? "") }
                        }
                        .buttonStyle(SoftButtonStyle())
                    }
                    Button("Cancelar convite") { canceling = i }.buttonStyle(SoftButtonStyle(text: Theme.danger))
                }
                .disabled(held.has(i.id)).opacity(held.has(i.id) ? 0.5 : 1)
            }
        }
    }

    private func title(_ i: OpenInvite) -> String {
        (i.name ?? "").trimmed.ifEmpty(i.role == .admin ? String(localized: "Convite de admin") : String(localized: "Convite de membro"))
    }

    private func named(_ i: OpenInvite) -> String? {
        let n = (i.name ?? "").trimmed.ifEmpty(i.about.trimmed)
        return n.isEmpty ? nil : n
    }

    private func line(_ i: OpenInvite) -> String {
        var parts = [roleName(i.role)]
        if let email = i.email { parts.append(email) }
        parts.append(String(localized: "criado em \(day(i.createdAt))"))
        if !i.expired { parts.append(String(localized: "vale até \(day(i.expiresAt))")) }
        if let by = store.person(i.createdBy)?.name { parts.append(String(localized: "por \(by)")) }
        if !i.teams.isEmpty { parts.append(String(localized: "Equipes: \(i.teams.joined(separator: ", "))")) }
        if !i.expired {
            switch i.mail {
            case .sent: parts.append(String(localized: "E-mail enviado"))
            case .waiting: parts.append(String(localized: "Enviando o e-mail"))
            case .failed, nil: break
            }
        }
        return parts.joined(separator: " · ")
    }

    private func day(_ ms: Double) -> String { Date(timeIntervalSince1970: ms / 1000).formatted(.dateTime.day().month(.abbreviated)) }

    private func read() async {
        do {
            let l = try await store.request("openInvites", as: [OpenInvite].self)
            guard !Task.isCancelled else { return }
            list = l
            lost = false
            held.settle(l)
        } catch {
            guard !Task.isCancelled else { return }
            if (error as? Refusal)?.offline != true { list = nil }
            lost = true
        }
    }

    private func change(_ i: OpenInvite, _ work: @escaping () async throws -> Void) {
        guard held.take(i.id) else { return }
        Task {
            do {
                try await work()
                tries += 1
            } catch {
                store.problem = error.localizedDescription
                held.release(i.id)
            }
        }
    }
}

/// A QR code, drawn sharp: ink modules on the paper, so a camera reads it in dark mode too.
private enum QRCode {
    static func image(for text: String) -> UIImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        filter.correctionLevel = "M"
        let color = CIFilter.falseColor()
        color.inputImage = filter.outputImage
        color.color0 = CIColor(red: 0x1D / 255, green: 0x1A / 255, blue: 0x16 / 255)
        color.color1 = CIColor(red: 1, green: 0xFD / 255, blue: 0xF9 / 255)
        guard let out = color.outputImage?.transformed(by: CGAffineTransform(scaleX: 10, y: 10)),
              let cg = CIContext().createCGImage(out, from: out.extent) else { return nil }
        return UIImage(cgImage: cg)
    }
}
