// What the app's screens say about the product (docs/branding.md): every message that names it takes
// the brand's name (L()'s `product`), in Portuguese and English. The ones below keep "Tucano" on
// purpose, and only these: the upstream's own services and people, and names that are technical.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { argumentsOf, parseMessage } from '../src/shared/icu'
import { catalogs, inLang, L, setProductName } from '../src/shared/lang'
import { PRODUCT } from '../src/shared/product'

const KEPT: Record<string, string[]> = {
  // tucano.sh: the account, its list of installs, the paid cloud and its checkout
  'the upstream account and cloud': [
    'ui.account.optionalWithItYouPublish', 'ui.account.signingInPutsThisTucanoIn', 'ui.account.thisTucanoIsInYourAccount', 'ui.account.thisTucanoIsntInThisAccount',
    'ui.account.thisTucanoLeavesYourAccount', 'ui.account.thisTucanoLeavesYourAccount2', 'ui.account.tucanoAccount', 'ui.account.tucanoWorksTheSameWithout',
    'ui.account.youSignInForYourselfThis', 'ui.account.youSignOutOfTheAccountOn', 'ui.account.youSignedInForYourselfThis', 'ui.account.yourTucanos',
    'ui.settingsStructure.tucanoAccount', 'ui.settingsStructure.yourTucanos', 'ui.intro.meetTucanoPro', 'ui.intro.onTucanosCloud', 'ui.intro.afterPayingTheLinkToYour',
    'ui.intro.alreadySubscribedFromThe', 'ui.intro.joinTheListThereWhenYour', 'ui.intro.lotsOfPeopleKeepTheirTucano', 'ui.intro.paymentHappensOnTheSiteThrough',
    'ui.pages.exportAgentsConversations', 'ui.pages.occasionallyShowsASidebar'
  ],
  // The Store's official items and authors are the upstream's
  'the upstream store': [
    'ui.store.community.intro', 'ui.store.community.signInToYourTucanoAccount', 'ui.store.community.signInToYourTucanoAccount2', 'ui.store.community.toPublishInTheStoreSignIn',
    'ui.store.home.readyMadeAgentsAndTeamsMade', 'ui.store.item.agentMadeByTucano', 'ui.store.item.titleOfficialTucanoTeam', 'ui.store.publish.onlyStoreReviewersSeeThis', 'ui.store.publish.publishAsAnOfficialTucano'
  ],
  // Feedback and usage data go to the people who make Tucano, who wrote these in their own voice
  'the upstream people': [
    'ui.feedback.feedbackForThePeopleWhoMake', 'ui.feedback.itGoesStraightToThePeople', 'ui.pages.talkToThePeopleWhoMakeTucano', 'ui.settingsStructure.helpImproveTucano',
    'ui.intro.helpImproveTucano', 'ui.leve.leveSettings.helpImproveTucano', 'ui.usageSetting.helpImproveTucano', 'ui.usageSetting.todayWeBarelyKnowHowTucano',
    'ui.usageSetting.willYouHelpUsImproveTucano', 'ui.intro.everythingChannelsApprovals'
  ],
  // Names other systems show: the GitHub App, the iPhone app, the system's permission and firewall
  // entries, the skill's command, the link scheme, the wiki's file suffix
  'technical names': [
    'ui.gitHubSignIn.signedInTheRepositoriesAre', 'ui.gitHubSignIn.waitingForYouToAllowTucano', 'ui.homePhone.openTheTucanoAppTapTheQr', 'ui.homePhone.useTucanoOnYourIphoneWith',
    'ui.people.onTheIphoneOpenTheCamera', 'ui.people.openInTheTucanoApp', 'ui.people.openingInTheTucanoAppIfIt', 'ui.people.tapOpenInTucanoAndConfirm', 'ui.people.useTucanoOnAnIphoneWithYour',
    'ui.apps.accessibilityPermissionIs', 'ui.conversation.microphoneIsBlockedAllow', 'ui.conversation.microphoneIsBlockedAllow2', 'ui.homePhone.ifTheMacAsksWhetherTucano',
    'ui.homePhone.ifWindowsAsksWhetherTucano', 'ui.pages.notificationSentIfItDidNot', 'ui.pages.notificationSentIfItDidNot2', 'ui.pages.experimentalTheSkillThat',
    'ui.pages.iDownloadedSkillMdInGrok', 'ui.pages.openbotServerSettingsTransfer', 'shared.servers.thatsNotATucanoConnection', 'ui.wiki.addLocalPagesWithoutOverwriting',
    'ui.wiki.tucanosKeyCanOnlyReadThis'
  ],
  // The desktop app's own updates, named as the releases are
  'desktop updates': [
    'ui.update.downloadingTucanoNextPercent', 'ui.update.noInternetConnectionTucano', 'ui.update.tucanoLooksForNewVersions', 'ui.update.tucanoNextIsReady',
    'ui.update.tucanoNextIsReadyRestart', 'ui.update.whatsNewInTucanoVersion', 'ui.leve.newVersion.tucanoNextIsReady'
  ]
}
const kept = new Set(Object.values(KEPT).flat())
const { en, pt } = catalogs() as Record<string, Record<string, string>>

