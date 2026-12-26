import Foundation
import Testing
@testable import TucanoCore

struct AgentAccessTests {
    private func access(_ json: String) throws -> AgentAccess { try JSONDecoder().decode(Snapshot.self, from: Data(json.utf8)).agentAccess }

    @Test func theServerSaysWhoManagesAgents() throws {
        #expect(try access(#"{"postgres":{"agents":{"service":"available","manage":true}}}"#) == AgentAccess(manage: true, answers: true))
        #expect(try access(#"{"postgres":{"agents":{"service":"unavailable","manage":true}}}"#) == AgentAccess(manage: true, answers: false))
    }

    @Test func unsaidNothingIsOffered() throws {
        for json in ["{}", #"{"postgres":{}}"#, #"{"postgres":{"agents":3}}"#, #"{"postgres":{"agents":{"manage":"true"}}}"#] { #expect(try access(json) == AgentAccess()) }
    }

    @Test func itChangesWhileTheAppIsOpen() throws {
        let json = try JSONDecoder().decode(JSON.self, from: Data(#"{"type":"agent_access","access":{"service":"available","manage":true}}"#.utf8))
        guard case .agentAccess(let access)? = Event.decode(json) else { Issue.record("not read as agent access"); return }
        #expect(access == AgentAccess(manage: true, answers: true))
    }

    @Test func whatAgentsMayAnswerThroughChangesWhileTheAppIsOpen() throws {
        guard case .ai? = Event.decode(.object(["type": .string("ai")])) else { Issue.record("not read as a change of what is connected"); return }
    }

    @Test func anAgentIsEditedBroughtBackOrLeftAlone() throws {
        func offered(_ more: String, _ access: AgentAccess = AgentAccess(manage: true)) throws -> AgentAccess.Change? {
            access.offers(try JSONDecoder().decode(Agent.self, from: Data(#"{"id":"a"\#(more)}"#.utf8)))
        }
        #expect(try offered("") == .edit)
        #expect(try offered(#","archived":true"#) == .restore)
        #expect(try offered(#","archived":true,"deleted":true"#) == nil)
        #expect(try offered(#","kind":"tuca""#) == nil)
        #expect(try offered("", AgentAccess()) == nil)
        #expect(try offered(#","archived":true"#, AgentAccess()) == nil)
    }

    @Test func aNewAgentStartsInTestOnlyWithSomeoneToKeepItFrom() throws {
        func person(_ json: String) throws -> Person { try JSONDecoder().decode(Person.self, from: Data(json.utf8)) }
        let me = try person(#"{"id":"me","role":"member"}"#), other = try person(#"{"id":"ana","role":"member"}"#)
        let picked = try person(#"{"id":"me","role":"member","access":{"mode":"picked"}}"#)
        let access = AgentAccess(manage: true)
        #expect(access.testsFirst(me, among: [me, other]))
        #expect(!access.testsFirst(me, among: [me]))
        // The first of all is for whoever is here already.
        #expect(!access.testsFirst(me, among: [me, other], first: true))
        // It would not see the others of its own, so it could show them to no one.
        #expect(!access.testsFirst(picked, among: [picked, other]))
        #expect(!access.testsFirst(nil, among: [me, other]))
        #expect(!AgentAccess().testsFirst(me, among: [me, other]))
    }

    @Test func thePauseIsWhatStopsTheAgentsOnlyWhereAnAIServiceAnswers() {
        let here = AgentAccess(answers: true), out = AgentAccess(manage: true)
        #expect(here.saysPaused(true) && !here.saysPaused(false))
        #expect(!out.saysPaused(true) && !out.saysPaused(false))
    }

    @Test func onlyWhoManagesAgentsGivesOneInTestToTheTeam() throws {
        func releases(_ more: String, _ access: AgentAccess = AgentAccess(manage: true)) throws -> Bool {
            access.releases(try JSONDecoder().decode(Agent.self, from: Data(#"{"id":"a"\#(more)}"#.utf8)))
        }
        #expect(try releases(#","testing":true"#))
        #expect(try !releases(""))
        #expect(try !releases(#","testing":true,"archived":true"#))
        #expect(try !releases(#","testing":true"#, AgentAccess()))
    }
}
