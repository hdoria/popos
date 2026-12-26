import Foundation
import Testing
@testable import TucanoCore

/// What the server says of the accounts agents answer through, and what may be done with each.
struct AiAccountsTests {
    private static let catalog: AiCatalog = {
        let file = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../../Tucano/Resources/ai-catalog.json").standardizedFileURL
        return (try? AiCatalog(Data(contentsOf: file))) ?? AiCatalog()
    }()

    private func json(_ s: String) throws -> JSON { try JSONDecoder().decode(JSON.self, from: Data(s.utf8)) }
    /// Ana's Claude, with these fields over its own.
    private func account(_ more: String = "{}") throws -> JSON {
        guard case .object(let base) = try json(#"{"id":"s1","provider":"anthropic","name":"Claude de Ana","state":"ready","mine":true,"owner":"Ana","answers":"owner","signingIn":false,"signedInAt":5,"agents":2}"#), case .object(let over) = try json(more) else { return .null }
        return .object(base.merging(over) { $1 })
    }
    private func here(account more: String = "{}", _ settings: String = "{}") throws -> AiHere {
        guard case .object(let over) = try json(settings) else { throw CocoaError(.coderInvalidValue) }
        let base: [String: JSON] = ["accounts": .array([try account(more)]), "connections": try json(#"[{"provider":"openai","source":"settings","state":"ready","last4":"ab12","checkedAt":7,"agents":1}]"#), "default": .null]
        return try AiHere(installation: .object(base.merging(over) { $1 }))
    }
    private func one(_ more: String = "{}") throws -> Subscription { try #require(try here(account: more).accounts.first) }

    @Test("is read whole") func whole() throws {
        let h = try here(#"{"default":{"provider":"anthropic","model":"claude-sonnet-5-6","account":"s1"},"serverModel":"gpt-6.2-sol"}"#)
        #expect(h.reach == .installation && h.serverModel == "gpt-6.2-sol")
        #expect(h.standard == AiChoice(provider: "anthropic", model: "claude-sonnet-5-6", account: "s1"))
        #expect(h.accounts.first?.provider == .anthropic && h.accounts.first?.until == nil && h.accounts.first?.agents == 2)
        #expect(h.keys.first?.last4 == "ab12" && h.keys.first?.source == .settings)
    }

    @Test("to who runs nothing is their own accounts, and no more") func own() throws {
        let h = try AiHere(own: .array([account()]))
        #expect(h.reach == .own && h.accounts.count == 1 && h.keys.isEmpty && h.standard == nil && h.serverModel == nil)
    }

    @Test("is refused without its lists: an empty one would say that nothing is connected") func lists() throws {
        for bad in ["null", "{}", #"{"accounts":[]}"#, #"{"connections":[]}"#, #"{"accounts":[],"connections":{}}"#, "[]"] {
            let answer = try json(bad)
            #expect(throws: (any Error).self, "\(bad)") { try AiHere(installation: answer) }
        }
        for bad in ["null", "{}", #"{"accounts":[]}"#] {
            let answer = try json(bad)
            #expect(throws: (any Error).self) { try AiHere(own: answer) }
        }
    }

    @Test("leaves out what a newer server has and this app cannot tell, and counts it, without losing the rest") func newer() throws {
        for newer in [#"{"state":"novo"}"#, #"{"answers":"amigos"}"#, #"{"provider":"outro"}"#, #"{"id":3}"#] {
            let h = try AiHere(own: .array([account(newer), account(#"{"id":"s2"}"#)]))
            #expect(h.accounts.map(\.id) == ["s2"] && h.leftOut == 1, "\(newer)")
        }
        let h = try here(#"{"connections":[{"provider":"gemini","source":"settings","state":"nova","agents":0}]}"#)
        #expect(h.keys.isEmpty && h.leftOut == 1 && h.accounts.count == 1)
        // Connected all the same: it isn't offered as one to connect.
        #expect(!h.keysLeft.contains("gemini"))
    }

    @Test("signing in comes first, then nobody, then its state") func status() throws {
        #expect(try one(#"{"signingIn":true,"state":"signed-out"}"#).status == .signingIn)
        #expect(try one(#"{"answers":"nobody","state":"signed-out"}"#).status == .paused)
        #expect(try one(#"{"state":"limited"}"#).status == .limited)
        #expect(try one(#"{"state":"signed-out"}"#).status == .signedOut)
        #expect(try one().status == .ready)
    }

    @Test("the hint says who can do something about it") func hints() throws {
        #expect(try one(#"{"answers":"nobody"}"#).hint(runs: true) == .nobody)
        #expect(try one(#"{"state":"signed-out"}"#).hint(runs: true) == .signIn)
        #expect(try one(#"{"state":"signed-out","mine":false}"#).hint(runs: true) == .onlyOwner)
        #expect(try one(#"{"state":"signed-out"}"#).hint(runs: false) == .onlyAdmin)
        #expect(try one(#"{"state":"limited"}"#).hint(runs: true) == .limited(until: nil))
        #expect(try one(#"{"state":"limited","until":9}"#).hint(runs: true) == .limited(until: 9))
        #expect(try one().hint(runs: true) == nil)
    }

    @Test("only its person signs in again, and only while they run the installation") func again() throws {
        #expect(try one(#"{"state":"signed-out"}"#).signsInAgain(runs: true))
        #expect(try !one(#"{"state":"signed-out"}"#).signsInAgain(runs: false))
        #expect(try !one(#"{"state":"signed-out","mine":false}"#).signsInAgain(runs: true))
        #expect(try !one().signsInAgain(runs: true))
    }

    @Test("whom it answers is a choice only for who may make it") func audience() throws {
        #expect(try one().audience(runs: true) == .pick)
        #expect(try one().audience(runs: false) == .fixed)
        #expect(try one(#"{"mine":false}"#).audience(runs: true) == .fixed)
        #expect(try one(#"{"mine":false,"answers":"everyone"}"#).audience(runs: true) == .pick)
        #expect(try one(#"{"answers":"everyone"}"#).audience(runs: false) == .pick)
        #expect(try one(#"{"answers":"nobody"}"#).audience(runs: true) == .hidden)
    }

    @Test("the use of a window that renewed says nothing") func usage() throws {
        let a = try one(#"{"usage":{"fiveHour":{"utilization":0.426,"resetsAt":100},"sevenDay":{"utilization":0.9,"resetsAt":50}}}"#)
        #expect(a.usage(at: 60) == [Subscription.Usage(window: .session, percent: 43, resetsAt: 100)])
        #expect(a.usage(at: 20).map(\.window) == [.session, .week])
        #expect(try one().usage(at: 20).isEmpty)
    }

    @Test("a company account is Claude on a team or enterprise plan") func company() {
        #expect(PlanProvider.anthropic.ofCompany("team") && PlanProvider.anthropic.ofCompany("enterprise"))
        #expect(!PlanProvider.anthropic.ofCompany("max") && !PlanProvider.openai.ofCompany("team") && !PlanProvider.anthropic.ofCompany(nil))
    }

    @Test("a new account takes the first free name, within what the server accepts") func names() {
        #expect(automaticNames("Claude de Ana").prefix(3) == ["Claude de Ana", "Claude de Ana 2", "Claude de Ana 3"])
        #expect(automaticNames("Claude de Ana").count == 9)
        #expect(automaticNames(String(repeating: "x", count: 60)).allSatisfy { $0.count <= 40 })
    }

    @Test("a provider already connected is not offered again, and one with no key never is") func keys() throws {
        let left = try here().keysLeft
        #expect(left.contains("gemini") && !left.contains("openai") && !left.contains("xai"))
        #expect(try here(#"{"serverModel":"gpt-6.2-sol"}"#).leavesServerKey("openai"))
        #expect(try !here().leavesServerKey("openai"))
        #expect(try !here(#"{"serverModel":"gpt-6.2-sol"}"#).leavesServerKey("anthropic"))
    }

    @Test("the picker has what is connected, and the server's model only when there is one") func picks() throws {
        let picks = try here().defaultPicks(Self.catalog)
        #expect(picks.allSatisfy { $0.value != nil } && picks.first?.value?.account == "s1")
        #expect(picks.contains { $0.value?.provider == "openai" && $0.value?.account == nil })
        #expect(try here(#"{"serverModel":"gpt-6.2-sol"}"#).defaultPicks(Self.catalog).first?.value == nil)
        #expect(try !here(account: #"{"signedInAt":null}"#).defaultPicks(Self.catalog).contains { $0.value?.account == "s1" })
    }

    @Test("what is wrong with the default is said") func note() throws {
        func through(_ more: String) throws -> AiHere.DefaultNote? { try here(account: more, #"{"default":{"provider":"anthropic","model":"claude-sonnet-5-6","account":"s1"}}"#).defaultNote }
        #expect(try here().defaultNote == .missing)
        #expect(try here(#"{"serverModel":"gpt-6.2-sol"}"#).defaultNote == nil)
        #expect(try here(#"{"serverModel":"gpt-6.2-sol","connections":[]}"#).defaultNote == .keyStopped)
        #expect(try here(#"{"default":{"provider":"gemini","model":"x"}}"#).defaultNote == .keyStopped)
        #expect(try through(#"{"state":"signed-out"}"#) == .stopped)
        #expect(try through(#"{"state":"signed-out","mine":false}"#) == .stoppedOther("Ana"))
        #expect(try through(#"{"id":"gone"}"#) == .stopped)
        #expect(try through(#"{"answers":"nobody"}"#) == .nobody("Ana"))
        #expect(try through("{}") == .onlyYou)
        #expect(try through(#"{"mine":false}"#) == .onlyOne("Ana"))
        #expect(try through(#"{"answers":"everyone"}"#) == nil)
    }
}
