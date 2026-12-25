import Foundation
import Testing
@testable import TucanoCore

private func json(_ text: String) throws -> JSON { try JSONDecoder().decode(JSON.self, from: Data(text.utf8)) }

private func row(_ more: [String: JSON] = [:]) -> JSON {
    .object([
        "id": .string("c1"), "name": .string("Linear"), "origin": .string("https://mcp.linear.app"), "catalog": .string("linear"), "auth": .string("oauth"),
        "state": .string("ready"), "checkedAt": .number(5), "reads": .number(3), "writes": .number(2), "leftOut": .number(1),
        "access": .array([.object(["agentId": .string("a"), "level": .string("read")])]),
    ].merging(more) { $1 })
}
private func answer(_ rows: [JSON]) -> JSON {
    .object(["connections": .array(rows), "callback": .string("https://ana.example.com/connectors/callback"), "signedIn": .array([.string("s1")])])
}
private func one(_ more: [String: JSON] = [:]) throws -> Connection { 
    let list = try answer([row(more)]).decode(Connections.self).list
    return try #require(list.first)
}

private func catalog(_ language: ServiceCatalog.Language = .en) throws -> ServiceCatalog {
    let file = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../../Tucano/Resources/connector-catalog.json")
    return try ServiceCatalog(Data(contentsOf: file), language: language)
}

@Suite struct ConnectionsListTests {
    @Test func isReadAsTheServerSendsIt() throws {
        let c = try answer([row()]).decode(Connections.self)
        #expect(c.callback == "https://ana.example.com/connectors/callback")
        #expect(c.signedIn == ["s1"])
        let linear = try #require(c.find("c1"))
        #expect(linear.name == "Linear" && linear.catalog == "linear" && linear.auth == .oauth && linear.state == .ready)
        #expect(linear.reads == 3 && linear.writes == 2 && linear.leftOut == 1 && linear.checkedAt == 5)
        #expect(linear.level(of: "a") == .read && linear.level(of: "b") == ConnectionLevel.none)
        #expect(linear.blocked == nil && c.find("other") == nil)
    }

    @Test func isNeverEmptyForAnAnswerThatHasNone() throws {
        for bad in [JSON.null, .object([:]), .array([]), .object(["connections": .null]), answer([row(["state": .string("other")])]), answer([row(["id": .null])])] {
            #expect(throws: (any Error).self) { try bad.decode(Connections.self) }
        }
        #expect(try answer([]).decode(Connections.self).list.isEmpty)
    }

    @Test func isSaidToHaveChangedByAnEventWithNothingElseInIt() {
        guard case .connections? = Event.decode(.object(["type": .string("connections")])) else { Issue.record("not the event"); return }
    }

    @Test func hasTheToolsOfAService() throws {
        let tools = try json(#"[{"name":"find","description":"Finds","reads":true},{"name":"drop"}]"#).decode([ConnectionTool].self)
        #expect(tools.map(\.name) == ["find", "drop"] && tools.map(\.reads) == [true, false] && tools[1].description == "")
        #expect(throws: (any Error).self) { try JSON.null.decode([ConnectionTool].self) }
    }
}

@Suite struct ConnectionStatusTests {
    @Test func saysHowItIs() throws {
        #expect(try one().status == .ready)
        #expect(try one(["state": .string("review")]).status == .review)
        #expect(try one(["state": .string("signin")]).status == .signin)
        #expect(try one(["state": .string("unreadable")]).status == .unreadable)
        // Connected with no sign-in, there is none to do again.
        #expect(try one(["state": .string("signin"), "auth": .string("none")]).status == .nowSignsIn)
    }

    @Test func saysWhenTheListOfDestinationsStopsItOrOnlyItsRenewal() throws {
        #expect(try one(["origin": .string("https://mcp.example.com:8443")]).place == "mcp.example.com:8443")
        #expect(try one(["blocked": .array([.string("mcp.linear.app"), .string("auth.linear.app")])]).status == .blocked)
        #expect(try one(["blocked": .array([.string("auth.linear.app")])]).status == .renewalBlocked)
        #expect(try one(["state": .string("signin"), "blocked": .array([.string("mcp.linear.app")])]).status == .signin)
    }

    @Test func isAskedOnlyWhatItCanDo() throws {
        #expect(try one().reconnects && one().checks)
        #expect(try !one(["auth": .string("none")]).reconnects)
        #expect(try !one(["state": .string("unreadable")]).checks)
    }
}

@Suite struct ConnectParamsTests {
    @Test func ofTheCatalogAreItsIdAndOnlyTheFieldsItAsksFor() throws {
        let c = try catalog()
        let more = try #require(c.services.first { $0.fields.count > 1 })
        let values = Dictionary(uniqueKeysWithValues: more.fields.map { ($0.id, "v-\($0.id)") })
        #expect(ServiceTarget.service(more).params(values.merging(["other": "x"]) { $1 }) == ["catalog": .string(more.id), "values": .object(values.mapValues(JSON.string))])
        #expect(ServiceTarget.service(try #require(c.entry("linear"))).params([:]) == ["catalog": .string("linear"), "values": .object([:])])
    }

