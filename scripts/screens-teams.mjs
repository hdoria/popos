// Teams in People and roles: the owner's list and window, what a deletion takes, a manager, a reader, where one
// person's access comes from, the direct selection beside what teams add, long lists, a narrow window and no teams.
// The fake server holds the lists and applies the changes, so the window shows what a change leaves. Made-up people.
import assert from 'node:assert/strict'
import { measure, settle, shot, until, withApp, writeFrames } from './screens/lib.mjs'

export const size = '1280x900'

const NAMES = ['Ana Fictícia', 'Bruno Fictício', 'Carla Fictícia', 'Davi Fictício', 'Elisa Fictícia', 'Fábio Fictício', 'Gina Fictícia', 'Heitor Imaginário', 'Íris Imaginária',
  'Maria Antonieta Fictícia de Albuquerque Cavalcanti e Vasconcelos']
const agents = [['propostas', 'Propostas'], ['estoque', 'Estoque'], ['suporte', 'Suporte'], ['cobranca', 'Cobrança'], ['relatorios', 'Relatórios mensais'], ['pesquisa', 'Pesquisa']]
  .map(([id, name]) => ({ id, name, handle: id, role: '', color: 'sky', modelId: 'sonnet', effort: 'low', instructions: '', limit: 0, grants: {}, memory: 'auto', archived: false, computer: false }))
const channels = ['geral', 'negocios', 'operacoes', 'planejamento', 'atendimento-aos-clientes-de-todas-as-regioes']
const conversations = channels.map(id => ({ id, kind: 'channel', name: id, members: [], threads: false }))
const picked = (agents = [], channels = []) => ({ mode: 'picked', sectors: [], agents, channels })

const CONFIRM = '[role=dialog]:not(.team-dialog)'
const UNBROKEN = 'Atendimentoerelacionamentocomclientesdonordesteenortedobrasil'

