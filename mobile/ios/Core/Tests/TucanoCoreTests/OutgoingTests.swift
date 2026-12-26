import Foundation
import Testing
@testable import TucanoCore

struct OutgoingTests {
    @Test("only a new message in the same thread confirms a lost response")
    func repeated() throws {
        var old = try JSONDecoder().decode(Message.self, from: Data(#"{"id":"old","conversationId":"c","text":"ok","threadId":"a"}"#.utf8))
        old.at = Date().timeIntervalSince1970 * 1000
        let outgoing = Outgoing(conversation: "c", thread: "a", text: "ok", existing: [old])
        #expect(!outgoing.matches(old))
        var next = try JSONDecoder().decode(Message.self, from: Data(#"{"id":"new","conversationId":"c","text":"ok"}"#.utf8))
        next.at = old.at
        #expect(!outgoing.matches(next))
        next.threadId = "b"
        #expect(!outgoing.matches(next))
        next.threadId = "a"
        #expect(outgoing.matches(next))
        next.conversationId = "other"
        #expect(!outgoing.matches(next))
    }

    @MainActor @Test("a draft waits for attachments, survives failure and clears once accepted")
    func draft() {
        var saved = "olá"
        let d = ChatDraft(text: saved) { saved = $0 }
        d.sending = "anexo"
        #expect(!d.beginSend())
        d.sending = nil
        d.loadingPhotos = 1
        #expect(!d.beginSend())
        d.loadingPhotos = 0
        d.docs = [("anexo", Data([1]))]
        d.images = [("foto", "image/jpeg", Data([2]))]
        #expect(d.beginSend())
        #expect(!d.beginSend())
        d.finishSend(accepted: false)
        #expect(d.text == saved && saved == "olá")
        #expect(d.images.count == 1 && d.docs.count == 1)
        #expect(d.beginSend())
        d.finishSend(accepted: true)
        #expect(saved.isEmpty && !d.hasContent && !d.busy)
        #expect(!d.beginSend())
    }

    @MainActor @Test("the leave to send the files is off, and goes with the message, other files or other agents")
    func leave() {
        let d = ChatDraft(text: "@lia") { _ in }
        let lia = FileLeave(any: false, to: ["lia"])
        func ticked() {
            d.docs = [("a", Data([1]))]
            d.leave = lia
        }
        d.docs = [("a", Data([1]))]
        #expect(d.leave == nil)
        ticked()
        d.offered(lia)
        #expect(d.leave == lia)
        // Another agent, or the computer that came: taken back, and it doesn't return with the first.
        for other in [FileLeave(any: false, to: ["lia", "bob"]), FileLeave(any: true, to: ["lia"]), nil] {
            ticked()
            d.offered(other)
            d.offered(lia)
            #expect(d.leave == nil)
        }
        ticked()
        d.docs.append(("b", Data([2])))
        #expect(d.leave == nil)
        ticked()
        d.images = [("p", "image/jpeg", Data([3]))]
        #expect(d.leave == nil)
        ticked()
        #expect(d.beginSend())
        d.finishSend(accepted: false)
        #expect(d.leave == lia)
        #expect(d.beginSend())
        d.finishSend(accepted: true)
        #expect(d.leave == nil)
    }

    @MainActor @Test("the leave that went is said when someone else changed what could go, and not when the person did")
    func cleared() {
        let lia = FileLeave(any: false, to: ["lia"])
        func ticked() -> ChatDraft {
            let d = ChatDraft(text: "@lia") { _ in }
            d.docs = [("a", Data([1]))]
            d.leave = lia
            return d
        }
        for other in [FileLeave(any: true, to: ["lia"]), FileLeave(any: false, to: ["bob"]), nil] {
            let d = ticked()
            d.offered(other)
            #expect(d.leave == nil && d.leaveCleared)
            // Until the person ticks it again, or changes something themself.
            d.text = "@lia read"
            d.offered(other)
            #expect(d.leaveCleared)
            d.leave = lia
            #expect(!d.leaveCleared && d.leave == lia)
        }
        let same = ticked()
        same.text = "@lia read"
        same.offered(lia)
        #expect(same.leave == lia && !same.leaveCleared)
        // What was written before the change counts, and not what was there when it was ticked.
        same.offered(FileLeave(any: false, to: ["bob"]))
        #expect(same.leaveCleared)
        let reach = ticked()
        reach.text = "@lia read"
        reach.offered(FileLeave(any: true, to: ["lia"]))
        #expect(reach.leaveCleared)

        for other in [FileLeave(any: false, to: ["lia", "bob"]), nil] {
            let d = ticked()
            d.text = other == nil ? "" : "@lia @bob"
            d.offered(other)
            #expect(d.leave == nil && !d.leaveCleared)
        }
        for change in [{ $0.docs = [] }, { $0.leave = nil }, { $0.clear() }] as [@MainActor (ChatDraft) -> Void] {
            let d = ticked()
            d.offered(nil)
            #expect(d.leaveCleared)
            change(d)
            #expect(!d.leaveCleared)
        }
    }

    @Test("uses the file upload instead of reading a document past the remaining budget")
    func read() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data([1, 2, 3]).write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        let fits = try await Attach.readForMessage(url, held: [Attach.maxTotal - 3])
        #expect(fits == Data([1, 2, 3]))
        let overflow = try await Attach.readForMessage(url, held: [Attach.maxTotal - 2])
        #expect(overflow == nil)
    }
}
