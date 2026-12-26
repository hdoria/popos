import Foundation

/// Where a link written in a text (a message, a skill, a wiki page) may take the app, by the web
/// page's rule (src/shared/links.ts): the web, mail and the app's own places. Anything else goes
/// nowhere, as anyone who writes a text here could name another app or a setting of the phone.
public enum TextLink: Equatable, Sendable {
    case wiki(String), chat(String), agent(String)
    case server // a page of this server, signed in
    case outside // Safari or Mail
    case refuse

    private static let wikiScheme = "tucano-wiki:" // Markdown.wikiLinks writes it

    public static func decide(_ url: URL, server: URL) -> TextLink {
        let text = url.absoluteString
        if text.hasPrefix(wikiScheme) { return place(TextLink.wiki, text.dropFirst(wikiScheme.count)) }
        if text.hasPrefix("#/") {
            let parts = text.dropFirst(2).split(separator: "/", omittingEmptySubsequences: false)
            if parts.first == "wiki", parts.count > 2, parts[1] == "page" { return place(TextLink.wiki, parts[2...].joined(separator: "/")) }
            if parts.count == 2, parts[0] == "c" { return place(TextLink.chat, parts[1]) }
            if parts.count == 2, parts[0] == "agent" { return place(TextLink.agent, parts[1]) }
            return .refuse
        }
        let lower = text.lowercased()
        if lower.hasPrefix("mailto:") { return .outside }
        guard lower.hasPrefix("https://") || lower.hasPrefix("http://") else { return .refuse }
        return url.host != nil && url.host?.lowercased() == server.host?.lowercased() ? .server : .outside
    }

    private static func place(_ kind: (String) -> TextLink, _ written: some StringProtocol) -> TextLink {
        guard let name = String(written).removingPercentEncoding, !name.isEmpty else { return .refuse }
        return kind(name)
    }
}