function world(reader, { empty = false, many = false, unbroken = false } = {}) {
  const members = NAMES.map((name, i) => ({ id: `p${i}`, name, role: i === 1 ? 'admin' : 'member', about: '', ...(i === 1 || i === 2 ? {} : { access: picked(i === 0 ? ['propostas', 'pesquisa'] : [], ['geral']) }) }))
  if (many) for (let i = 0; i < 190; i++) members.push({ id: `m${i}`, name: `Colega ${String(i + 1).padStart(3, '0')}`, role: 'member', about: '', access: picked() })
  const people = [{ id: 'reader', name: 'Sam Fictício', role: reader === 'owner' ? 'owner' : 'member', about: '' }, ...members]
  const team = (id, name, ids, managers, gives) => ({ id, name, people: ids.map(p => ({ id: p, manager: managers.includes(p) })), agents: gives[0], channels: gives[1], createdAt: 0, updatedAt: 0 })
  const lead = reader === 'manager' ? ['reader'] : []
  let teams = empty ? [] : [
    team('ops', 'Operações', ['p0', 'p3', 'p4'], ['p4'], [['estoque'], ['geral', 'operacoes']]),
    team('sales', 'Vendas', [...lead, 'p0', 'p1', 'p2', 'p3', 'p5', 'p9', ...(many ? members.filter(p => p.id.startsWith('m')).map(p => p.id) : [])], [...lead, 'p5'], [['propostas', 'relatorios'], ['geral', 'negocios', 'atendimento-aos-clientes-de-todas-as-regioes']]),
    team('long', 'Atendimento e relacionamento com clientes do Nordeste e Norte', ['p6'], [], [[], []])
  ]
  if (unbroken) {
    people[1].name = UNBROKEN
    teams.push(team('unbroken', UNBROKEN, ['p0'], [], [['estoque'], []]))
  }
  if (many) teams.push(...Array.from({ length: 97 }, (_, i) => team(`t${i}`, `Projeto ${String(i + 1).padStart(2, '0')}`, ['p7'], [], [['pesquisa'], []])))
  const right = t => (reader === 'owner' ? 'edit' : t.people.some(p => p.id === 'reader' && p.manager) ? 'people' : reader === 'reader' ? 'read' : undefined)
  const views = () => teams.flatMap(t => (right(t) ? [{ ...t, right: right(t) }] : []))
  const permissions = reader === 'owner' ? ['post', 'talk_to_agents', 'dm_agents', 'create_channels', 'invite_members', 'manage_agents', 'manage_members', 'manage_roles'] : ['post', 'talk_to_agents', ...(reader === 'reader' ? ['manage_members'] : [])]
  const grants = (person, kind, all) => all.flatMap(id => {
    const mine = teams.filter(t => t.people.some(p => p.id === person.id) && (reader !== 'manager' || right(t)) && t[kind].includes(id))
    const base = person.role !== 'member' ? [{ from: 'role' }] : !person.access ? [{ from: 'all' }] : reader !== 'manager' && person.access[kind].includes(id) ? [{ from: 'direct' }] : []
    const origins = [...(reader === 'manager' && person.id !== 'reader' ? [] : base), ...mine.map(t => ({ from: 'team', id: t.id, name: t.name }))]
    return origins.length ? [{ id, origins }] : []
  })
  const effective = ({ personId }) => {
    const person = people.find(p => p.id === personId)
    return { personId, agents: grants(person, 'agents', agents.map(a => a.id)), channels: grants(person, 'channels', channels) }
  }
  const seen = () => people.map(p => {
    if (reader !== 'owner') return { id: p.id, name: p.name, role: p.role, about: '' }
    const all = effective({ personId: p.id })
    return p.access && all.agents.length + all.channels.length > p.access.agents.length + p.access.channels.length ? { ...p, sees: picked(all.agents.map(a => a.id), all.channels.map(c => c.id)) } : p
  })
  const change = (id, next) => (_, tell) => {
    teams = teams.map(t => (t.id === id ? next(t) : t))
    tell({ type: 'people', people: seen() })
  }
  const without = (list, gone) => list.filter(x => !gone.includes(x))
  const access = () => ({ id: 'reader', role: people[0].role, permissions, roles: [] })
  const calls = {
    // What earlier builds ask apart.
    myAccess: access,
    peopleAndRoles: () => ({ access: access(), people: people.map(p => ({ id: p.id, name: p.name, role: p.role, ...(permissions.includes('manage_members') ? { roles: [], permissions: ['post', 'talk_to_agents'] } : {}) })), roles: [], members: ['post'] }),
    teams: views,
    teamLosses: ({ id, people: only, agents: a, channels: c }) => {
      const t = teams.find(x => x.id === id)
      const lost = { people: new Set(), agents: [], channels: [] }
      for (const kind of ['agents', 'channels']) for (const given of t[kind].filter(x => !(kind === 'agents' ? a : c) || (kind === 'agents' ? a : c).includes(x))) {
        const who = t.people.map(p => people.find(x => x.id === p.id)).filter(p => p.role === 'member' && p.access && (!only || only.includes(p.id)) && !p.access[kind].includes(given)
          && !teams.some(o => o.id !== id && o[kind].includes(given) && o.people.some(x => x.id === p.id)))
        if (who.length) lost[kind].push({ id: given, people: who.length })
        for (const p of who) lost.people.add(p.id)
      }
      return { ...lost, people: [...lost.people] }
    },
    effectiveAccess: effective,
    saveTeam: ({ id, name }, tell) => {
      const made = id ? { ...teams.find(t => t.id === id), name } : team('new', name, [], [], [[], []])
      teams = [...teams.filter(t => t.id !== made.id), made]
      tell({ type: 'people', people: seen() })
      return { ...made, right: 'edit' }
    },
    deleteTeam: ({ id }, tell) => { teams = teams.filter(t => t.id !== id); tell({ type: 'people', people: seen() }) },
    setTeamPeople: (p, tell) => change(p.id, t => ({ ...t, people: [...t.people.filter(x => !p.remove.includes(x.id)), ...p.add.map(id => ({ id, manager: false }))] }))(p, tell),
    setTeamManagers: (p, tell) => change(p.id, t => ({ ...t, people: t.people.map(x => ({ ...x, manager: p.add.includes(x.id) || (x.manager && !p.remove.includes(x.id)) })) }))(p, tell),
    setTeamGrants: (p, tell) => change(p.id, t => ({ ...t, agents: [...without(t.agents, p.removeAgents), ...p.addAgents], channels: [...without(t.channels, p.removeChannels), ...p.addChannels] }))(p, tell),
    setMyTheme: () => {},
    setPersonAccess: () => {},
    ...(reader === 'owner' ? { activity: () => ['team.created', 'team.grants', 'team.people', 'team.managers', 'team.renamed', 'team.deleted'].map((kind, i) => ({ id: `e${i}`, at: Date.UTC(2026, 0, 5, 15, 40 - i), kind, personId: 'reader' })) } : {})
  }
  return { calls, opening: { people: seen(), agents, conversations } }
}

