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
private func refused(_ e: any Error) -> Bool { (e as? any InviteFailure)?.offline == false }

/// An invite just made or renewed, for the sheet that sends it. Its link lives only there.
public struct MadeInvite: Identifiable, Sendable, CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    public let id = UUID()
    public let link: URL
    public let name: String
    public let email: String
    public let mail: InviteMail?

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

    /// The open invites as last read; nil until they come, or when the server says no.
    public private(set) var list: [OpenInvite]?
    /// The last reading failed.
    public private(set) var lost = false
    /// One is on its way, or made: this desk makes one.
    public private(set) var sending = false
    /// The answer to the last one never came: it may have been made. Nothing goes until the person says they looked (`checked`).
    public private(set) var unsure = false

    /// The invites with something asked, and whether the answer (or the failure) came.
    private var held: [String: Bool] = [:]
    @ObservationIgnored private var reads = Reread()
    @ObservationIgnored private var reading: Task<Void, Never>?
    @ObservationIgnored private let line: any InviteLine
    @ObservationIgnored private let origin: URL

    public init(_ line: any InviteLine, origin: URL) {
        self.line = line
        self.origin = origin
    }

    /// Why this draft can't go: what was picked is gone, or the rights aren't the ones the form opened with.
    public func blocked(_ draft: InviteDraft, opened: InviteRights, now: InviteRights?, here: InviteChoices) -> Block? {
        guard let now, now.role == opened.role, now.issues else { return .rights }
        return draft.asksAccess(opened) && draft.stale(here) ? .choices : nil
    }

    /// The invite, or nil when nothing was sent or no one knows if it was made (`unsure`). Throws the server's no.
    public func make(_ draft: InviteDraft, opened: InviteRights, now: InviteRights?, here: InviteChoices) async throws -> MadeInvite? {
        guard !sending, !unsure, blocked(draft, opened: opened, now: now, here: here) == nil else { return nil }
        sending = true
        do {
            return try made(await line.request("invitePerson", draft.params(opened)), name: draft.name, email: draft.email)
        } catch where refused(error) {
            sending = false
            throw error
        } catch {
            unsure = true
            await read()
            sending = false
            return nil
        }
    }

    /// The person looked at the list, and the invite isn't there.
    public func checked() {
        if !sending && list != nil && !lost { unsure = false }
    }

    /// Something was asked of it, and the list doesn't say yet what became of it.
    public func holds(_ id: String) -> Bool { held[id] != nil }

    /// Another link for it. nil when it is held.
    public func renew(_ i: OpenInvite) async throws -> MadeInvite? {
        guard take(i) else { return nil }
        defer { answered(i) }
        return try made(await line.request("renewInvite", ["id": .string(i.id)]), name: i.name ?? "", email: i.email ?? "")
    }

    public func revoke(_ i: OpenInvite) async throws {
        guard take(i) else { return }
        defer { answered(i) }
        _ = try await line.request("revokeInvite", ["id": .string(i.id)])
    }

    /// The list again, one reading at a time. Ends with one asked after this, even when the screen that asked is gone.
    public func read() async {
        if reads.ask() { reading = Task { await readOnce() } }
        await reading?.value
    }

    private func readOnce() async {
        // Another link gives an invite another id, and taking back the old one does nothing, in silence.
        // So a row waits for a list asked after its answer, or after its failure, which may be only the answer's.
        let done = held.filter(\.value).keys
        do {
            let answer = try await line.request("openInvites", [:])
            list = try (answer ?? .null).decode([OpenInvite].self)
            lost = false
            for id in done { held[id] = nil }
        } catch {
            if refused(error) { list = nil }
            lost = true
        }
        if reads.ended().again, reads.ask() { await readOnce() }
    }

    private func take(_ i: OpenInvite) -> Bool {
        guard held[i.id] == nil else { return false }
        held[i.id] = false
        return true
    }

    private func answered(_ i: OpenInvite) {
        held[i.id] = true
        Task { await read() }
    }

    private func made(_ answer: JSON?, name: String, email: String) throws -> MadeInvite {
        let invite = try (answer ?? .null).decode(NewInvite.self)
        guard let link = inviteLink(origin: origin, code: invite.code) else { throw URLError(.badServerResponse) }
        func trimmed(_ s: String) -> String { s.trimmingCharacters(in: .whitespacesAndNewlines) }
        return MadeInvite(link: link, name: trimmed(name), email: trimmed(email), mail: invite.mail)
    }
}
