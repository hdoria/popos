import Foundation
import Testing
@testable import TucanoCore

/// Against a real server, when TUCANO_TEST_LINK has its pairing link (never committed, never printed).
@Suite("A real server", .enabled(if: ProcessInfo.processInfo.environment["TUCANO_TEST_LINK"] != nil))
struct LiveTests {
    @Test("connects, reads the whole snapshot, and the wiki")
    func snapshot() async throws {
        let pairing = try #require(Pairing.parse(ProcessInfo.processInfo.environment["TUCANO_TEST_LINK"]!))
        let link = Link(origin: pairing.origin, token: try #require(pairing.token, "TUCANO_TEST_LINK: a link with a token or a device key, not a one-time code"), pin: pairing.pin)
        let events = await link.incoming()
        var iterator = events.makeAsyncIterator()
        let first = await iterator.next()
        guard case .hello = first else { Issue.record("no hello: \(String(describing: first))"); return }
        let started = Date()
        let snap = try await link.call("snapshot", as: Snapshot.self)
        print("snapshot in \(Int(Date().timeIntervalSince(started) * 1000)) ms: \(snap.agents.count) agents, \(snap.conversations.count) conversations, \(snap.messages.count) messages, \(snap.approvals.count) approvals, \(snap.routines.count) routines, \(snap.memories.count) memories")
        #expect(!snap.agents.isEmpty && !snap.messages.isEmpty)
        #expect(snap.messages.allSatisfy { !$0.id.isEmpty })
        let wiki = try await link.call("wiki", as: WikiIndex.self)
        print("wiki: \(wiki.pages.count) pages, kinds: \(wiki.kinds.joined(separator: ", "))")
        if let first = wiki.pages.first {
            let page = try await link.call("wikiPage", ["title": .string(first.title)], as: WikiPage.self)
            #expect(page.title == first.title)
            print("page '\(page.title)': \(Markdown.blocks(page.body).count) blocks")
        }
        await link.stop()
    }
}

/// Sends a message and follows the reply live, as the chat does. Only with TUCANO_TEST_SEND (it spends a reply).
@Suite("A real reply", .enabled(if: ProcessInfo.processInfo.environment["TUCANO_TEST_SEND"] != nil))
struct LiveReplyTests {
    @Test("a message goes up and the reply comes down, live")
    func reply() async throws {
        let pairing = try #require(Pairing.parse(ProcessInfo.processInfo.environment["TUCANO_TEST_LINK"] ?? ""))
        let link = Link(origin: pairing.origin, token: try #require(pairing.token, "TUCANO_TEST_LINK: a link with a token or a device key, not a one-time code"), pin: pairing.pin)
        var events = await link.incoming().makeAsyncIterator()
        guard case .hello = await events.next() else { Issue.record("no hello"); return }
        let snap = try await link.call("snapshot", as: Snapshot.self)
        let vera = try #require(snap.agents.first { $0.name == ProcessInfo.processInfo.environment["TUCANO_TEST_SEND"] })
        let dm = try #require(try await link.call("openDm", ["agentId": .string(vera.id)])?.plain)
        let sentAt = Date()
        try await link.call("sendMessage", ["conversationId": .string(dm), "text": .string("[teste do app iOS] Responda só: ok")])
        var mine = false, working = false, drafts = 0, final: Message?
        while final == nil, Date().timeIntervalSince(sentAt) < 120, let next = await events.next() {
            guard case .event(let e) = next else { continue }
            switch e {
            case .message(let m) where m.conversationId == dm:
                if m.author == .me || (snap.you != nil && m.author.personId == snap.you) { mine = true }
                if m.author.agentId == vera.id, m.isAnswer { final = m }
            case .agentReplies(dm, let list): if list.contains(where: { $0.agentId == vera.id && $0.going }) { working = true }
            case .agentDraft(dm, _, _): drafts += 1
            default: break
            }
        }
        print("my message: \(mine) | working seen: \(working) | drafts live: \(drafts) | reply in \(Int(Date().timeIntervalSince(sentAt))) s: \(final?.text.prefix(60) ?? "none")")
        #expect(mine && working && final != nil)
        await link.stop()
    }
}

/// Runs a routine twice and follows both, as the chat does. Only with TUCANO_TEST_QUIET, the id of a routine whose next run
/// answers and whose one after that finds nothing new: test/postgres-phone-routine-runs.test.ts has the server for it.
@Suite("A real routine", .enabled(if: ProcessInfo.processInfo.environment["TUCANO_TEST_QUIET"] != nil))
struct LiveQuietRunTests {
    @Test("a run with nothing new marks its request, live and when the app opens again; an answered one doesn't", .timeLimit(.minutes(1)))
    func quiet() async throws {
        let pairing = try #require(Pairing.parse(ProcessInfo.processInfo.environment["TUCANO_TEST_LINK"] ?? ""))
        let token = try #require(pairing.token, "TUCANO_TEST_LINK: a link with a token or a device key, not a one-time code")
        let id = try #require(ProcessInfo.processInfo.environment["TUCANO_TEST_QUIET"])
        let link = Link(origin: pairing.origin, token: token, pin: pairing.pin)
        var events = await link.incoming().makeAsyncIterator()
        guard case .hello = await events.next() else { Issue.record("no hello"); return }
        var history = History()
        let asked = history.asking()
        let snap = try await link.call("snapshot", as: Snapshot.self)
        history.open(snap, asked: asked, keep: false)
        let chat = try #require(snap.routines.first { $0.id == id }).conversationId

        try await link.call("runRoutine", ["id": .string(id)])
        var answered = false
        while !answered, let next = await events.next() {
            switch next {
            case .event(.message(let m)):
                history.heard(m)
                answered = m.conversationId == chat && m.isAnswer
            case .event(.messageChanged(let m)): history.changed(m)
            default: break
            }
        }
        #expect(marks(history, chat) == [false])

        try await link.call("runRoutine", ["id": .string(id)])
        var before: [Bool] = [], marked = false
        while !marked, let next = await events.next() {
            switch next {
            case .event(.message(let m)):
                history.heard(m)
                before = marks(history, chat)
            case .event(.messageChanged(let m)):
                history.changed(m)
                marked = m.conversationId == chat && m.noNews
            default: break
            }
        }
        #expect(before == [false, false])
        #expect(marks(history, chat) == [false, true])
        await link.stop()

        // The app opens again: first with the copy on the phone, then with what the server says.
        var again = History()
        again.restore(try history.messages.values.map { try JSONDecoder().decode(Message.self, from: JSONSerialization.data(withJSONObject: $0.kept)) })
        #expect(marks(again, chat) == [false, true])
        let anew = Link(origin: pairing.origin, token: token, pin: pairing.pin)
        var more = await anew.incoming().makeAsyncIterator()
        guard case .hello = await more.next() else { Issue.record("no hello again"); return }
        var fresh = History()
        let then = fresh.asking()
        fresh.open(try await anew.call("snapshot", as: Snapshot.self), asked: then, keep: false)
        #expect(marks(fresh, chat) == [false, true])
        await anew.stop()
    }

    /// Whether each request of a routine there is marked, the oldest first.
    private func marks(_ history: History, _ conversationId: String) -> [Bool] {
        history.messages.values
            .filter { if case .routine = $0.author { $0.conversationId == conversationId } else { false } }
            .sorted { $0.at < $1.at }
            .map(\.noNews)
    }
}
