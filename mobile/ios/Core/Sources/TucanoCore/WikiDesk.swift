public protocol WikiServer: AnyObject {
    @MainActor func request(_ call: ServerCall) async throws -> JSON?
}

/// How deleting a page, or going back to one of its versions, ended.
public enum WikiEnd: Hashable, Sendable {
    case done
    /// The page changed after this person saw it, and nothing was done: how it is now, or nil when it is gone.
    case changed(WikiPage?)
    /// A change of this page is on its way already.
    case busy
}

/// A page and what happened to it, read together: nil when no page has that title any more.
public struct WikiHistory: Sendable {
    public let page: WikiPage?
    public let versions: [WikiVersion]
}

/// Deleting a page and going back to one of its versions, over the copy this person saw: the server refuses either on a
/// page that moved on since. It says so in a sentence, and an answer that was lost says nothing, so after any failure the
/// page itself tells what became of it. (WikiDesk.ts)
@MainActor
public final class WikiDesk {
    private unowned let server: any WikiServer
    private let turns = Turns()

    public init(_ server: any WikiServer) { self.server = server }

    /// The page first: a change that lands between the two is in the history, and is asked about.
    public func history(_ title: String) async throws -> WikiHistory {
        let page = try await page(title)
        let versions = try await server.request(.wikiHistory(title))?.decode([WikiVersion].self) ?? []
        return WikiHistory(page: page, versions: versions.sorted { $0.at > $1.at })
    }

    /// Throws what the server refused.
    public func remove(_ seen: WikiPage) async throws -> WikiEnd {
        try await change(seen.title, seen, .wikiRemove(seen)) { $0 == nil }
    }

    /// The same for putting a version's text back. `seen`: nil when the page was gone, and it is made again.
    public func restore(_ title: String, _ version: WikiVersion, over seen: WikiPage?) async throws -> WikiEnd {
        try await change(title, seen, .wikiRestore(version, over: seen)) { $0 != nil && $0?.body == version.after }
    }

    private func change(_ title: String, _ seen: WikiPage?, _ call: ServerCall, isDone: (WikiPage?) -> Bool) async throws -> WikiEnd {
        try await turns.run(title) {
            do {
                _ = try await server.request(call)
                return .done
            } catch let failed {
                let now: WikiPage?
                do { now = try await page(title) } catch { throw failed }
                // It may be this very change, whose answer was lost: what was asked for is so.
                if isDone(now) { return .done }
                if now?.hash == seen?.hash { throw failed }
                return .changed(now)
            }
        } ?? .busy
    }

    private func page(_ title: String) async throws -> WikiPage? {
        guard let page = try await server.request(.wikiPage(title)), page != .null else { return nil }
        return try page.decode(WikiPage.self)
    }
}
