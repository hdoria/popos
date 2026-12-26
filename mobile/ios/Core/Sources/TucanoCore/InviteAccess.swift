import Foundation
import Observation

/// What this person may do about invites, as the server last said it, and when it stops counting:
/// with another role, or signed out. Never a guess.
@MainActor @Observable
public final class InviteAccess {
    /// The rights a form opens with, or why there is none to show: nothing to go on, the reading failed, or this person makes no invite.
    public enum Form: Equatable, Sendable { case waiting, lost, refused, open(InviteRights) }

    /// The last reading failed: what was said before stays.
    public private(set) var lost = false

    private var said: InviteRights?
    @ObservationIgnored private var reads = Reread()
    @ObservationIgnored private var reading: Task<Void, Never>?
    /// Goes up when the person signs out: an answer asked before is no one's.
    @ObservationIgnored private var session = 0

    public init() {}

    /// nil until the server says, and while their role is not the one it said.
    public func rights(_ me: Person?) -> InviteRights? {
        guard let said, let me, said.role == me.role else { return nil }
        return said.within(me.limited)
    }

    /// `loaded`: the agents and channels on screen are the server's of now, and not the ones kept from last time.
    public func form(_ me: Person?, loaded: Bool) -> Form {
        if loaded, let rights = rights(me) { return rights.issues ? .open(rights) : .refused }
        return lost ? .lost : .waiting
    }

    /// Asks again, one reading at a time: an answer from before the latest news is not shown.
    /// It goes on when the screen that asked is gone.
    public func read(_ line: any InviteLine) async {
        if reads.ask() { reading = Task { await readOnce(line) } } else { reads.told() }
        await reading?.value
    }

    /// Signed out.
    public func close() {
        session += 1
        said = nil
        lost = false
        reads = Reread()
    }

    private func readOnce(_ line: any InviteLine) async {
        let asked = session
        let answer = try? await line.request("myAccess", [:])?.decode(InviteRights.self)
        guard asked == session else { return }
        let (keep, again) = reads.ended()
        if keep {
            lost = answer == nil
            if let answer { said = answer }
        }
        if again, reads.ask() { await readOnce(line) }
    }
}
