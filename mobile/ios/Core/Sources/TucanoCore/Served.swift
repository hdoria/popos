/// The methods the server answers, as its snapshot lists them (`postgres.methods`). The apps offer
/// only what is in it, as the web page does (src/renderer/src/served.ts). An older server, or the
/// Tucano of a computer at home, sends no list: it answers everything but `listedOnly`.
public struct Served: Equatable, Sendable {
    public let methods: Set<String>?

    public init(_ methods: Set<String>? = nil) { self.methods = methods }

    /// What the snapshot's `postgres` says. There with no list that can be read, nothing is answered.
    init(_ postgres: JSON) {
        guard case .object(let o) = postgres, case .array(let list)? = o["methods"] else { methods = []; return }
        methods = Set(list.compactMap { if case .string(let name) = $0 { name } else { nil } })
    }

    /// The same from the whole snapshot, as it came down.
    init(snapshot: JSON?) {
        guard case .object(let o)? = snapshot, let postgres = o["postgres"], postgres != .null else { self.init(); return }
        self.init(postgres)
    }

    /// Every one of them is answered.
    public func all(_ need: [String]) -> Bool { methods?.isSuperset(of: need) ?? Self.listedOnly.isDisjoint(with: need) }

    /// The person silenced this conversation, and that does something here. Where the server takes no push, it sends no
    /// notice to silence, and the way to undo it isn't there: nothing shows it. The choice is kept for one that does.
    public func silences(_ conversationId: String, muted: [String]) -> Bool { all(["setPush"]) && muted.contains(conversationId) }

    /// The areas that go whole when the server lacks them, each by the method the web page asks about (stillThere, in store.ts).
    public enum Area: String, Sendable { case memory = "addMemory", routines = "listRoutines", skills = "saveSkill", wiki }

    /// The area is there. Without a list it is: that Tucano has the four, and sends its routines with the snapshot.
    public func has(_ area: Area) -> Bool { methods?.contains(area.rawValue) ?? true }

    /// What only a server on PostgreSQL answers (forkOnly and forkOptional in the root's test/fixtures/tucano-rpc.json, which
    /// the Android app's Methods.test.ts compares). Such a server always sends its list, so one without a list answers none.
    private static let listedOnly: Set<String> = [
        "addRunner", "agentComputers", "agentMemories", "agentReplies", "agentsWithComputer", "aiAccountSignIn",
        "aiOptions", "aiSettings", "arrival", "askMyEmail", "cancelAgentReply", "cancelAiAccount",
        "channelSummary", "checkAiProvider", "checkConnection", "checkRunner", "companySignIn", "confirmMyEmail",
        "connectAiAccount", "connectAiProvider", "connectCompanySignIn", "connectService", "connectionTools",
        "connections", "continueAgentReply", "createAgent", "declineCall", "deleteRole", "deleteTeam",
        "disconnectCompanySignIn", "docAddVersion", "draftAgent", "editAgentMemory", "effectiveAccess",
        "endArrival", "exportAgents", "finishAiAccount", "firstSetup", "importAgentFile", "invitePerson",
        "joinCall", "leaveCall", "linkCompanyAccount", "listRoutines", "listSkills", "moveTeamCard", "myAccess",
        "myAiAccounts", "myCompanyAccount", "myEmail", "openInvites", "pauseAgents", "peopleAndRoles",
        "previewAgentFile", "putOffFirstSetup", "react", "reactivatePerson", "readNotices", "reconnectService",
        "releaseAgent", "removeAgentMemory", "removeAiAccount", "removeAiProvider", "removeConnection",
        "removeRunner", "removeTeamCard", "removeTeamCardComment", "renameAiAccount", "renameConnection",
        "retryAgentReply", "routineRuns", "routineSources", "saveRole", "saveTeam", "saveTeamCard",
        "saveTeamCardComment",
        "setAiAccountAudience", "setAiDefault", "setAiLimit", "setChannelAnswers", "setComputerAccess",
        "setConnectionAccess", "setDestinations", "setMemberPermissions", "setMyFold", "setMyLanguage",
        "setMySkin", "setMyTheme", "setMyTyping", "setPersonRoles", "setTeamColumns", "setTeamGrants",
        "setTeamManagers", "setTeamPeople", "setWebPush", "setWorkspacePicture", "signInAiAccount", "startCall",
        "suspendPerson", "teamBoard", "teamBoards", "teamLosses", "teams", "unlinkCompanyAccount", "updateAgent",
        "webPush",
    ]
}
