import Foundation
import Testing
@testable import TucanoCore

/// What each action sends, name and parameters: a change here has to be one the server takes (src/shared/rpc-shapes.ts).
/// The Android app sends the same ("what goes up", in its Store.test.ts).
struct ServerCallTests {
    /// The call as it goes up, to compare with one written whole.
    private func goes(_ call: ServerCall, _ method: String, _ params: String = "{}", _ at: SourceLocation = #_sourceLocation) throws {
        #expect(call.method == method, sourceLocation: at)
        #expect(try JSON.object(call.params) == JSONDecoder().decode(JSON.self, from: Data(params.utf8)), sourceLocation: at)
    }

    @Test func aMessageGoesToItsConversationAndToItsThread() throws {
        try goes(.sendMessage("Hi", to: "c", thread: nil), "sendMessage", #"{"conversationId":"c","text":"Hi"}"#)
        try goes(.sendMessage("Hi", to: "c", thread: "m1"), "sendMessage", #"{"conversationId":"c","text":"Hi","threadId":"m1"}"#)
        try goes(.olderMessages("c", before: 5, through: nil), "olderMessages", #"{"conversationId":"c","before":5}"#)
        try goes(.olderMessages("c", before: 5, through: "m1"), "olderMessages", #"{"conversationId":"c","before":5,"through":"m1"}"#)
        try goes(.markRead("c"), "markRead", #"{"conversationId":"c"}"#)
        try goes(.searchMessages("price"), "searchMessages", #"{"q":"price"}"#)
    }

    @MainActor @Test func oneThatWaitedGoesWithItsOwnIdAndItsFiles() throws {
        let draft = ChatDraft(text: "Read this") { _ in }
        draft.docs = [("d.pdf", Data([2]))]
        let item = PendingSend(draft, to: "c", thread: "m1")
        try goes(.sendMessage(item), "sendMessage", #"{"conversationId":"c","text":"Read this","threadId":"m1","clientId":"\#(item.id.uuidString)","files":[{"name":"d.pdf","data":"Ag=="}]}"#)
    }

    @Test func aChannelIsMadeRenamedGivenATopicAndAgentsAndDeleted() throws {
        try goes(.createChannel("sales"), "createChannel", #"{"name":"sales"}"#)
        try goes(.renameChannel("c", "deals"), "renameChannel", #"{"id":"c","name":"deals"}"#)
        try goes(.setTopic("c", "This week"), "setTopic", #"{"id":"c","topic":"This week"}"#)
        try goes(.setChannelMembers("c", ["a", "b"]), "setChannelMembers", #"{"id":"c","agentIds":["a","b"]}"#)
        try goes(.deleteConversation("c"), "deleteConversation", #"{"id":"c"}"#)
        try goes(.channelSummary("c"), "channelSummary", #"{"conversationId":"c"}"#)
    }

    @Test func aPersonSaysTheirNameAndLeavesOrIsRemoved() throws {
        try goes(.setMyName("Ana", about: nil), "setMyName", #"{"name":"Ana"}"#)
        try goes(.setMyName("Ana", about: ""), "setMyName", #"{"name":"Ana","about":""}"#)
        try goes(.leave, "leave")
        try goes(.removePerson("p"), "removePerson", #"{"id":"p"}"#)
        try goes(.openDm("a"), "openDm", #"{"agentId":"a"}"#)
    }

    /// The question goes as `id` when it is answered and as `messageId` when it is closed: the server reads each so.
    @Test func aQuestionIsAnsweredOrClosed() throws {
        let q = try JSONDecoder().decode(Question.self, from: Data(#"{"id":"m9","conversationId":"c","agentId":"a","text":"When?","at":1}"#.utf8))
        try goes(.answerQuestion(q, "Tomorrow"), "answerQuestion", #"{"id":"m9","text":"Tomorrow"}"#)
        try goes(.cancelQuestion(q), "cancelQuestion", #"{"messageId":"m9"}"#)
        let first = try JSONDecoder().decode(Answer.self, from: Data(#"{"chosen":[0]}"#.utf8))
        try goes(.answerDecision("m9", 1, first), "answerDecision", #"{"messageId":"m9","index":1,"answer":{"chosen":[0]}}"#)
        try goes(.answerDecision("m9", 1, nil), "answerDecision", #"{"messageId":"m9","index":1,"answer":null}"#)
        try goes(.submitDecisions("m9"), "submitDecisions", #"{"messageId":"m9"}"#)
    }

    @Test func aRoutineIsSavedRunFollowedAndRemoved() throws {
        try goes(.listRoutines, "listRoutines")
        try goes(.saveRoutine(["name": .string("Morning")]), "saveRoutine", #"{"routine":{"name":"Morning"}}"#)
        try goes(.runRoutine("r"), "runRoutine", #"{"id":"r"}"#)
        try goes(.watchRoutine("r", true), "watchRoutine", #"{"id":"r","on":true}"#)
        try goes(.removeRoutine("r"), "removeRoutine", #"{"id":"r"}"#)
        try goes(.checkTrigger(.object(["kind": .string("poll")])), "checkTrigger", #"{"trigger":{"kind":"poll"}}"#)
    }

    @Test func aPageOfTheWikiIsReadSavedAndBroughtBack() throws {
        try goes(.wiki, "wiki")
        try goes(.wikiPage("Hours"), "wikiPage", #"{"title":"Hours"}"#)
        try goes(.wikiSearch("open"), "wikiSearch", #"{"q":"open"}"#)
        try goes(.wikiSave("Hours", body: "New", kind: "fact", expectedHash: "h1"), "wikiSave", #"{"title":"Hours","body":"New","kind":"fact","expectedHash":"h1"}"#)
        try goes(.wikiSave("Hours", body: "New", kind: "", expectedHash: nil), "wikiSave", #"{"title":"Hours","body":"New"}"#)
        try goes(.wikiHistory("Hours"), "wikiHistory", #"{"title":"Hours"}"#)
        let page = try JSONDecoder().decode(WikiPage.self, from: Data(#"{"title":"Hours","hash":"h1"}"#.utf8))
        try goes(.wikiRemove(page), "wikiRemove", #"{"title":"Hours","expectedHash":"h1"}"#)
        let version = try JSONDecoder().decode(WikiVersion.self, from: Data(#"{"id":3,"at":1}"#.utf8))
        try goes(.wikiRestore(version, over: page), "wikiRestore", #"{"id":3,"expectedHash":"h1"}"#)
        try goes(.wikiRestore(version, over: nil), "wikiRestore", #"{"id":3,"expectedHash":""}"#)
    }

    @Test func aChangeOfTheWikiIsDecidedByItsId() throws {
        try goes(.wikiChanges("pending"), "wikiChanges", #"{"state":"pending"}"#)
        for (call, method) in [
            (ServerCall.wikiChange("w"), "wikiChange"), (.wikiApplyChange("w"), "wikiApplyChange"), (.wikiRefuseChange("w"), "wikiRefuseChange"),
            (.wikiUndoChange("w"), "wikiUndoChange"), (.wikiRedoChange("w"), "wikiRedoChange"),
        ] { try goes(call, method, #"{"id":"w"}"#) }
    }

    @Test func whatTheWikiIsMadeFromAndItsReview() throws {
        try goes(.wikiAddNote("Closed on Mondays", title: ""), "wikiAddNote", #"{"text":"Closed on Mondays"}"#)
        try goes(.wikiAddNote("Closed on Mondays", title: "Hours"), "wikiAddNote", #"{"text":"Closed on Mondays","title":"Hours"}"#)
        try goes(.wikiAddLink(" https://example.com "), "wikiAddLink", #"{"url":"https://example.com"}"#)
        try goes(.wikiAddFile("a.txt", Data("Hi".utf8)), "wikiAddFile", #"{"name":"a.txt","data":"SGk="}"#)
        try goes(.wikiSources, "wikiSources")
        try goes(.wikiSource("s"), "wikiSource", #"{"id":"s"}"#)
        try goes(.wikiIngestAgain("s"), "wikiIngestAgain", #"{"id":"s"}"#)
        try goes(.wikiReview, "wikiReview")
        try goes(.wikiRunReview, "wikiRunReview")
        try goes(.wikiDismissFinding("f"), "wikiDismissFinding", #"{"id":"f"}"#)
        try goes(.wikiSchema, "wikiSchema")
        try goes(.wikiSaveSchema("Rules"), "wikiSaveSchema", #"{"text":"Rules"}"#)
    }
}
