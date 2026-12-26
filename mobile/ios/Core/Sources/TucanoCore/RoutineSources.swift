import Foundation
import Observation

/// What a routine can look up by itself (src/shared/types.ts RoutineSources): kinds, never which page or folder.
public struct RoutineSources: Decodable, Equatable, Sendable {
    public let kinds: [String] // in the server's order, with those this app doesn't know
    public let services: [String]? // the names of the services among them, only for whoever already reads those
    public let review: Bool // whoever saved it last can't run it any more: nothing is looked up until it is reviewed and saved

    enum K: String, CodingKey { case kinds, services, review }
    public init(from d: Decoder) throws {
        let c = try d.container(keyedBy: K.self)
        kinds = try c.decode([String].self, forKey: .kinds)
        services = c.maybe(.services)
        review = c.value(.review, false)
    }

    /// The page's words for it (RoutineSources.tsx), and a line under them. `locale`: the language the app is in, for
    /// how a list is written.
    public func said(shared: Bool, locale: Locale = Self.locale) -> Said {
        if review {
            return Said(text: shared
                ? String(localized: "Quem salvou esta rotina por último não pode mais rodá-la. Um administrador precisa revisar e salvar.", bundle: .main)
                : String(localized: "Você não tem mais permissão para chamar este agente aqui, e a rotina não roda sem ela.", bundle: .main))
        }
        if kinds.isEmpty { return Said(text: String(localized: "Ela não tem nenhuma fonte para consultar sozinha.", bundle: .main)) }
        var own: [String] = []
        for kind in kinds where kind != "services" {
            let word = Self.word(kind)
            if !own.contains(word) { own.append(word) }
        }
        // A run reads the team's own sources or one service, never both.
        var either = own.isEmpty ? [] : [own.formatted(.list(type: .and).locale(locale))]
        if kinds.contains("services") { either.append(service(locale)) }
        let list = either.formatted(.list(type: .or).locale(locale))
        return Said(text: String(localized: "Sozinha, ela pode consultar \(list).", bundle: .main), note: String(localized: "Só lê, e o acesso é conferido a cada execução.", bundle: .main))
    }

    public struct Said: Equatable, Sendable {
        public let text: String
        public var note: String?
        /// All of it, for a screen reader.
        public var whole: String { [text, note].compactMap { $0 }.joined(separator: " ") }
    }

    public static var locale: Locale { Locale(identifier: Bundle.main.preferredLocalizations.first ?? "pt-BR") }

    private static func word(_ kind: String) -> String {
        switch kind {
        case "wiki": String(localized: "a wiki", bundle: .main)
        case "documents": String(localized: "documentos", bundle: .main)
        case "skills": String(localized: "skills", bundle: .main)
        case "threads": String(localized: "threads anteriores daqui", bundle: .main)
        default: String(localized: "outra fonte que este app ainda não conhece", bundle: .main)
        }
    }

    private func service(_ locale: Locale) -> String {
        guard let services, !services.isEmpty else { return String(localized: "um serviço conectado", bundle: .main) }
        let names = services.formatted(.list(type: .and).locale(locale))
        return services.count == 1 ? String(localized: "o serviço \(names)", bundle: .main) : String(localized: "um dos serviços \(names)", bundle: .main)
    }
}

@MainActor
public protocol SourcesServer: AnyObject {
    var routines: [Routine] { get }
    func serves(_ need: String...) -> Bool
    @discardableResult
    func request(_ method: String, _ params: [String: JSON]) async throws -> JSON?
}

/// What the routine on screen can look up: read when it opens, and again when the server says that something it depends
/// on changed. Kept only while the screen is open, never on the phone's disk.
@MainActor @Observable
public final class SourcesShelf {
    /// Nil until an answer comes, and while what was read may no longer be this person's to see.
    public private(set) var sources: RoutineSources?
    /// The last read didn't come, or was refused: nothing is known of its sources now.
    public private(set) var failed = false
    private let server: any SourcesServer
    @ObservationIgnored private var last: Routine
    @ObservationIgnored private var reads = Reread()
    @ObservationIgnored private var opening = 0 // the reads from before the last load or sign-out don't count
    @ObservationIgnored private var reading: Task<Void, Never>?

    public init(_ server: any SourcesServer, _ routine: Routine) {
        self.server = server
        last = routine
    }

    /// As the list has it now, or had it last.
    private var routine: Routine {
        last = server.routines.first { $0.id == last.id } ?? last
        return last
    }

    /// The team's, and not one person's own: another one reviews it.
    public var shared: Bool { routine.isTeams }

    /// Read from now on, without waiting for a read from before: it opened, the line came back, or someone tries again.
    /// A read is shared, so a screen that goes away doesn't stop it.
    public func load() async {
        opening += 1
        reads = Reread()
        // No longer in this person's list: they may have lost it while the line was down.
        if !server.routines.contains(where: { $0.id == last.id }) {
            sources = nil
            failed = false
        }
        again()
        await reading?.value
    }

    /// This phone was signed out: nothing read stays, nor comes in with an answer still on its way.
    public func forget() {
        opening += 1
        reads = Reread()
        sources = nil
        failed = false
    }

    /// The server's news. `before`: the conversation it brings, as it was here. Goes before the Store takes it in.
    public func heard(_ e: Event, before: Conversation?) {
        let routine = routine
        switch e {
        case .people, .agentAccess: withdraw()
        // This comes with every message and every read: only a change of who reads it counts.
        case .conversation(let c): if c.id == routine.conversationId, before?.audienceLike(c) != true { withdraw() }
        case .conversationRemoved(let id): if id == routine.conversationId { withdraw() }
        case .routineRemoved(let id): if id == routine.id { withdraw() }
        case .agent(let a): if a.id == routine.agentId { if a.archived || a.deleted { withdraw() } else { again() } }
        case .routine(let r): if r.id == routine.id { again() }
        case .routinesChanged, .connections, .docs, .skillsChanged: again()
        default: break
        }
    }

    /// This person may no longer see it: what was read goes at once, and the server says what is left.
    private func withdraw() {
        sources = nil
        failed = false
        again()
    }

    private func again() {
        guard server.serves("routineSources"), reads.ask() else { return }
        let opening = opening // taken now: the read starts later, and by then this may be over
        reading = Task { await read(opening) }
    }

    private func read(_ mine: Int) async {
        guard mine == opening else { return }
        // A refusal and no answer look the same, as on the page.
        let answer = try? await server.request("routineSources", ["id": .string(last.id)])
        let found = try? answer?.decode(RoutineSources.self)
        guard mine == opening else { return }
        // News came meanwhile: this answer may be from before it.
        if reads.ended().again {
            if reads.ask() { await read(mine) }
            return
        }
        sources = found
        failed = found == nil
    }
}