    @Test func carryTheCompanysOwnAppOnlyOnceItHasAClientID() throws {
        let entry = try catalog().entry("slack")
        let slack = ServiceTarget.service(try #require(entry))
        let bare: [String: JSON] = ["catalog": .string("slack"), "values": .object([:])]
        #expect(slack.params([Typed.appId: " 12 ", Typed.appSecret: " s "]) == bare.merging(["app": .object(["clientId": .string("12"), "clientSecret": .string("s")])]) { $1 })
        #expect(slack.params([Typed.appId: "12", Typed.appSecret: " "]) == bare.merging(["app": .object(["clientId": .string("12")])]) { $1 })
        #expect(slack.params([Typed.appSecret: "s"]) == bare)
    }

    @Test func byAnAddressHaveTheTokenOnlyWhenThatIsHowItSignsIn() {
        let typed = ["url": "https://mcp.example.com", "name": "Mine", "token": "t"]
        let bare: [String: JSON] = ["url": .string("https://mcp.example.com"), "name": .string("Mine")]
        #expect(ServiceTarget.address.params(typed) == bare.merging(["auth": .string("oauth")]) { $1 })
        #expect(ServiceTarget.address.params(typed.merging(["auth": "none"]) { $1 }) == bare.merging(["auth": .string("none")]) { $1 })
        #expect(ServiceTarget.address.params(typed.merging(["auth": "token"]) { $1 }) == bare.merging(["auth": .string("token"), "token": .string("t")]) { $1 })
    }

    @Test func toConnectAgainHaveTheTokenOnlyForOneThatSignsInWithIt() throws {
        let oauth = ServiceTarget.again(try one(), nil), token = ServiceTarget.again(try one(["auth": .string("token"), "catalog": .null]), nil)
        #expect(oauth.params(["token": "t"]) == ["id": .string("c1")])
        #expect(token.params(["token": "t"]) == ["id": .string("c1"), "token": .string("t")])
        #expect(oauth.fields.isEmpty && ServiceTarget.address.fields.isEmpty)
        // Connected by its address, its field has no words of its own.
        #expect(token.fields == [ServiceField(id: "token", secret: true)])
        let services = try catalog().services
        let many = try #require(services.first { s in s.fields.count > 1 && s.fields.contains { $0.id == "token" } })
        #expect(ServiceTarget.again(try one(["auth": .string("token")]), many).fields.map(\.id) == ["token"])
    }

    @Test func areAnsweredInOneOfThreeWays() throws {
        #expect(try json(#"{"id":"c1"}"#).decode(ConnectOutcome.self) == .connected)
        #expect(try json(#"{"needsApp":true}"#).decode(ConnectOutcome.self) == .needsApp)
        #expect(try json(#"{"page":"https://linear.app/oauth?x=1","signIn":"s9"}"#).decode(ConnectOutcome.self) == .page("https://linear.app/oauth?x=1", signIn: "s9"))
        for bad in ["null", "{}", #"{"page":"https://x.y"}"#, #"{"needsApp":false}"#] {
            #expect(throws: (any Error).self) { try json(bad).decode(ConnectOutcome.self) }
        }
    }

    @Test func openOnlyAPageOnHttpsWithNobodyNamedInIt() {
        #expect(SignInPage("https://linear.app/oauth?x=1")?.host == "linear.app")
        #expect(SignInPage("https://auth.example.com:8443")?.host == "auth.example.com:8443")
        for bad in [
            "http://linear.app/oauth", "https://linear.app@evil.example/", "https://a:b@evil.example/", "https://evil.example\\@linear.app/", "javascript:alert(1)",
            "intent://x#Intent;end", "https://", "https:///x", "https://linear.app /x", "https://linear.app/\nx", "https://linear.app/x\n", "",
        ] { #expect(SignInPage(bad) == nil, "\(bad)") }
    }
}

@Suite struct SignInReturnTests {
    private let good = "popos://sign-in-return?url=https%3A%2F%2Fana.example.com&code=c%2B1+2&state=s1&iss=https%3A%2F%2Flinear.app"

    @Test func isReadAsThePageWritesIt() throws {
        let back = try #require(SignInReturn(good))
        #expect(back.origin == URL(string: "https://ana.example.com") && back.code == "c+1 2" && back.state == "s1" && back.iss == "https://linear.app")
        #expect(back.path == "connectors/callback?code=c%2B1%202&state=s1&iss=https%3A%2F%2Flinear.app")
        #expect(SignInReturn("popos://sign-in-return?url=https%3A%2F%2Fana.example.com&code=c&state=s")?.path == "connectors/callback?code=c&state=s")
    }

    @Test func isNothingWhenAnyPartIsOff() {
        let long = String(repeating: "c", count: 4097), state = String(repeating: "s", count: 513)
        for bad in [
            "https://ana.example.com/connectors/callback?code=c&state=s", "tucano://sign-in-return?url=https%3A%2F%2Fana.example.com&code=c&state=s",
            "popos://connect?url=https%3A%2F%2Fana.example.com&code=c&state=s", "popos://sign-in-return?code=c&state=s",
            "popos://sign-in-return?url=https%3A%2F%2Fana.example.com&state=s", "popos://sign-in-return?url=https%3A%2F%2Fana.example.com&code=c",
            "popos://sign-in-return?url=https%3A%2F%2Fana.example.com%2Fteam&code=c&state=s", "popos://sign-in-return?url=https%3A%2F%2Fana.example.com%2F&code=c&state=s",
            "popos://sign-in-return?url=http%3A%2F%2Fana.example.com&code=c&state=s", "popos://sign-in-return?url=https%3A%2F%2Fx%40ana.example.com&code=c&state=s",
            "popos://sign-in-return?url=https%3A%2F%2Fana.example.com&code=\(long)&state=s", "popos://sign-in-return?url=https%3A%2F%2Fana.example.com&code=c&state=\(state)",
        ] { #expect(SignInReturn(bad) == nil, "\(bad)") }
        #expect(SignInReturn.claims(good) && SignInReturn.claims("popos://sign-in-return") && !SignInReturn.claims("tucano://connect?url=x"))
    }

    @Test func saysHowItEndedOnlyFromAnAnswerThatSaysSo() throws {
        #expect(SignInEnd(status: 200, body: Data(#"{"name":"Linear"}"#.utf8)) == .connected("Linear"))
        #expect(SignInEnd(status: 400, body: Data(#"{"error":"Not yours."}"#.utf8)) == .refused("Not yours."))
        for (status, body) in [(200, "{}"), (200, "<html>"), (401, ""), (502, "{}"), (302, #"{"name":"x"}"#)] { #expect(SignInEnd(status: status, body: Data(body.utf8)) == .inDoubt) }
    }

    @Test func isFinishedOnThatServerAlone() async throws {
        let back = try #require(SignInReturn(good))
        // Another server's: nothing is asked of anyone, so this ends at once.
        let link = Link(origin: try #require(URL(string: "https://other.example.com")), token: "p_key")
        #expect(await link.finishSignIn(back, language: "pt-BR") == .inDoubt)
        let ana = try #require(URL(string: "https://ana.example.com"))
        let asked = try #require(Link.finishing(back, at: ana, token: "p_key", language: "pt-BR"))
        #expect(asked.url?.absoluteString == "https://ana.example.com/connectors/callback?code=c%2B1%202&state=s1&iss=https%3A%2F%2Flinear.app")
        #expect(asked.allHTTPHeaderFields == ["Cookie": "tucano=p_key", "Accept": "application/json", "Accept-Language": "pt-BR"] && asked.timeoutInterval == 60)
    }
}

@Suite struct ServiceCatalogTests {
    @Test func isFoundByNameByWhatItDoesAndByKind() throws {
        let en = try catalog(), pt = try catalog(.pt)
        #expect(en.services.count > 20 && en.search("line").contains { $0.id == "linear" })
        #expect(en.search("  ") == en.services && en.search("zzzz").isEmpty)
        #expect(!pt.search("programação").isEmpty && pt.search("PROGRAMACAO") == pt.search("programação"))
    }

    @Test func hasGuidesWithTheServersOwnReturnAddress() throws {
        let en = try catalog(), back = "https://ana.example.com/connectors/callback"
        let slack = try #require(en.guide("slack", callback: back)), google = try #require(en.guide("google", callback: back))
        #expect(slack.steps.first?.link?.contains("https%3A%2F%2Fana.example.com%2Fconnectors%2Fcallback") == true)
        #expect(google.steps.contains { $0.text.contains(back) })
        #expect((slack.steps + google.steps).allSatisfy { !"\($0)".contains("RETURNADDRESS") && ($0.link == nil || URL(string: $0.link ?? "") != nil) })
        #expect(en.guide("other", callback: back) == nil && en.guide(nil, callback: back) == nil)
    }
}
