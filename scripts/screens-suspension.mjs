// Suspended accounts in People and roles: the button beside Remove, the confirmation that says what stops and what
// stays, the accounts suspended now, the new link and the history. Both themes, English, a narrow window and a name
// with no spaces. The fake server moves the account between the two lists. Made-up people.
import assert from 'node:assert/strict'
import { measure, settle, shot, until, withApp, writeFrames } from './screens/lib.mjs'

export const size = '1280x900'

const UNBROKEN = 'Mariaantonietaficticiadealbuquerquecavalcantievasconcelos'
const LINK = 'https://pomar.example.test/?code=codigo-ficticio-de-exemplo'
const conversations = ['geral', 'negocios'].map(id => ({ id, kind: 'channel', name: id, members: [], threads: false }))
const MEMBER = ['post', 'talk_to_agents', 'dm_agents', 'create_channels']
const ALL = [...MEMBER, 'invite_members', 'manage_agents', 'manage_members', 'manage_roles']

function world() {
  let people = [['reader', 'Sam Fictício', 'owner'], ['ana', 'Ana Fictícia', 'member'], ['bruno', 'Bruno Fictício', 'admin'], ['carla', 'Carla Fictícia', 'member']]
    .map(([id, name, role]) => ({ id, name, role, about: '', roles: [], permissions: role === 'member' ? MEMBER : ALL }))
  let suspended = [['davi', 'Davi Fictício', 'member'], ['maria', UNBROKEN, 'admin']].map(([id, name, role]) => ({ id, name, role, roles: [], permissions: role === 'member' ? MEMBER : ALL }))
  const profile = ({ id, name, role }) => ({ id, name, role, about: '' })
  const former = () => suspended.map(({ id, name }) => ({ id, name }))
  const move = tell => tell({ type: 'people', people: people.map(profile), former: former() })
  const events = [['person.reactivated', 'carla'], ['person.suspended', 'maria'], ['person.suspended', 'davi'], ['person.suspended', 'carla']]
    .map(([kind, target], i) => ({ id: `e${i}`, at: Date.UTC(2026, 0, 5, 15, 40 - i), kind, personId: 'reader', target, detail: {} }))
  const access = { id: 'reader', role: 'owner', permissions: ALL, roles: [] }
  const calls = {
    // What earlier builds ask apart.
    myAccess: () => access,
    peopleAndRoles: () => ({ access, people, suspended, roles: [], members: MEMBER }),
    suspendPerson: ({ id }, tell) => {
      suspended = [...suspended, people.find(p => p.id === id)]
      people = people.filter(p => p.id !== id)
      move(tell)
    },
    reactivatePerson: ({ id }, tell) => {
      people = [...people, suspended.find(p => p.id === id)]
      suspended = suspended.filter(p => p.id !== id)
      move(tell)
      return { code: 'codigo', link: LINK, browser: LINK, expiresAt: Date.UTC(2026, 0, 6, 15, 40) }
    },
    removePerson: () => {}, setMyTheme: () => {}, removedPeople: () => [], activity: () => events
  }
  return { calls, opening: { people: people.map(profile), former: former(), agents: [], conversations } }
}

export default async function story({ out }) {
  const rows = []
  const frame = async (page, name, selector) => {
    await settle(page, 350)
    const file = await shot(page, name)
    const [row] = await measure(page, selector)
    const sideways = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1 || [...document.querySelectorAll('[role=dialog], .people-roles .table__row')].some(d => d.scrollWidth > d.clientWidth + 1 || d.getBoundingClientRect().right > innerWidth + 1))
    assert(!sideways, `${name} runs sideways`)
    rows.push({ ...row, frame: file })
  }
  const bring = target => target.evaluate(el => {
    const box = el.closest('.page__scroll')
    const [a, b] = [el.getBoundingClientRect(), box.getBoundingClientRect()]
    box.scrollTop += a.top - b.top - Math.max(0, (b.height - a.height) / 2)
  })
  const DIALOG = '[role=dialog]'
  const row = '[data-suspended="Davi Fictício"]'
  const open = async (prefs, capture) => {
    const { calls, opening } = world()
    const en = prefs.language === 'en'
    await withApp({ channels: [], calls, opening, prefs: { language: 'pt', theme: 'light', ...prefs } }, async page => {
      await page.getByRole('button', { name: en ? 'People and roles' : 'Pessoas e papéis' }).click()
      await until(page, row)
      await capture(page, (name, within = page) => within.getByRole('button', { name, exact: true }))
    })
  }

  for (const theme of ['light', 'dark']) await open({ theme }, async (page, button) => {
    await bring(page.locator(row))
    await frame(page, `accounts-${theme}`, row)
    await button('Suspender', page.locator('[data-person="Ana Fictícia"]')).click()
    await until(page, DIALOG)
    await frame(page, `confirm-${theme}`, DIALOG)
    await button('Suspender conta').click()
    await until(page, '[data-suspended="Ana Fictícia"]')
    await button('Reativar Ana Fictícia').click()
    await until(page, '.people-roles__link')
    await frame(page, `new-link-${theme}`, DIALOG)
    await button('Pronto').click()
    if (theme === 'light') {
      await bring(page.locator('.activity-list'))
      await frame(page, 'history', '.activity-list')
    }
  })
  await open({ language: 'en' }, async (page, button) => {
    await button('Suspend', page.locator('[data-person="Ana Fictícia"]')).click()
    await until(page, DIALOG)
    await frame(page, 'confirm-en', DIALOG)
  })
  await open({ theme: 'dark' }, async (page, button) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await bring(page.locator(row))
    await frame(page, 'narrow-accounts', row)
    await button(`Reativar ${UNBROKEN}`).click()
    await until(page, '.people-roles__link')
    await frame(page, 'narrow-new-link', DIALOG)
    await button('Pronto').click()
    await button('Suspender', page.locator(`[data-person="${UNBROKEN}"]`)).click()
    await until(page, DIALOG)
    await frame(page, 'narrow-confirm', DIALOG)
  })
  writeFrames(out, rows)
}
