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
        // A server from before it says nothing of those refused.
        #expect(c.refused.isEmpty)
        let newer = try JSON.object(["connections": .array([row()]), "refused": .array([.string("s2"), .string("s3")])]).decode(Connections.self)
        #expect(newer.refused == ["s2", "s3"])
        let linear = try #require(c.find("c1"))
        #expect(linear.name == "Linear" && linear.catalog == "linear" && linear.auth == .oauth && linear.state == .ready)
        #expect(linear.reads == 3 && linear.writes == 2 && linear.leftOut == 1 && linear.checkedAt == 5)
        #expect(linear.level(of: "a") == .read && linear.level(of: "b") == ConnectionLevel.none)
        #expect(linear.blocked == nil && c.find("other") == nil)
    }

    @Test func isNeverEmptyForAnAnswerThatHasNone() throws {
        for bad in [JSON.null, .object([:]), .array([]), .object(["connections": .null]), answer([row(["state": .null])]), answer([row(["id": .null])])] {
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

/// A change or a read of an older session, against what is under way in this one.
@Suite struct ConnectionWorkTests {
    @Test func ofAnOlderSessionHoldsNothingBackAndFreesNothing() {
        var work = ConnectionWork()
        let old = work.session
        #expect(work.change("c1") && !work.change("c1") && work.change("c1 a"))
        #expect(work.read() && !work.read())
        work.forget()
        #expect(!work.isChanging("c1") && !work.isChanging("c1 a"))
        #expect(work.change("c1") && work.read())
        // The old ones end now: neither counts, and what is under way here still is.
        #expect(!work.changed("c1", in: old) && work.isChanging("c1") && !work.change("c1"))
        #expect(work.ended(in: old) == nil && !work.read())
        #expect(work.changed("c1", in: work.session) && !work.isChanging("c1"))
        #expect(work.ended(in: work.session) == true)
    }

    @Test func aReadThatEndedLetsTheNextOneBeAskedFor() {
        var work = ConnectionWork()
        #expect(work.read() && work.ended(in: work.session) == false && work.read())
    }

    @Test func showsNoReadOverOneAskedForAfterIt() {
        var work = ConnectionWork()
        let first = work.turn(), second = work.turn(), third = work.turn()
        let shown = [work.stands(second), work.stands(first), work.stands(third)]
        #expect(shown == [true, false, true])
    }

    @Test func isFinishedOnceForEachWayBackAndAgainAfterItEnded() {
        var work = ConnectionWork()
        let begun = [work.finish("s1"), work.finish("s1"), work.finish("s2")]
        #expect(begun == [true, false, true])
        work.finished("s1")
        let after = [work.finish("s1"), work.finish("s2")]
        #expect(after == [true, false])
    }

    @Test func isNoLongerTheirsToHearForWhoLostTheRightOrLeft() {
        var work = ConnectionWork()
        // Someone who never managed them: each news of the people says so again.
        let never = work.hearer
        work.forget()
        #expect(work.hearer == never)
        // Asked for before the app knew who this is, and the right came and went meanwhile.
        _ = work.read()
        #expect(work.hearer == never)
        work.forget()
        #expect(work.hearer != never)
        let member = work.hearer
        work.forget()
        #expect(work.hearer == member)
        work.forget(left: true)
        #expect(work.hearer != member)
    }
}

/// The same cases in Connections.test.ts.
@Suite struct AskedOfConnectionsTests {
    private func now(_ rows: [String: JSON]...) throws -> Connections { try answer(rows.map { row($0) }).decode(Connections.self) }

    @Test func isToldByWhatTheServerHas() throws {
        let here = try now([:]), none = try now(), other = try now(["id": .string("c2")]), byAddress = try now(["catalog": .null])
        let cases: [(was: String, asked: AskedOfConnections, has: Connections?, went: AskedOfConnections.Went)] = [
            ("a name it has", .rename("c1", " My\u{200B}  service "), try now(["name": .string("My service")]), .done),
            // What was there before says nothing: the read may come before the server writes the change.
            ("a name it does not have yet", .rename("c1", "Mine"), here, .unknown),
            ("a name for one removed", .rename("c1", "Mine"), none, .undone),
            ("one removed", .remove("c1"), other, .done),
            ("one still there", .remove("c1"), here, .unknown),
            ("an access it has", .access("c1", agent: "a", .read), here, .done),
            ("an access taken away", .access("c1", agent: "b", .none), here, .done),
            ("an access it does not have yet", .access("c1", agent: "a", .write), here, .unknown),
            ("an access to one removed", .access("c1", agent: "a", .none), none, .undone),
            ("one checked since", .check("c1", since: 4), here, .done),
            // The server asks the service meanwhile, and may still be at it.
            ("one not checked yet", .check("c1", since: 5), here, .unknown),
            ("a check of one removed", .check("c1", since: 5), none, .undone),
            ("one to connect again, removed", .again("c1", since: 5), none, .undone),
            ("one connected again since", .again("c1", since: 4), here, .done),
            ("one not connected again yet", .again("c1", since: 5), here, .unknown),
            ("a new one of the catalog", .connect(catalog: "linear", origin: nil, had: ["c0"]), here, .done),
            ("one of the catalog that was there", .connect(catalog: "linear", origin: nil, had: ["c1"]), here, .unknown),
            ("a new one of another service", .connect(catalog: "notion", origin: nil, had: []), here, .unknown),
            ("a new one at that address", .connect(catalog: nil, origin: "https://mcp.linear.app", had: []), byAddress, .done),
            ("a new one at another address", .connect(catalog: nil, origin: "https://x.example", had: []), byAddress, .unknown),
            ("a new one, and the list was never read before", .connect(catalog: "linear", origin: nil, had: nil), here, .unknown),
            ("anything, with nothing read since", .remove("c1"), nil, .unknown),
        ]
        for c in cases { #expect(c.asked.went(by: c.has) == c.went, "\(c.was)") }
    }

    @Test func namesTheServiceToConnectAndWhatWasThereBefore() throws {
        let list = try now([:]), entry = try catalog().entry("slack")
        let slack = try #require(entry)
        #expect(ServiceTarget.service(slack).asked([:], has: list) == .connect(catalog: "slack", origin: nil, had: ["c1"]))
        #expect(ServiceTarget.address.asked(["url": " https://MCP.example.com:443/mcp?k=1 "], has: nil) == .connect(catalog: nil, origin: "https://mcp.example.com", had: nil))
        #expect(try ServiceTarget.again(one(), nil).asked([:], has: list) == .again("c1", since: 5))
    }
}

@Suite struct ConnectionStatusTests {
    @Test func ofANewerServerWithAWordThisAppHasNotMetKeepsTheRestOfTheList() throws {
        let list = try answer([row(["state": .string("paused")]), row(["id": .string("c2"), "auth": .string("passkey")]), row(["id": .string("c3")])]).decode(Connections.self).list
        #expect(list.map(\.id) == ["c1", "c2", "c3"] && list.map(\.state) == [.unknown, .ready, .ready] && list.map(\.auth) == [.oauth, .unknown, .oauth])
        #expect(list.map(\.status) == [.unknown, .ready, .ready])
        // How to sign in to it isn't known here, so that is not offered, nor said to be what it needs.
        #expect(list.map(\.reconnects) == [true, false, true] && list.map(\.checks) == [true, true, true])
        for state in ["signin", "unreadable"] { #expect(try one(["auth": .string("passkey"), "state": .string(state)]).status == .unknown) }
    }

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
        #expect(oauth.fields().isEmpty && ServiceTarget.address.fields().isEmpty && ServiceTarget.address.fields(["auth": "none"]).isEmpty)
        // Connected by its address, its field has no words of its own.
        #expect(token.fields() == [ServiceField(id: "token", secret: true)])
        let services = try catalog().services
        let many = try #require(services.first { s in s.fields.count > 1 && s.fields.contains { $0.id == "token" } })
        #expect(ServiceTarget.again(try one(["auth": .string("token")]), many).fields().map(\.id) == ["token"])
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
        // What is opened is the very address read here, and the place shown is where a browser goes with it.
        for (page, host, port) in [("https://linear.app/oauth?x=1", "linear.app", nil), ("https://auth.example.com:8443", "auth.example.com:8443", 8443), ("HTTPS://Linear.App/#@evil.example", "linear.app", nil)] as [(String, String, Int?)] {
            let safe = SignInPage(page)
            #expect(safe?.host == host && safe?.url.absoluteString == page)
            #expect(safe?.url.port == port && safe?.url.host()?.lowercased() == host.split(separator: ":").first.map(String.init))
        }
        for bad in [
            "http://linear.app/oauth", "https://linear.app@evil.example/", "https://a:b@evil.example/", "https://evil.example\\@linear.app/", "javascript:alert(1)",
            "intent://x#Intent;end", "https://", "https:///x", "https://linear.app /x", "https://linear.app/\nx", "https://linear.app/x\n", "",
        ] { #expect(SignInPage(bad) == nil, "\(bad)") }
    }
}

@Suite struct ServiceFormTests {
    private let at = Date(timeIntervalSince1970: 1_000)
    private let page = ConnectOutcome.page("https://linear.app/oauth?client_id=x&state=st-1&scope=a", signIn: "s9")
    private func filled() -> ServiceForm {
        var form = ServiceForm(.address)
        form.typed = ["token": "key", Typed.appSecret: "other key"]
        return form
    }

    @Test func hidesEveryKeyAsItIsTypedAndNothingElse() throws {
        let c = try catalog(), token = try one(["auth": .string("token")])
        let all = c.services.flatMap { ServiceTarget.service($0).fields() + ServiceTarget.again(token, $0).fields() }
            + ServiceTarget.address.fields(["auth": "token"]) + OwnAppGuide.fields(nil) + OwnAppGuide.fields(c.guide("slack", callback: ""))
        #expect(all.contains { $0.id == Typed.appSecret } && ServiceTarget.address.fields(["auth": "token"]).map(\.id) == ["token"])
        for f in all { #expect(f.secret == ["token", Typed.appSecret].contains(f.id), "\(f.id)") }
    }

    @Test func letsGoOfEveryKeyOnceItWentUp() {
        for out in [ConnectOutcome.connected, page] {
            var form = filled()
            form.answered(out, now: at)
            #expect(form.typed.isEmpty && !"\(form)".contains("key"))
        }
    }

    @Test func asksForTheCompanysOwnAppWhenTheServerDoes() throws {
        var form = filled()
        form.answered(.needsApp, now: at)
        #expect(form.asksApp && !form.missingApp && form.typed == filled().typed)
        form.answered(.needsApp, now: at)
        #expect(form.missingApp)
        let entry = try catalog().entry("slack")
        let slack = try #require(entry)
        #expect(ServiceForm(.service(slack)).asksApp)
        // Connecting again asks for it only when it is refused.
        #expect(try !ServiceForm(.again(one(), slack)).asksApp)
    }

    @Test func waitsOnlyForItsOwnSignInAndForAsLongAsTheServerKeepsIt() throws {
        var form = filled()
        form.answered(page, now: at)
        let waited = try #require(form.waited)
        let later = at.addingTimeInterval(600), mine = RefusedSignIn(state: "st-1", why: "No.")
        #expect(waited.wait(now: later.addingTimeInterval(-1), signedIn: [], turnedDown: [], refused: nil) == .waiting)
        #expect(waited.wait(now: at, signedIn: ["s1", "other"], turnedDown: [], refused: nil) == .waiting)
        #expect(waited.wait(now: at, signedIn: ["s1", "s9"], turnedDown: [], refused: nil) == .connected)
        #expect(waited.wait(now: at, signedIn: [], turnedDown: [], refused: RefusedSignIn(state: "st-2", why: "No.")) == .waiting)
        #expect(waited.wait(now: at, signedIn: [], turnedDown: [], refused: mine) == .over("No."))
        #expect(waited.wait(now: later, signedIn: [], turnedDown: [], refused: nil) == .over(nil))
        // Refused at the service's page: the server says which, and only this one ends. What it said here says more.
        #expect(waited.wait(now: at, signedIn: [], turnedDown: ["s1", "other"], refused: nil) == .waiting)
        #expect(waited.wait(now: at, signedIn: [], turnedDown: ["s1", "s9"], refused: nil) == .refused)
        #expect(waited.wait(now: later, signedIn: [], turnedDown: ["s9"], refused: nil) == .refused)
        #expect(waited.wait(now: at, signedIn: [], turnedDown: ["s9"], refused: mine) == .over("No."))
        // The server's word that it connected is worth more than either.
        #expect(waited.wait(now: later, signedIn: ["s9"], turnedDown: ["s9"], refused: mine) == .connected)
        // A page that names no state is nobody's refusal.
        var bare = filled()
        bare.answered(.page("https://linear.app/oauth", signIn: "s9"), now: at)
        #expect(bare.waited?.wait(now: at, signedIn: [], turnedDown: [], refused: RefusedSignIn(state: "", why: "No.")) == .waiting)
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
        for (status, body) in [(200, "{}"), (200, "<html>"), (502, "{}"), (302, #"{"name":"x"}"#)] { #expect(SignInEnd(status: status, body: Data(body.utf8)) == .inDoubt) }
    }

    /// The key works no more: nothing was connected, whatever the page that says so.
    @Test func isSaidToBeOfNobodyWhenTheKeyWorksNoMore() {
        for body in ["", "<h2>", #"{"name":"Linear"}"#] { #expect(SignInEnd(status: 401, body: Data(body.utf8)) == .signedOut) }
    }

    @Test func refusedTwiceIsSaidOnceTheFirstNoIsTheOneThatSaysWhy() {
        let first = RefusedSignIn(state: "s1", why: "It said no.", after: nil)
        #expect(first == RefusedSignIn(state: "s1", why: "It said no."))
        #expect(RefusedSignIn(state: "s1", why: "Unknown or used.", after: first) == first)
        #expect(RefusedSignIn(state: "s2", why: "Too late.", after: first) == RefusedSignIn(state: "s2", why: "Too late."))
    }

    @Test func opensAnotherServerOnlyWhenASignInIsUnderWayThere() throws {
        let back = try #require(SignInReturn(good))
        let home = try #require(URL(string: "https://ana.example.com")), elsewhere = try #require(URL(string: "https://bia.example.com"))
        typealias Candidate = SignInReturn.Candidate
        let ana = Candidate(id: "ana", origin: home, key: true), twin = Candidate(id: "twin", origin: home, key: true), bia = Candidate(id: "bia", origin: elsewhere, key: true)
        func go(_ servers: [Candidate], _ open: String?, _ underWay: String...) -> SignInReturn.Place { back.place(among: servers, open: open) { underWay.contains($0) } }
        #expect(go([bia, ana], "bia", "ana") == .server("ana"))
        #expect(go([bia, ana], "bia") == .notStarted && go([bia, ana], "bia", "bia") == .notStarted && go([bia, ana], nil) == .notStarted)
        // Nothing changes on the screen for the one already open, and the server says how it ends.
        #expect(go([bia, ana], "ana") == .server("ana"))
        // Two accounts of one server: the one that started it.
        #expect(go([ana, twin], "ana", "twin") == .server("twin") && go([ana, twin], "twin") == .server("twin"))
        #expect(go([bia], "bia", "bia") == .notHere && go([Candidate(id: "ana", origin: home, key: false)], "ana", "ana") == .notHere)
    }

    @Test func isWaitedForAsLongAsTheServerKeepsASignInAlsoAfterTheAppWasClosed() throws {
        let at = Date(timeIntervalSince1970: 1_000)
        func after(_ seconds: TimeInterval) -> Date { at.addingTimeInterval(seconds) }
        var begun = SignInsUnderWay()
        begun.begin("ana", now: at)
        begun.begin("bia", now: after(60))
        let read = SignInsUnderWay(kept: begun.kept)
        for kept in [begun, read] {
            #expect(kept.has("ana", now: after(599)) && !kept.has("ana", now: after(600)))
            #expect(kept.has("bia", now: after(600)) && !kept.has("other", now: at))
        }
        // The ones that passed are let go, and a clock set back holds none for longer.
        #expect(!begun.has("ana", now: after(-60)))
        begun.begin("other", now: after(600))
        #expect(begun.kept.keys.sorted() == ["bia", "other"])
        for bad: [String: Any]? in [nil, [:], ["ana": "1"], ["ana": [1]]] { #expect(!SignInsUnderWay(kept: bad).has("ana", now: at)) }
    }

    @Test func hasItsLinkOpenedByThisAppAsTheSystemIsToldAtBuildTime() throws {
        let tucano = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../../Tucano/Info.plist")
        let info = try PropertyListSerialization.propertyList(from: Data(contentsOf: tucano), format: nil) as? [String: Any]
        let types = try #require(info?["CFBundleURLTypes"] as? [[String: Any]])
        let schemes = types.flatMap { $0["CFBundleURLSchemes"] as? [String] ?? [] }
        #expect(schemes.contains(try #require(URL(string: good)?.scheme)))
    }

    /// When a service's way back counts as used: here, only on the server. The system hands each tap over once and the
    /// app keeps none, so the same link tapped again is always tried again; the server takes a code once, and says so.
    /// `form`: what the form that waits for it says after the first tap.
    @Test func isTriedAgainEachTimeItIsTapped() throws {
        let at = Date(timeIntervalSince1970: 1_000), ana = try #require(URL(string: "https://ana.example.com"))
        func end(_ status: Int, _ body: String) -> SignInEnd { SignInEnd(status: status, body: Data(body.utf8)) }
        let cases: [(was: String, end: SignInEnd?, minutes: Double, form: WaitedSignIn.Wait)] = [
            ("arrived and not sent yet: the app was closed, or this phone had no such server", nil, 0, .waiting),
            ("sent, and the app was closed before an answer", nil, 0, .waiting),
            ("sent, and the network fell", .inDoubt, 0, .waiting),
            ("sent, and what is in front of the server answered", end(502, "<html>"), 0, .waiting),
            ("sent with a key that worked no more: the session ended meanwhile", end(401, ""), 0, .waiting),
            ("refused by the server", end(400, #"{"error":"Too late."}"#), 0, .over("Too late.")),
            ("finished", end(200, #"{"name":"Linear"}"#), 0, .connected),
            ("never answered, 9 minutes ago", nil, 9, .waiting),
            ("never answered, 10 minutes ago", nil, 10, .over(nil)),
        ]
        for c in cases {
            var form = ServiceForm(.address)
            form.answered(.page("https://linear.app/oauth?state=s1", signIn: "i1"), now: at)
            let waited = try #require(form.waited), now = at.addingTimeInterval(c.minutes * 60)
            func says(_ end: SignInEnd?, after refused: RefusedSignIn? = nil) -> (WaitedSignIn.Wait, RefusedSignIn?) {
                var refused = refused, signedIn: [String] = []
                if case .refused(let why)? = end { refused = RefusedSignIn(state: "s1", why: why) }
                if case .connected? = end { signedIn = ["i1"] }
                return (waited.wait(now: now, signedIn: signedIn, turnedDown: [], refused: refused), refused)
            }
            let first = try #require(SignInReturn(good)), (form1, refused) = says(c.end)
            #expect(form1 == c.form, "\(c.was)")
            // The second tap asks the very same of the server, and a yes to it ends the wait whatever the first one said.
            let again = try #require(SignInReturn(good))
            let asked = Link.finishing(again, at: ana, token: "p_key", language: "en")
            #expect(asked != nil && asked == Link.finishing(first, at: ana, token: "p_key", language: "en"), "\(c.was)")
            #expect(says(.connected("Linear"), after: refused).0 == .connected, "\(c.was)")
        }
    }

    @Test func isKeptWhileTheAppIsAtSomethingElse() {
        let pairing = "tucano://connect?url=https%3A%2F%2Fana.example.com&code=c"
        for link in [good, pairing] {
            #expect(LinkTurn(link, pairing: false, covered: false) == .now && LinkTurn(link, pairing: false, covered: true) == .after)
        }
        // During a pairing, one more code is let go: it would be refused as used.
        for covered in [false, true] {
            #expect(LinkTurn(good, pairing: true, covered: covered) == .after && LinkTurn(pairing, pairing: true, covered: covered) == .never)
        }
    }

    @Test func isFinishedOnThatServerAlone() throws {
        let back = try #require(SignInReturn(good))
        // Another server's: no request is made at all, so nothing here waits on a network.
        let other = try #require(URL(string: "https://other.example.com"))
        #expect(Link.finishing(back, at: other, token: "p_key", language: "pt-BR") == nil)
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
