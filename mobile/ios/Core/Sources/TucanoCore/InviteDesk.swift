import Foundation
import Observation

/// Who asks the server (the Store).
@MainActor public protocol InviteLine: AnyObject {
    func request(_ method: String, _ params: [String: JSON]) async throws -> JSON?
}

/// What it throws. `offline`: the answer never came, and the thing may have been done.
public protocol InviteFailure: Error { var offline: Bool { get } }

/// Which refusal it was, when the app does something about it.
public protocol CodedFailure: InviteFailure { var code: String? { get } }

/// The server's no: what was asked wasn't done. Anything else (no answer, or one that can't be read) leaves it in doubt.
func refused(_ e: any Error) -> Bool { (e as? any InviteFailure)?.offline == false }

/// The server's no because the invite isn't open: used, cancelled, or with another link by now.
private func notOpen(_ e: any Error) -> Bool { refused(e) && (e as? any CodedFailure)?.code == "not-found" }

/// An invite just made or renewed, for the sheet that sends it. Its link lives only there.
public struct MadeInvite: Identifiable, Sendable, CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    public let id = UUID() // two may wait to be sent
    let invite: String? // what the list of open invites calls it
    public let link: URL
    public private(set) var name: String
    public private(set) var email: String
    public let mail: InviteMail?
    public private(set) var summary: InviteSummary

    init(invite: String?, link: URL, name: String, email: String, mail: InviteMail?, summary: InviteSummary) {
        self.invite = invite
        self.link = link
        self.name = name
        self.email = email
        self.mail = mail
        self.summary = summary
    }

    /// The same link, saying what the server kept of it. What was chosen for them to see is not in the list.
    func saying(_ i: OpenInvite) -> MadeInvite {
        var m = self
        m.name = (i.name ?? "").trimmed
        m.email = i.email ?? email
        m.summary = InviteSummary(role: i.role, about: i.summary.about, sees: summary.sees, teams: i.teams)
        return m
    }

    // The code is in the link: never in a log.
    public var description: String { "MadeInvite" }
    public var debugDescription: String { description }
    public var customMirror: Mirror { Mirror(self, children: ["mail": mail as Any]) }
}

/// Making, renewing and taking back invites, and the list of the ones open: what goes to the server,
/// and when. The screens draw what it says.
@MainActor @Observable
public final class InviteDesk {
    public enum Block: Sendable { case choices, rights }
    /// How taking an invite back ended. `gone`: it was no longer open (used, cancelled, or with another link by now), and
    /// nothing was cancelled. `closed`: no longer open either, and it may have been this person who did it: they had asked
    /// before, and the answer never came.
    public enum Revoked: Sendable { case done, gone, closed }
    /// What the sheet of a new invite shows: the form, the link made, or why there is neither. `waiting`: what the person
    /// may do is being asked again. `taken`: they may no longer make that invite, and the server took it back.
    public enum Face: Sendable { case form, waiting, taken, link(MadeInvite) }

    /// The open invites as last read; nil until they come, or when the server says no.
    public private(set) var list: [OpenInvite]?
    /// The last reading failed.
    public var lost: Bool { failure != nil }
    /// The invites whose link is still to be sent, the oldest first: the screen shows one at a time, and `sent` brings the next.
    public private(set) var ready: [MadeInvite] = []
    /// One is on its way, or made: this desk makes one.
    public private(set) var sending = false
    /// The answer to the last one never came: it may have been made. Nothing goes until the person says they looked (`checked`).
    public private(set) var unsure = false

    /// The invites with something asked, and whether the answer (or the failure) came.
    private var held: [String: Bool] = [:]
    /// The invites this person cancelled here, and whether the server said so.
    @ObservationIgnored private var cancelled: [String: Bool] = [:]
    /// What the person may do, as the screen last told. nil before it tells; `.some(nil)` while no one knows.
    private var rights: InviteRights??
    /// A link went with the right to make it.
    private var taken = false
    /// What the last reading failed with.
    private var failure: (any Error)?
    /// Goes up when the person signs out: an answer asked before is no one's.
    @ObservationIgnored private var session = 0
    @ObservationIgnored private var reads = Reread()
    @ObservationIgnored private var reading: Task<Void, Never>?
    @ObservationIgnored private let line: any InviteLine
    @ObservationIgnored private let origin: URL

    public init(_ line: any InviteLine, origin: URL) {
        self.line = line
        self.origin = origin
    }

    /// The link to show now: none while no one knows what the person may do.
    public var link: MadeInvite? {
        if case .some(.none) = rights { return nil }
        return ready.first
    }

    /// What the sheet of the links shows now, given the one on it. nil closes it, and the next waits until it is gone.
    public func sheet(showing shown: MadeInvite?) -> MadeInvite? {
        shown == nil || shown?.id == link?.id ? link : nil
    }

    public var face: Face {
        if taken { return .taken }
        if ready.isEmpty { return .form }
        return link.map(Face.link) ?? .waiting
    }

    /// What the person may do now. A link they could no longer make goes, and doesn't come back with the right.
    public func follow(_ now: InviteRights?) {
        rights = .some(now)
        let kept = ready.filter { keeps($0.summary) }
        guard kept.count < ready.count else { return }
        ready = kept
        taken = true
    }

    private func keeps(_ s: InviteSummary) -> Bool {
        guard case .some(.some(let rights)) = rights else { return true }
        return rights.keeps(s)
    }

