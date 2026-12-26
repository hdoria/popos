import Foundation

/// The photos and files of a draft or of a message on its way, as this device keeps them.
public struct LocalMedia: Codable, Sendable {
    struct Part: Codable, Sendable {
        let name: String
        let mime: String?
        let data: Data
    }
    let images: [Part]
    let docs: [Part]

    @MainActor public init(_ draft: ChatDraft) {
        images = draft.images.map { Part(name: $0.name, mime: $0.mime, data: $0.data) }
        docs = draft.docs.map { Part(name: $0.name, mime: nil, data: $0.data) }
    }

    @MainActor public func restore(_ draft: ChatDraft) {
        draft.images = images.map { ($0.name, $0.mime ?? "image/jpeg", $0.data) }
        draft.docs = docs.map { ($0.name, $0.data) }
    }

    /// What its row says of one without words.
    public var name: String? { docs.first?.name ?? images.first?.name }
}

/// A message waiting for the line, or that didn't go.
public struct PendingSend: Identifiable, Codable, Sendable {
    public enum State: String, Codable, Sendable { case queued, sending, failed }
    public var state = State.queued
    public var id = UUID()
    public var created = Date()
    public let conversation: String
    public let thread: String?
    public let text: String
    public let media: LocalMedia
    public let leave: FileLeave? // for the agents it calls to have the files

    /// What the person sends, with the leave they gave.
    @MainActor public init(_ draft: ChatDraft, to conversation: String, thread: String?) {
        self.conversation = conversation
        self.thread = thread
        text = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
        media = LocalMedia(draft)
        leave = draft.leave
    }

    /// Back to the field, to change it. It is another message then: the leave is asked again.
    @MainActor public func edit(_ draft: ChatDraft) {
        draft.text = text
        media.restore(draft)
    }

    /// Whether the agents it calls now are the ones the person let have its files.
    public func reaches(_ called: [Agent]) -> Bool { leave.map { $0.to.sorted() == called.map(\.id).sorted() } ?? true }

    /// What becomes of it once it was sent.
    public enum After: Sendable { case over, again, failed }

    /// `sent`: nil when its line went before it did. `lost`: the person lost the conversation meanwhile, and nothing for it
    /// stays here. `checked`: it was already checked again.
    public static func after(_ sent: Bool?, lost: Bool, checked: Bool) -> After {
        if sent == true || lost { return .over }
        return sent == nil && !checked ? .again : .failed
    }

    /// What sendMessage takes. Its id goes along: asked again, the server writes the message once.
    public var params: [String: JSON] {
        var p: [String: JSON] = ["conversationId": .string(conversation), "text": .string(text), "clientId": .string(id.uuidString)]
        if let thread { p["threadId"] = .string(thread) }
        if !media.images.isEmpty {
            p["images"] = .array(media.images.map { .object(["name": .string($0.name), "mime": .string($0.mime ?? "image/jpeg"), "data": .string($0.data.base64EncodedString())]) })
        }
        // Files that aren't photos go with the message: the server keeps them with it and reads them for the agents.
        if !media.docs.isEmpty { p["files"] = .array(media.docs.map { .object(["name": .string($0.name), "data": .string($0.data.base64EncodedString())]) }) }
        if let leave {
            p["shareFiles"] = .bool(true)
            if leave.any { p["shareAnyFile"] = .bool(true) }
        }
        return p
    }
}
