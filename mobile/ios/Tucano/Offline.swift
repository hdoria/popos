import SwiftUI
import CryptoKit
import TucanoCore

/// Files are scoped to a paired device, excluded from backup and protected while locked.
/// A send interrupted after dispatch must never be replayed automatically.
@MainActor @Observable
final class Offline {
    private let folder: URL
    private(set) var pending: [PendingSend] = []
    private static func path(_ id: UUID) -> URL {
        URL.applicationSupportDirectory.appending(path: "TucanoOffline").appending(path: id.uuidString)
    }
    static func erase(_ id: UUID) {
        try? FileManager.default.removeItem(at: path(id))
        ExportFile.erase()
        UserDefaults.standard.removeObject(forKey: "backup-" + id.uuidString)
        UserDefaults.standard.removeObject(forKey: "drafts-" + id.uuidString)
    }
    init(_ id: UUID) {
        folder = Self.path(id)
        let files = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? []
        for file in files where file.lastPathComponent.hasPrefix("send-") {
            guard var item = try? JSONDecoder().decode(PendingSend.self, from: Data(contentsOf: file)) else { continue }
            if item.state == .sending { item.state = .failed }
            pending.append(item)
        }
        pending.sort { $0.created < $1.created }
    }
    private func write(_ data: Data, _ name: String) throws {
        var dir = folder
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try dir.setResourceValues(values)
        try data.write(to: dir.appending(path: name), options: [.atomic, .completeFileProtection])
    }
    private func mediaKey(_ key: String) -> String {
        "media-" + SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
    }
    func restore(_ draft: ChatDraft, key: String) {
        let url = folder.appending(path: mediaKey(key))
        if let media = try? JSONDecoder().decode(LocalMedia.self, from: Data(contentsOf: url)) { media.restore(draft) }
    }
    func save(_ draft: ChatDraft, key: String) throws {
        let name = mediaKey(key)
        if draft.images.isEmpty && draft.docs.isEmpty {
            let url = folder.appending(path: name)
            if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
        } else { try write(JSONEncoder().encode(LocalMedia(draft)), name) }
    }
    func put(_ item: PendingSend) throws {
        try write(JSONEncoder().encode(item), "send-" + item.id.uuidString)
        if let i = pending.firstIndex(where: { $0.id == item.id }) { pending[i] = item }
        else { pending.append(item) }
    }
    func discard(_ item: PendingSend) throws {
        try FileManager.default.removeItem(at: folder.appending(path: "send-" + item.id.uuidString))
        pending.removeAll { $0.id == item.id }
    }
    func reset() { pending = [] }
    func chatPins() -> Set<String> {
        (try? JSONDecoder().decode(Set<String>.self, from: Data(contentsOf: folder.appending(path: "chat-pins")))) ?? []
    }
    func saveChatPins(_ ids: Set<String>) throws { try write(JSONEncoder().encode(ids), "chat-pins") }
    struct Favorite: Codable, Hashable {
        let chat: String
        let id: String
    }
    func favorites() -> [Favorite] {
        (try? JSONDecoder().decode([Favorite].self, from: Data(contentsOf: folder.appending(path: "favorites")))) ?? []
    }
    func saveFavorites(_ values: [Favorite]) throws { try write(JSONEncoder().encode(values), "favorites") }
    func muted() -> [String] {
        (try? JSONDecoder().decode([String].self, from: Data(contentsOf: folder.appending(path: "muted")))) ?? []
    }
    func saveMuted(_ ids: [String]) throws { try write(JSONEncoder().encode(ids), "muted") }
    func recent() -> Snapshot? {
        try? JSONDecoder().decode(Snapshot.self, from: Data(contentsOf: folder.appending(path: "recent")))
    }
    func cache(_ snap: Snapshot) throws {
        // Only the fields needed to read conversations. No credentials, settings or tool arguments.
        let messages: [[String: Any]] = snap.messages.sorted { $0.at > $1.at }.prefix(300).map { message in
            let author: [String: String]
            switch message.author {
            case .me: author = ["kind": "me"]
            case .system: author = ["kind": "system"]
            case .person(let id): author = ["kind": "person", "id": id]
            case .agent(let id): author = ["kind": "agent", "id": id]
            case .routine(let id): author = ["kind": "routine", "id": id]
            }
            return ["id": message.id, "at": message.at, "conversationId": message.conversationId,
                    "text": message.text, "author": author, "threadId": message.threadId as Any,
                    "failed": message.failed, "asked": message.asked]
        }
        var data: [String: Any] = [
            "messages": messages, "you": snap.you as Any,
            "people": snap.people.map { ["id": $0.id, "name": $0.name, "role": $0.role] },
            "agents": snap.agents.map { ["id": $0.id, "name": $0.name, "handle": $0.handle, "color": $0.color, "archived": $0.archived, "deleted": $0.deleted, "kind": $0.kind as Any] as [String: Any] },
            "conversations": snap.conversations.map { ["id": $0.id, "name": $0.name, "kind": $0.kind, "members": $0.members] as [String: Any] }
        ]
        // What it answers: offline, the app offers what it did.
        if let methods = snap.served.methods { data["postgres"] = ["methods": Array(methods)] }
        try write(JSONSerialization.data(withJSONObject: data), "recent")
    }
}

