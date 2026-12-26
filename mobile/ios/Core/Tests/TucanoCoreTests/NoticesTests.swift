import Foundation
import Testing
@testable import TucanoCore

/// What PostgreSQL says that changed, as the app reads it. What the Store does with it is tested on Android (Store.test.ts).
@Suite("The server's notices")
struct NoticesTests {
    private func event(_ json: String) -> Event? {
        if case .event(let e)? = Incoming.parse(event: "message", data: #"{"event":\#(json)}"#) { e } else { nil }
    }
    private func conversation(_ more: String = "") throws -> Conversation {
        try JSONDecoder().decode(Conversation.self, from: Data(#"{"id":"c","kind":"channel","name":"team","members":["a"]\#(more)}"#.utf8))
    }

    @Test("the ones that only say so")
    func hints() {
        if case .routinesChanged? = event(#"{"type":"routines_changed"}"#) {} else { Issue.record("routines_changed") }
        if case .docs? = event(#"{"type":"docs"}"#) {} else { Issue.record("docs") }
    }

    @Test("a picture that came, and one that was taken off")
    func pictures() throws {
        if case .personPicture(let id, let picture)? = event(#"{"type":"person_picture","id":"p","picture":"data:image/png;base64,AA"}"#) { #expect(id == "p" && picture == "data:image/png;base64,AA") } else { Issue.record("person_picture") }
        if case .personPicture(let id, let picture)? = event(#"{"type":"person_picture","id":"p","picture":null}"#) { #expect(id == "p" && picture == nil) } else { Issue.record("no person_picture") }
        if case .workspacePicture(let picture)? = event(#"{"type":"workspace_picture","picture":"data:image/png;base64,CC"}"#) { #expect(picture == "data:image/png;base64,CC") } else { Issue.record("workspace_picture") }
        if case .workspacePicture(let picture)? = event(#"{"type":"workspace_picture","picture":null}"#) { #expect(picture == nil) } else { Issue.record("no workspace_picture") }

        func settings(_ json: String) throws -> Settings { try JSONDecoder().decode(Settings.self, from: Data(json.utf8)) }
        var preferences = Preferences()
        preferences.opened(try settings(#"{"workspaceName":"Acme","workspacePicture":"data:image/png;base64,CC"}"#))
        #expect(preferences.settings.workspacePicture == "data:image/png;base64,CC")
        for picture in [nil, "data:image/png;base64,DD", nil] {
            preferences.heard(workspacePicture: picture)
            // A person's own settings come without it, and don't bring back the one before.
            preferences.heard(try settings(#"{"workspaceName":"Acme","theme":"dark"}"#))
            #expect(preferences.settings.workspacePicture == picture)
        }
        let person = try JSONDecoder().decode(Person.self, from: Data(#"{"id":"p","name":"Pat","picture":"data:image/png;base64,AA"}"#.utf8))
        #expect(person.picture == "data:image/png;base64,AA")
    }

    @Test("a message edited or taken back, and a thread's newer summary")
    func messages() {
        if case .messageChanged(let m)? = event(#"{"type":"message_changed","message":{"id":"m1","text":"better","at":1,"threadSummary":{"text":"Said","until":1,"at":9}}}"#) {
            #expect(m.text == "better" && !m.deleted && m.threadSummary == "Said" && m.threadSummaryAt == 9)
        } else { Issue.record("message_changed") }
        if case .messageChanged(let m)? = event(#"{"type":"message_changed","message":{"id":"m1","text":"","at":1,"deletedAt":5}}"#) {
            #expect(m.deleted && m.text == "Mensagem apagada" && m.threadSummaryAt == 0)
        } else { Issue.record("deleted") }
        if case .threadSummary(let root, let text, let at)? = event(#"{"type":"thread_summary","conversationId":"c","rootId":"m1","summary":{"text":"Said","until":1,"at":9}}"#) {
            #expect(root == "m1" && text == "Said" && at == 9)
        } else { Issue.record("thread_summary") }
        #expect(event(#"{"type":"thread_summary","rootId":"m1"}"#) == nil)
    }

    @Test("a routine's request whose run found nothing new says so, live and in the copy the phone keeps; any other doesn't")
    func noNews() throws {
        func changed(_ more: String) throws -> Message {
            guard case .messageChanged(let m)? = event(#"{"type":"message_changed","message":{"id":"m1","conversationId":"c","author":{"kind":"routine","id":"daily"},"text":"Any news?","at":1\#(more)}}"#) else { throw CancellationError() }
            return m
        }
        let marked = try changed(#","noNews":true"#), plain = try changed("")
        #expect(marked.noNews && !plain.noNews)
        #expect(try !changed(#","noNews":"yes""#).noNews)
        var history = History()
        history.heard(plain)
        let here = history.changed(marked)
        #expect(here && history.messages["m1"]?.noNews == true)
        for m in [marked, plain] {
            let copy = try JSONDecoder().decode(Message.self, from: JSONSerialization.data(withJSONObject: m.kept))
            #expect(copy == m)
        }
    }

    @Test("what the phone keeps of a message is only what reading it takes")
    func kept() throws {
        let m = try JSONDecoder().decode(Message.self, from: Data(#"{"id":"m1","conversationId":"c","author":{"kind":"agent","id":"a"},"text":"","at":2,"threadId":"t","failed":true,"asked":true,"deletedAt":5,"run":{"steps":[]}}"#.utf8))
        let copy = try JSONDecoder().decode(Message.self, from: JSONSerialization.data(withJSONObject: m.kept))
        #expect(copy == m && copy.deleted)
        #expect(m.kept["run"] == nil)
    }

    @Test("who reads a conversation is the same after a message, and not after someone came in or it was put away")
    func audience() throws {
        let c = try conversation()
        #expect(try c.audienceLike(conversation(#","unread":3,"topic":"new","summary":"x""#)))
        for change in [#","people":[{"id":"p","since":1}]"#, #","archived":true"#, #","pair":true"#, #","owner":"p""#, #","createdBy":"p""#] {
            #expect(try !c.audienceLike(conversation(change)), "\(change)")
        }
        let closed = try conversation(#","people":[{"id":"p","since":1}]"#)
        #expect(try !closed.audienceLike(conversation(#","people":[{"id":"p","since":2}]"#)))
    }
}
