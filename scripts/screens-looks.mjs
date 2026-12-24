// The looks a person picks on their account: every one by day and by night, the choice in People and roles,
// the workspace's menu over the landscape, the bell's window and a phone's drawer. Made-up people and messages.
import assert from 'node:assert/strict'
import { agent, person } from './lib/bench-desktop.mjs'
import { measure, settle, shot, until, withApp, writeFrames } from './screens/lib.mjs'

export const size = '1280x860'

const SKINS = ['mata', 'praia', 'ipe', 'sertao', 'serra', 'cidade', 'olinda', 'papel']
const channels = ['geral', 'atendimento']
const agents = [['lia', 'Lia', 'sky', 'Pesquisa'], ['bento', 'Bento', 'rose', 'Suporte'], ['nina', 'Nina', 'green', 'Relatórios']]
  .map(([id, name, color, role]) => ({ id, name, handle: id, role, color, modelId: 'sonnet', effort: 'low', instructions: '', limit: 0, grants: {}, memory: 'auto', archived: false, computer: false }))
const at = minute => Date.UTC(2026, 0, 5, 13, minute)
const messages = [
  { id: 'm1', conversationId: 'geral', author: person, text: 'Bom dia! @lia, o que ficou pendente da reunião de ontem?', at: at(0) },
  { id: 'm2', conversationId: 'geral', author: agent, text: 'Ficaram **dois pontos**:\n\n1. Fechar o orçamento do evento\n2. Responder o fornecedor sobre o [prazo](https://example.com)\n\nPosso rascunhar a resposta com `o modelo de sempre`.', at: at(1), run: { status: 'done', steps: [] } },
  { id: 'm3', conversationId: 'geral', author: person, text: 'Pode rascunhar.', at: at(2) }
]
const people = [['reader', 'Sam Fictício', 'owner'], ['p1', 'Ana Fictícia', 'admin'], ['p2', 'Bruno Fictício', 'member']].map(([id, name, role]) => ({ id, name, role, about: '' }))

function fixture(prefs) {
  const conversations = channels.map(id => ({ id, kind: 'channel', name: id, members: agents.map(a => a.id), threads: false }))
  const access = { id: 'reader', role: 'owner', permissions: ['post', 'talk_to_agents', 'dm_agents', 'create_channels', 'invite_members', 'manage_agents', 'manage_members', 'manage_roles'], roles: [] }
  return {
    channels, messages, prefs: { language: 'pt', ...prefs }, opening: { people, agents, conversations },
    calls: {
      myAccess: () => access,
      peopleAndRoles: () => ({ access, people: people.map(p => ({ id: p.id, name: p.name, role: p.role, roles: [], permissions: ['post', 'talk_to_agents'] })), roles: [], members: ['post'] }),
      createChannel: () => ({}), createAgent: () => ({}), setPersonAccess: () => {},
      setMyTheme: () => {}, setMySkin: () => {}
    }
  }
}

export default async function story({ out }) {
  const rows = []
  const frame = async (page, name, selector) => {
    await settle(page, 400)
    const file = await shot(page, name)
    const [row] = await measure(page, selector, ['color', 'background-color'])
    rows.push({ ...row, frame: file })
  }
  for (const theme of ['light', 'dark']) for (const skin of SKINS) await withApp(fixture({ theme, skin }), async page => {
    await page.locator('.sidebar .nav-item').filter({ hasText: 'geral' }).click()
    await until(page, '[data-id="m2"] .md strong')
    assert.equal(await page.evaluate(() => document.documentElement.dataset.skin), skin)
    await frame(page, `${skin}-${theme}`, '.sidebar')
  })
  await withApp(fixture({ theme: 'light' }), async page => {
    await page.getByRole('button', { name: 'Pessoas e papéis' }).click()
    const card = page.locator('.card').filter({ has: page.getByRole('radio', { name: 'Olinda' }).or(page.getByRole('button', { name: 'Olinda' })) }).first()
    await card.scrollIntoViewIfNeeded()
    await frame(page, 'picker-before', '.sidebar')
    await card.getByText('Olinda').click()
    await page.waitForFunction(() => document.documentElement.dataset.skin === 'olinda')
    await frame(page, 'picker-olinda', '.sidebar')
    await page.locator('.workspace-picker__button').click()
    await frame(page, 'olinda-menu', '.workspace-picker__menu')
    await page.keyboard.press('Escape')
    await page.locator('.desk-bell').click()
    await frame(page, 'olinda-bell', '.notices')
    await page.keyboard.press('Escape')
    await page.setViewportSize({ width: 420, height: 860 })
    await page.locator('.mobile-nav').click()
    await frame(page, 'olinda-drawer', '.rail')
  })
  writeFrames(out, rows)
}