extension Store {
    func queue(_ draft: ChatDraft, to conversation: String, thread: String?) -> Bool {
        guard phase != .signedOut else { return false }
        do {
            try offline.put(PendingSend(draft, to: conversation, thread: thread))
            flushQueue()
            return true
        } catch { problem = error.localizedDescription; return false }
    }
    func flushQueue() {
        guard phase == .live, !flushingQueue, !stopped else { return }
        flushingQueue = true
        Task {
            defer { flushingQueue = false }
            var checked: UUID?
            do {
                while phase == .live, !stopped, var item = offline.pending.first(where: { $0.state == .queued }) {
                    guard conversations.contains(where: { $0.id == item.conversation }) else {
                        item.state = .failed
                        try offline.put(item)
                        continue
                    }
                    // While it waited, a channel's agents or its people may have changed: its files go to no one else.
                    guard item.reaches(called(by: item.text, in: item.conversation)) else {
                        item.state = .failed
                        try offline.put(item)
                        problem = String(localized: "A mensagem agora chama outros agentes. Confira se ela já está na conversa. Se não estiver, edite-a para escolher de novo se eles recebem os arquivos.")
                        continue
                    }
                    item.state = .sending
                    try offline.put(item)
                    let ok = await send(item)
                    guard !stopped, phase != .signedOut else { return }
                    if ok == nil, checked != item.id {
                        checked = item.id
                        item.state = .queued
                        try offline.put(item)
                        await reload()
                        continue
                    }
                    if ok == nil { problem = String(localized: "Não consegui enviar a mensagem.") }
                    if ok == true { try offline.discard(item) }
                    else { item.state = .failed; try offline.put(item) }
                }
            } catch { problem = error.localizedDescription }
        }
    }
}

struct OutboxRows: View {
    @Environment(Store.self) private var store
    let conversation: String
    let thread: String?
    let draft: ChatDraft
    @State private var removing: PendingSend?
    var body: some View {
        let items = store.offline.pending.filter { $0.conversation == conversation && $0.thread == thread }
        if !items.isEmpty {
            ScrollView {
                ForEach(items) { item in
                    VStack(alignment: .leading, spacing: 6) {
                        Text(item.text.isEmpty ? item.media.name ?? "" : item.text).lineLimit(1)
                        HStack {
                            switch item.state {
                            case .sending: ProgressView(); Text("Enviando…")
                            case .queued: Text("Aguardando conexão")
                            case .failed:
                                Text("Não enviado").foregroundStyle(.red)
                                Button("Tentar novamente") {
                                    var retry = item
                                    retry.state = .queued
                                    do { try store.offline.put(retry); store.flushQueue() }
                                    catch { store.problem = error.localizedDescription }
                                }
                            }
                            Spacer()
                            if item.state != .sending {
                                if !draft.hasContent && !draft.busy {
                                    Button("Editar") {
                                        guard !draft.hasContent, !draft.busy, current(item) else { return }
                                        item.edit(draft)
                                        remove(item)
                                    }
                                }
                                Button(role: .destructive) { removing = item } label: { Image(systemName: "trash") }.accessibilityLabel("Descartar")
                            }
                        }.font(.footnote.weight(.semibold))
                    }.font(.subheadline).padding(8).background(Theme.panel, in: RoundedRectangle(cornerRadius: 14))
                }
            }.frame(maxHeight: items.count == 1 ? 80 : 150)
            .confirmationDialog("Descartar envio?", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), presenting: removing) { item in
                Button("Descartar", role: .destructive) { remove(item) }
            }
        }
    }
    private func current(_ item: PendingSend) -> Bool {
        store.offline.pending.contains { $0.id == item.id && $0.state != .sending }
    }
    private func remove(_ item: PendingSend) {
        guard current(item) else { return }
        do { try store.offline.discard(item) } catch { store.problem = error.localizedDescription }
    }
}
