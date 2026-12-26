import { type JSON, arr, obj, str } from './Models'

/**
 * What only a server on PostgreSQL answers (forkOnly and forkOptional in the root's test/fixtures/tucano-rpc.json, which
 * Methods.test.ts compares). Such a server always sends its list, so one without a list answers none of these.
 */
const LISTED_ONLY: ReadonlySet<string> = new Set([
  'addRunner', 'agentComputers', 'agentMemories', 'agentReplies', 'agentsWithComputer', 'aiAccountSignIn',
  'aiOptions', 'aiSettings', 'arrival', 'askMyEmail', 'cancelAgentReply', 'cancelAiAccount', 'channelSummary',
  'checkAiProvider', 'checkConnection', 'checkRunner', 'companySignIn', 'confirmMyEmail', 'connectAiAccount',
  'connectAiProvider', 'connectCompanySignIn', 'connectService', 'connectionTools', 'connections',
  'continueAgentReply', 'createAgent', 'declineCall', 'deleteRole', 'deleteTeam', 'disconnectCompanySignIn',
  'docAddVersion', 'draftAgent', 'editAgentMemory', 'effectiveAccess', 'endArrival', 'exportAgents',
  'finishAiAccount', 'firstSetup', 'importAgentFile', 'invitePerson', 'joinCall', 'leaveCall',
  'linkCompanyAccount', 'listRoutines', 'listSkills', 'moveTeamCard', 'myAccess', 'myAiAccounts',
  'myCompanyAccount', 'myEmail', 'openInvites', 'pauseAgents', 'peopleAndRoles', 'previewAgentFile',
  'putOffFirstSetup', 'react', 'reactivatePerson', 'readNotices', 'reconnectService', 'releaseAgent',
  'removeAgentMemory', 'removeAiAccount', 'removeAiProvider', 'removeConnection', 'removeRunner', 'removeTeamCard',
  'removeTeamCardComment', 'renameAiAccount', 'renameConnection', 'retryAgentReply', 'routineRuns',
  'routineSources', 'saveRole',
  'saveTeam', 'saveTeamCard', 'saveTeamCardComment', 'setAiAccountAudience', 'setAiDefault', 'setAiLimit',
  'setChannelAnswers', 'setComputerAccess', 'setConnectionAccess', 'setDestinations', 'setMemberPermissions',
  'setMyFold', 'setMyLanguage', 'setMySkin', 'setMyTheme', 'setMyTyping', 'setPersonRoles', 'setTeamColumns',
  'setTeamGrants', 'setTeamManagers', 'setTeamPeople', 'setWebPush', 'setWorkspacePicture', 'signInAiAccount',
  'startCall', 'suspendPerson', 'teamBoard', 'teamBoards', 'teamLosses', 'teams', 'unlinkCompanyAccount',
  'updateAgent', 'webPush',
])

/** The areas that go whole when the server lacks them, each by the method the web page asks about (stillThere, in store.ts). */
const AREAS = { memory: 'addMemory', routines: 'listRoutines', skills: 'saveSkill', wiki: 'wiki' } as const
export type Area = keyof typeof AREAS

/**
 * The methods the server answers, as its snapshot lists them (`postgres.methods`). The apps offer
 * only what is in it, as the web page does (src/renderer/src/served.ts). An older server, or the
 * Tucano of a computer at home, sends no list: it answers everything but LISTED_ONLY.
 */
export class Served {
  constructor(readonly methods: ReadonlySet<string> | null = null) {}

  /** What the snapshot's `postgres` says. There with no list that can be read, nothing is answered. */
  static decode(postgres: JSON): Served {
    const list = arr(obj(postgres)?.methods) ?? []
    return new Served(new Set(list.map(str).filter((name) => name !== undefined)))
  }

  /** The same from the whole snapshot, as it came down. */
  static of(snapshot: JSON | null): Served {
    const postgres = obj(snapshot)?.postgres ?? null
    return postgres === null ? new Served() : Served.decode(postgres)
  }

  /** Every one of them is answered. */
  all(...need: string[]): boolean {
    return need.every((name) => (this.methods === null ? !LISTED_ONLY.has(name) : this.methods.has(name)))
  }

  /** The area is there. Without a list it is: that Tucano has the four, and sends its routines with the snapshot. */
  has(area: Area): boolean {
    return this.methods === null || this.methods.has(AREAS[area])
  }

  /**
   * The person silenced this conversation, and that does something here. Where the server takes no push, it sends no
   * notice to silence, and the way to undo it isn't there: nothing shows it. The choice is kept for one that does.
   */
  silences(conversationId: string, muted: readonly string[]): boolean {
    return this.all('setPush') && muted.includes(conversationId)
  }
}