describe("the screens' messages", () => {
  afterEach(() => setProductName(PRODUCT.displayName))

  it('name the product only through {product}, but for the upstream and technical names kept on purpose', () => {
    // Include core errors shown directly to people. Some other core messages are instructions for agents.
    const visible = /^(ui|shared|server|core\.(people|policyPeople|agentImport|computer|connectors|restore|nodeLink|nodeServer|team|zip))\./
    const stray = Object.keys(en!).filter((id) => visible.test(id) && !kept.has(id) && [en![id], pt![id]].some((t) => /\bTucano(?!s\b)(?! Pro\b)(?! Agents\b)/.test(t ?? '') && !/(Tucano’s version|versão do Tucano)/.test(t ?? '')))
    expect(stray).toEqual([])
    for (const id of kept) expect(en![id], id).toMatch(/Tucano/)
  })

  it('say the brand in Portuguese and English: People, the opening, errors and the invite text', () => {
    setProductName('Acme Works')
    const ids = ['ui.people.peopleInThisTucano', 'ui.people.whoHasAccessToThisTucano', 'ui.intro.howDoYouWantToUseTucano', 'ui.rpc.tucanoStoppedWorkingReopen', 'shared.errors.somethingWentWrongTryAgain', 'ui.inviteShare.subject']
    ids.push('core.people.tucanosOwnerCantBeRemoved', 'core.people.pickSomeoneElseInThisTucano', 'core.agentImport.thatZipIsntAnExportForTucano', 'core.computer.thatFolderHoldsTucanosOwn')
    for (const id of ids) {
      expect(argumentsOf(parseMessage(en![id]!)).has('product'), id).toBe(true)
      for (const lang of ['pt', 'en']) {
        const text = inLang(lang, () => L(id, { team: '', hasTeam: false, name: '', hasName: false, link: '' }))
        expect(text, `${lang} ${id}`).toContain('Acme Works')
        expect(text, `${lang} ${id}`).not.toContain('Tucano')
      }
    }
    // The kept ones still say whose they are.
    expect(inLang('en', () => L('ui.store.item.agentMadeByTucano'))).toBe('Agent · made by Tucano')
  })

  it('leave no product name written into the app’s screens', () => {
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []))
    const root = join(import.meta.dirname, '..', 'src', 'renderer', 'src')
    const written = files(root).flatMap((f) =>
      readFileSync(f, 'utf8')
        .split('\n')
        .map((line, n) => [line, n + 1] as const)
        .filter(([line]) => !/^\s*(\/\/|\*|\/\*)/.test(line) && /(>\s*Tucano\s*<|'Tucano'|"Tucano")/.test(line))
        .map(([, n]) => `${f.slice(root.length + 1)}:${n}`)
    )
    // The Store's official author is the upstream's.
    const author = join('components', 'store', 'Publish.tsx')
    expect(written.filter((w) => !w.startsWith(`${author}:`))).toEqual([])
  })
})
