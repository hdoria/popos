import Foundation
import Observation

// Where agents run code (docs/agent-computers.md), as the web page shows it (AgentComputers.tsx): the
// computers connected to this server and the agents that may use one. The server decides again on every call.

/// A computer connected to this server, with its isolated environments by how the last check went.
public struct Runner: Decodable, Identifiable, Hashable, Sendable {
    public enum Standing: Sendable { case on, off, refused }

    public let id: String
    public let name: String
    public let connected: Bool
    public let ready: Int // isolated: the only ones used
    public let refused: Int // reaching something they shouldn't
    public let silent: Int

    public var standing: Standing {
        if !connected { return .off }
        return ready > 0 || refused == 0 ? .on : .refused
    }

    /// An agent could use it now.
    public var well: Bool { connected && ready > 0 }
}

/// What the owner and administrators see. An answer without one of its lists can't be read: it isn't an empty one.
public struct ComputersView: Decodable, Hashable, Sendable {
    public let runners: [Runner]
    public fileprivate(set) var agents: [String]

    /// The agents a switch is shown for. Not the Store's `team`: the page leaves out only the archived ones.
    public static func mayBeGiven(_ agents: [Agent]) -> [Agent] { agents.filter { !$0.archived } }
}

/// The computer of an agent that was given one: ready, or why it isn't (none connected, none isolated, none that answers).
public enum ComputerStanding: Sendable { case ready, off, refused, empty }

/// What came of a change. Busy: it wasn't sent. Stale: the person signed out meanwhile, and there is no one to tell.
public enum ComputerChange: Sendable { case done, busy, stale, failed(any Error) }

/// Who asks the server, and for whom (the Store).
@MainActor public protocol ComputerLine: InviteLine {
    var isAdmin: Bool { get }
    func serves(_ need: String...) -> Bool
}

/// The agents' computers as the server last said them, and the changes to who may use one.
@MainActor @Observable
public final class ComputerBook {
    /// Everything, for an administrator. For anyone else, the ids of the agents they could have use one now.
    private enum Said { case all(ComputersView), ready([String]) }

    /// The last reading failed: what was said before stays, unless the server refused it.
    public private(set) var lost = false
    private var said: Said?
    /// The changes on their way, by agent: what each asks for.
    private var changing: [String: Bool] = [:]
    /// A screen asked: from then on the news brings it again.
    @ObservationIgnored private var wanted = false
    @ObservationIgnored private var reads = Reread()
    @ObservationIgnored private var reading: Task<Void, Never>?
    /// Goes up when the person signs out: an answer asked before is no one's.
    @ObservationIgnored private var session = 0
    @ObservationIgnored private weak var line: (any ComputerLine)?

    public init(_ line: any ComputerLine) { self.line = line }

    /// nil until the server says, and for whoever isn't an administrator now.
    public var view: ComputersView? {
        guard line?.isAdmin == true, case .all(let view)? = said else { return nil }
        return view
    }

    public func allows(_ agentId: String) -> Bool { changing[agentId] ?? view?.agents.contains(agentId) ?? false }

    /// A change to this agent is on its way.
    public func holds(_ agentId: String) -> Bool { changing[agentId] != nil }

    /// nil: this agent has none, or nobody said.
    public func standing(_ a: Agent) -> ComputerStanding? {
        if a.archived { return nil }
        if case .ready(let ids)? = said { return line?.isAdmin == false && ids.contains(a.id) ? .ready : nil }
        guard let view, view.agents.contains(a.id) else { return nil }
        let here = view.runners.filter(\.connected)
        if here.isEmpty { return .off }
        if here.contains(where: \.well) { return .ready }
        return here.contains { $0.standing == .refused } ? .refused : .empty
    }

    /// A screen shows them. It ends when what is here is from after it was asked for.
    public func read() async {
        wanted = true
        ask()
        await reading?.value
    }

    /// The server says that something changed, and no more than that.
    public func news() { if wanted { ask() } }

    /// What this person may see may have changed (a snapshot came, the people or a pause did): an answer from before doesn't count.
    public func doubt() {
        reads.told()
        // An administrator's stays while they are one (`view`). The rest hangs on a permission nobody says here.
        if view == nil { said = nil }
        news()
    }

    /// Signed out: nothing stays, nor what is still on its way.
    public func left() {
        session += 1
        said = nil
        lost = false
        wanted = false
        reads = Reread()
        reading = nil
        changing = [:]
    }

    /// One at a time for each agent.
    public func allow(_ agentId: String, _ allowed: Bool) async -> ComputerChange {
        guard let line, view != nil, changing[agentId] == nil else { return .busy }
        let asked = session
        changing[agentId] = allowed
        var end = ComputerChange.done
        do { _ = try await line.request("setComputerAccess", ["agentId": .string(agentId), "allowed": .bool(allowed)]) } catch { end = .failed(error) }
        guard asked == session else { return .stale }
        changing[agentId] = nil
        if case .failed = end { ask() } else { keep(agentId, allowed) } // without an answer, it may have been done
        return end
    }

    /// Done, whatever a reading asked before it says.
    private func keep(_ agentId: String, _ allowed: Bool) {
        reads.told()
        guard case .all(var view)? = said else { return }
        view.agents.removeAll { $0 == agentId }
        if allowed { view.agents.append(agentId) }
        said = .all(view)
    }

    private func ask() {
        guard reads.ask() else { return }
        let asked = session
        reading = Task { await take(asked) }
    }

    private func take(_ asked: Int) async {
        while asked == session {
            let answer: Result<Said?, any Error>
            do { answer = .success(try await fetch()) } catch { answer = .failure(error) }
            guard asked == session else { return }
            let (keep, again) = reads.ended()
            if keep {
                switch answer {
                case .success(let found): (said, lost) = (found, false)
                case .failure(let error):
                    if refused(error) { said = nil }
                    lost = true
                }
            }
            guard again, reads.ask() else { return }
        }
    }

    /// nil: this server has no computers for agents.
    private func fetch() async throws -> Said? {
        guard let line else { return nil }
        if line.isAdmin {
            guard line.serves("agentComputers") else { return nil }
            return .all(try (try await line.request("agentComputers", [:]) ?? .null).decode(ComputersView.self))
        }
        guard line.serves("agentsWithComputer") else { return nil }
        return .ready(try (try await line.request("agentsWithComputer", [:]) ?? .null).decode([String].self))
    }
}