    /// Why this draft can't go: what was picked is gone, or the rights aren't the ones the form opened with.
    public func blocked(_ draft: InviteDraft, opened: InviteRights, now: InviteRights?, here: InviteChoices) -> Block? {
        guard let now, now.role == opened.role, now.issues else { return .rights }
        return draft.asksAccess(opened) && draft.stale(here) ? .choices : nil
    }

    /// The invite, now in `ready`, or nil when nothing was sent or no one knows if it was made (`unsure`). Throws the server's no.
    public func make(_ draft: InviteDraft, opened: InviteRights, now: InviteRights?, here: InviteChoices) async throws -> MadeInvite? {
        guard !sending, !unsure, blocked(draft, opened: opened, now: now, here: here) == nil else { return nil }
        let asked = session
        sending = true
        do {
            let answer = try await line.request("invitePerson", draft.params(opened))
            let invite = try made(asked, answer, name: draft.name.asServerKeeps, email: draft.email, draft.summary(opened, teams: here.teams))
            if invite != nil { Task { await read() } } // it says what the server kept
            return invite
        } catch {
            guard asked == session else { return nil }
            if refused(error) {
                sending = false
                throw error
            }
            unsure = true
            await read()
            if asked == session { sending = false }
            return nil
        }
    }

    /// This one was sent, or closed: a second tap takes no other.
    public func sent(_ id: UUID) { ready.removeAll { $0.id == id } }

    /// Signed out: nothing of the invites stays, and what is on its way comes to nothing.
    public func close() {
        session += 1
        list = nil
        ready = []
        failure = nil
        sending = false
        unsure = false
        taken = false
        held = [:]
        cancelled = [:]
        reads = Reread()
    }

    /// The person looked at the list, and the invite isn't there.
    public func checked() {
        if !sending && list != nil && !lost { unsure = false }
    }

    /// Something was asked of it, and the list doesn't say yet what became of it.
    public func holds(_ id: String) -> Bool { held[id] != nil }

    /// Another link for it, now in `ready`. nil when it is held.
    public func renew(_ i: OpenInvite) async throws -> MadeInvite? {
        guard take(i) else { return nil }
        let asked = session
        defer { answered(i, asked) }
        do {
            let answer = try await line.request("renewInvite", ["id": .string(i.id)])
            return try made(asked, answer, name: i.name ?? "", email: i.email ?? "", i.summary)
        } catch {
            if asked == session { throw error }
            return nil
        }
    }

    /// Takes it back, and the list is read again. It looks at the list first: an older server takes an id that
    /// isn't open in silence. nil when it is held. Throws when it can't look, or the server says another no.
    @discardableResult
    public func revoke(_ i: OpenInvite) async throws -> Revoked? {
        if cancelled[i.id] == true { return .done }
        guard take(i) else { return nil }
        let asked = session
        await read()
        guard asked == session else { return nil }
        if let failure {
            held[i.id] = nil
            throw failure
        }
        guard list?.contains(where: { $0.id == i.id }) == true else {
            held[i.id] = nil
            return closed(i)
        }
        do {
            _ = try await line.request("revokeInvite", ["id": .string(i.id)])
        } catch {
            guard asked == session else { return nil }
            if notOpen(error) {
                held[i.id] = true
                await read()
                return asked == session ? closed(i) : nil
            }
            if !refused(error) { cancelled[i.id] = false }
            answered(i, asked)
            throw error
        }
        guard asked == session else { return nil }
        cancelled[i.id] = true
        answered(i, asked)
        return .done
    }

    /// It isn't open, and not by this asking.
    private func closed(_ i: OpenInvite) -> Revoked { cancelled[i.id] == nil ? .gone : .closed }

    /// The list again, one reading at a time. Ends with one asked after this, even when the screen that asked is gone.
    public func read() async {
        if reads.ask() { reading = Task { await readOnce() } }
        await reading?.value
    }

    private func readOnce() async {
        // Another link gives an invite another id, and taking back the old one does nothing.
        // So a row waits for a list asked after its answer, or after its failure, which may be only the answer's.
        let done = held.filter(\.value).keys
        let asked = session
        do {
            let answer = try await line.request("openInvites", [:])
            guard asked == session else { return }
            list = try (answer ?? .null).decode([OpenInvite].self)
            failure = nil
            for id in done { held[id] = nil }
            let open = list ?? []
            ready = ready.map { made in open.first { $0.id == made.invite }.map(made.saying) ?? made }
        } catch {
            guard asked == session else { return }
            if refused(error) { list = nil }
            failure = error
        }
        if reads.ended().again, reads.ask() { await readOnce() }
    }

    private func take(_ i: OpenInvite) -> Bool {
        guard held[i.id] == nil else { return false }
        held[i.id] = false
        return true
    }

    private func answered(_ i: OpenInvite, _ asked: Int) {
        guard asked == session else { return }
        held[i.id] = true
        Task { await read() }
    }

    private func made(_ asked: Int, _ answer: JSON?, name: String, email: String, _ summary: InviteSummary) throws -> MadeInvite? {
        guard asked == session else { return nil }
        let invite = try (answer ?? .null).decode(NewInvite.self)
        guard let link = inviteLink(origin: origin, code: invite.code) else { throw URLError(.badServerResponse) }
        let made = MadeInvite(invite: invite.id, link: link, name: name.trimmed, email: email.trimmed, mail: invite.mail, summary: summary)
        guard keeps(summary) else {
            taken = true
            return nil
        }
        ready.append(made)
        return made
    }
}
