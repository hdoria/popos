import Foundation
import Testing
@testable import TucanoCore

struct AiOptionsTests {
    /// The file the app carries. test/mobile-ai-catalog.test.ts, at the root, holds it to the server's list.
    private static let catalog: AiCatalog = {
        let file = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../../Tucano/Resources/ai-catalog.json").standardizedFileURL
        return (try? AiCatalog(Data(contentsOf: file))) ?? AiCatalog()
    }()
    private var catalog: AiCatalog { Self.catalog }

    private func options(_ json: String) throws -> AiOptions { try JSONDecoder().decode(AiOptions.self, from: Data(json.utf8)) }
    private func connected() throws -> AiOptions {
        try options(#"""
        {"providers": ["anthropic", "um-novo"],
         "accounts": [{"id": "c1", "name": "ChatGPT do time", "provider": "openai", "answers": "everyone", "mine": false, "state": "ready"}, {"name": "sem id"}],
         "default": {"provider": "anthropic", "model": "claude-sonnet-5-6"}}
        """#)
    }

    @Test func offersWhatIsConnectedHereTheSubscriptionsFirst() throws {
        let entries = try connected().entries(catalog, now: nil)
        #expect(entries[0] == AiEntry(value: nil, name: "Claude Sonnet 5.6"))
        #expect(entries[1] == AiEntry(value: AiChoice(provider: "openai", model: "gpt-6.2-sol", account: "c1"), name: "GPT-6.2 Sol", from: "ChatGPT do time"))
        // A subscription offers less than the key.
        #expect(entries.filter { $0.value?.account == "c1" }.count == 3)
        #expect(entries.filter { $0.value?.provider == "anthropic" && $0.from == "Anthropic" }.count == 4)
        // A provider this app doesn't know has no models to show.
        #expect(!entries.contains { $0.value?.provider == "um-novo" })
        #expect(Set(entries.map(\.id)).count == entries.count)
    }

    @Test func keepsWhatTheAgentUsesWhenNoLongerConnectedOrNewerThanThisApp() throws {
        let o = try connected()
        let gone = AiChoice(provider: "openai", model: "gpt-6-luna", account: "saiu")
        #expect(o.entries(catalog, now: gone)[1] == AiEntry(value: gone, name: "GPT-6 Luna", from: "OpenAI", gone: true))
        let newer = AiChoice(provider: "anthropic", model: "claude-do-futuro")
        #expect(o.entries(catalog, now: newer)[1] == AiEntry(value: newer, name: "claude-do-futuro", from: "Anthropic"))
        let listed = AiChoice(provider: "anthropic", model: "claude-opus-5-6")
        #expect(o.entries(catalog, now: listed).filter { $0.value == listed }.count == 1)
    }

    @Test func withNothingConnectedThereIsNothingToPickUnlessTheAgentHasAChoice() throws {
        #expect(!AiOptions().offers(nil))
        #expect(AiOptions().offers(AiChoice(provider: "openai", model: "gpt-6-luna")))
        #expect(try connected().offers(nil))
    }

    @Test func theThinkingAskedForIsWhatTheModelInUseTakes() throws {
        let o = try connected()
        #expect(o.efforts(catalog, now: nil) == ["low", "medium", "high"])
        #expect(o.efforts(catalog, now: AiChoice(provider: "moonshot", model: "kimi-k3")) == ["low", "high"])
        #expect(o.efforts(catalog, now: AiChoice(provider: "openai", model: "gpt-5.4-mini")).isEmpty)
        #expect(AiOptions().efforts(catalog, now: nil).isEmpty)
    }

    @Test func whyAnAgentGetsNoAnswerFromWhatItUsesOrAnswersOnlySome() throws {
        func account(_ id: String, _ answers: String, mine: Bool = false, state: String = "ready") -> String {
            #"{"id":"\#(id)","name":"\#(id)","provider":"openai","answers":"\#(answers)","mine":\#(mine),"state":"\#(state)"}"#
        }
        let accounts = [account("todos", "everyone"), account("meu", "owner", mine: true), account("dela", "owner"), account("suspenso", "nobody", mine: true),
                        account("fora", "everyone", state: "signed-out"), account("limite", "everyone", state: "limited")].joined(separator: ",")
        func from(_ standard: String?) throws -> AiOptions {
            let more = standard.map { #","default":{"provider":"openai","model":"gpt-6-luna","account":"\#($0)"}"# } ?? ""
            return try options(#"{"providers":["anthropic"],"accounts":[\#(accounts)]\#(more)}"#)
        }
        func uses(_ id: String) throws -> AiOptions.Note? { try from("todos").note(AiChoice(provider: "openai", model: "gpt-6-luna", account: id)) }
        #expect(try uses("todos") == nil)
        #expect(try uses("limite") == nil)
        #expect(try uses("meu") == .onlyYou("meu"))
        #expect(try uses("dela") == .onlyOne("dela"))
        #expect(try uses("suspenso") == .nobody("suspenso"))
        #expect(try uses("fora") == .signedOut("fora"))
        #expect(try uses("saiu") == .gone)
        #expect(try from("todos").note(AiChoice(provider: "anthropic", model: "claude-opus-5-6")) == nil)
        // The default is what counts for an agent with no choice of its own.
        #expect(try from("dela").note(nil) == .onlyOne("dela"))
        #expect(try from("todos").note(nil) == nil)
        #expect(try from(nil).note(nil) == .unset)
        #expect(AiOptions().note(nil) == nil)
    }

    @Test func anAnswerThatCannotBeReadOffersNothing() throws {
        for json in ["null", "[]", #"{"providers":3,"accounts":{},"default":"x"}"#] { #expect(try options(json) == AiOptions()) }
    }

    @Test func aModelIsCalledByItsNameAndByItsIdWhenUnknown() {
        #expect(catalog.name(of: "gpt-6.2-sol") == "GPT-6.2 Sol")
        #expect(catalog.name(of: "pi:algum-modelo") == "algum-modelo")
    }
}