export default async function story({ out }) {
  const rows = []
  const frame = async (page, name, selector) => {
    await settle(page, 350)
    const file = await shot(page, name)
    const [row] = await measure(page, selector)
    const sideways = await page.evaluate(() => {
      const wide = [...document.querySelectorAll('[role=dialog]')].some(d => d.scrollWidth > d.clientWidth + 1 || d.getBoundingClientRect().right > innerWidth)
      return wide || document.documentElement.scrollWidth > innerWidth + 1
    })
    assert(!sideways, `${name} runs sideways`)
    rows.push({ ...row, frame: file })
  }
  // Moves only the page's own scroller: scrollIntoView also shifts the clipped frame around it.
  const bring = (target, block = 'center') => target.evaluate((el, block) => {
    const box = el.closest('.page__scroll')
    const [a, b] = [el.getBoundingClientRect(), box.getBoundingClientRect()]
    box.scrollTop += a.top - b.top - (block === 'center' ? Math.max(0, (b.height - a.height) / 2) : 0)
  }, block)
  const open = async (reader, options, prefs, capture) => {
    const { calls, opening } = world(reader, options)
    // The sidebar that opens the page is hidden on a narrow window: a narrow frame resizes afterwards.
    await withApp({ channels: [], calls, opening, prefs: { language: 'pt', theme: 'light', ...prefs } }, async page => {
      await page.getByRole('button', { name: prefs?.language === 'en' ? 'People and roles' : 'Pessoas e papéis' }).click()
      await until(page, '.people-roles [data-person]')
      const card = page.locator('.card').filter({ has: page.getByRole('heading', { name: prefs?.language === 'en' ? 'Teams' : 'Equipes', exact: true }) })
      const manage = async name => {
        await card.locator(`[data-team="${name}"] button`).click()
        await until(page, '.team-dialog')
      }
      const esc = () => page.keyboard.press('Escape')
      await bring(card)
      await capture({ page, card, manage, esc, button: name => page.getByRole('button', { name, exact: true }).last(), tab: n => page.getByRole('tab').nth(n).click() })
    })
  }

  for (const theme of ['light', 'dark']) await open('owner', {}, { theme }, async ({ page, card, manage, esc, button, tab }) => {
    await bring(card)
    await frame(page, `owner-list-${theme}`, '[data-team="Vendas"]')
    await manage('Vendas')
    await frame(page, `owner-people-${theme}`, '.team-dialog')
    await tab(1)
    await page.locator('.teams__check').filter({ hasText: 'Suporte' }).click()
    await page.locator('.teams__check').filter({ hasText: '#geral' }).click()
    await frame(page, `owner-grants-${theme}`, '.team-dialog')
    await page.locator('.teams__check').filter({ hasText: 'Relatórios' }).click()
    await button('Salvar').click()
    await until(page, CONFIRM)
    await frame(page, `owner-take-access-${theme}`, CONFIRM)
    await button('Cancelar').click()
    await button('Descartar').click()
    await button('Excluir equipe').click()
    await until(page, '.team-delete .teams__losses')
    await frame(page, `owner-delete-${theme}`, '.team-delete')
    await esc()
    await tab(0)
    await button('Adicionar pessoas').click()
    await page.locator('.teams__pick').first().click()
    await frame(page, `owner-add-${theme}`, '.team-dialog')
    await esc()
    await bring(page.locator('[data-person="Ana Fictícia"]'))
    await frame(page, `people-effective-${theme}`, '[data-person="Ana Fictícia"]')
    await page.locator('[data-person="Ana Fictícia"] .teams__link').click()
    await until(page, '.access-dialog .teams__grants')
    await frame(page, `origins-${theme}`, '.access-dialog')
    await esc()
    await page.locator('[data-person="Ana Fictícia"]').getByRole('button', { name: 'Editar acesso' }).click()
    await until(page, '.teams__adds')
    await page.locator('.teams__adds').evaluate(el => { const box = el.closest('.modal__body, [role=dialog]'); box.scrollTop = box.scrollHeight })
    await frame(page, `direct-and-teams-${theme}`, '.access-dialog')
    await esc()
    if (theme === 'light') {
      await bring(page.locator('.activity-list'))
      await frame(page, 'history', '.activity-list')
      // The whole of a change: made here, and shown by the list read again after it.
      await button('Nova equipe').click()
      await page.getByLabel('Nome da equipe').fill('Financeiro')
      await frame(page, 'new-team', '.modal__card')
      await button('Criar equipe').click()
      await button('Adicionar pessoas').click()
      await page.locator('.teams__pick').filter({ hasText: 'Gina' }).click()
      await button('Adicionar 1 pessoa').click()
      await until(page, '[data-team-person="Gina Fictícia"]')
      await page.locator('[data-team-person="Gina Fictícia"]').getByRole('button', { name: 'Tirar' }).click()
      await frame(page, 'remove-confirm', '[data-team-person="Gina Fictícia"]')
      await button('Tirar').click()
      await page.locator('[data-team-person]').waitFor({ state: 'detached' })
    }
  })

  await open('manager', {}, {}, async ({ page, manage, esc, tab }) => {
    await frame(page, 'manager-list', '[data-team="Vendas"]')
    await manage('Vendas')
    assert.equal(await page.locator('.team-dialog').getByRole('button', { name: /Tornar gestor|Renomear|Excluir/ }).count(), 0)
    await frame(page, 'manager-people', '.team-dialog')
    await tab(1)
    assert.equal(await page.locator('.team-dialog input').count(), 0)
    await frame(page, 'manager-grants', '.team-dialog')
    await tab(0)
    await page.locator('[data-team-person="Ana Fictícia"] .teams__link').click()
    await until(page, '.access-dialog .teams__grants')
    await frame(page, 'manager-origins', '.access-dialog')
    await esc()
  })
  await open('reader', {}, {}, async ({ page, manage }) => {
    await manage('Vendas')
    assert.equal(await page.locator('.teams__foot button').count(), 0)
    await frame(page, 'reader-people', '.team-dialog')
  })
  await open('owner', { many: true }, {}, async ({ page, card, manage }) => {
    await bring(card, 'start')
    await frame(page, 'many-teams', '.teams__search')
    await card.getByRole('searchbox').fill('vend')
    await manage('Vendas')
    await frame(page, 'many-people', '.team-dialog')
  })
  await open('owner', {}, { theme: 'dark' }, async ({ page, card, manage, esc, tab, button }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await bring(card, 'start')
    await frame(page, 'narrow-list', '[data-team="Vendas"]')
    await manage('Vendas')
    await frame(page, 'narrow-people', '.team-dialog')
    await tab(1)
    await page.locator('.teams__check').filter({ hasText: 'Suporte' }).click()
    await frame(page, 'narrow-grants', '.team-dialog')
    await button('Descartar').click()
    await button('Excluir equipe').click()
    await until(page, '.team-delete .teams__losses')
    await frame(page, 'narrow-delete', '.team-delete')
    await esc()
    await tab(0)
    await page.locator('[data-team-person]').last().getByRole('button', { name: /^Tirar/ }).last().click()
    await until(page, CONFIRM)
    await frame(page, 'narrow-remove', CONFIRM)
    await button('Cancelar').click()
    await esc()
    await page.locator('[data-person="Ana Fictícia"] .teams__link').click()
    await until(page, '.access-dialog .teams__grants')
    await frame(page, 'narrow-origins', '.access-dialog')
  })
  for (const [width, height] of [[1280, 900], [390, 844]]) await open('owner', { unbroken: true }, {}, async ({ page, manage, button }) => {
    await page.setViewportSize({ width, height })
    await manage(UNBROKEN)
    await page.locator('[data-team-person]').first().getByRole('button', { name: /^Tirar/ }).last().click()
    await until(page, CONFIRM)
    await frame(page, `unbroken-remove-${width}`, CONFIRM)
    await button('Cancelar').click()
  })
  await open('owner', { empty: true }, { language: 'en' }, async ({ page, card }) => {
    await bring(card)
    await frame(page, 'empty-en', '.teams__empty')
  })
  writeFrames(out, rows)
}
