// npm run build && node scripts/bench-desktop.mjs [launches] [path-to-built-baseline]
// Run on a visible, idle desktop. One warm-up pairs the app to a loopback server.
// Timed launches restore that server and display its latest formatted reply.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { agent, desktop, person } from './lib/bench-desktop.mjs'

const launches = Number(process.argv[2] ?? 7)
assert(Number.isInteger(launches) && launches > 0)
const channels = ['perf-alpha', 'perf-beta', 'perf-gamma']
const history = Object.fromEntries(channels.map(id => [id, Array.from({ length: 10_000 }, (_, i) => {
  const reply = i % 2 === 1
  return {
    id: id + '-' + i, conversationId: id, at: Date.UTC(2025, 0, 1) + i * 60_000, author: reply ? agent : person,
    text: reply ? '## Sprint ' + i + '\n\n**Results** of the last run\n\n- All tests passed\n- Updated `report.ts`\n\nSee [the report](https://example.org/report).' : 'How did the tests go in sprint ' + (i + 1) + '?',
    threadId: i % 10 === 3 ? id + '-' + (i - 1) : undefined,
    run: reply ? { status: 'done', steps: [{ id: 'test', label: 'Run tests', status: 'done' }] } : undefined,
  }
})]))

// A page is 100 timeline messages and their replies. The opening also brings the
// 100 latest replies and their roots, even those outside the timeline.
function page({ conversationId, before = Infinity }) {
  const rows = history[conversationId].filter(m => m.at < before)
  const roots = rows.filter(m => !m.threadId)
  const since = roots.length > 100 ? roots.at(-100).at : 0
  const recent = new Set(before === Infinity ? rows.filter(m => m.threadId).slice(-100).map(m => m.threadId) : [])
  return { since, messages: rows.filter(m => m.at >= since || recent.has(m.threadId ?? m.id)) }
}

const opening = channels.map(conversationId => page({ conversationId }))
const messages = opening.flatMap(p => p.messages)
assert.equal(messages.length, channels.length * 289)
const since = Object.fromEntries(channels.map((id, i) => [id, opening[i].since]))
const calls = {
  olderMessages: page,
  threadMessages: ({ rootId }) => messages.filter(m => m.id === rootId || m.threadId === rootId),
  searchMessages: ({ q }) => messages.filter(m => m.text.toLowerCase().includes(q.toLowerCase())).map(m => ({
    messageId: m.id, conversationId: m.conversationId, at: m.at, where: '#' + m.conversationId,
    author: m.author === agent ? 'Lia' : 'Sam', snippet: m.text,
  })),
}

async function prepare(name, cwd) {
  const client = await desktop(cwd, { channels, messages, since, calls })
  return { name, client, samples: { launchMs: [], switchMs: [], readBackMs: [], mountedRows: [] } }
}

async function run({ client, samples }, warmup, verify) {
  await client.run(async (win, t) => {
    // Poll by animation frame so Playwright's selector retry backoff doesn't enter the timing.
    await win.waitForFunction(() => {
      const row = document.querySelector('.messages [data-id$="-9999"]')
      const box = row?.closest('.messages')
      return box && row.querySelector('.md strong') && box.scrollHeight - box.scrollTop - box.clientHeight <= 2
    })
    await win.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
    if (!warmup) samples.launchMs.push(performance.now() - t)
    if (await win.locator('.modal').count()) throw Error(await win.locator('.modal').first().innerText())
    const times = await win.evaluate(async (names) => {
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
      const times = []
      const current = document.querySelector('.messages [data-id$="-9999"]').dataset.id
      const first = names.findIndex(name => current === name + '-9999')
      for (let i = 1; i <= 9; i++) {
        const name = names[(first + i) % names.length]
        const button = [...document.querySelectorAll('.sidebar .nav-item')].find(el => el.textContent.includes(name))
        await frame()
        const start = performance.now()
        button.click()
        await frame()
        await frame()
        const elapsed = performance.now() - start
        const row = document.querySelector('.messages [data-id="' + name + '-9999"]')
        const box = row?.closest('.messages')
        if (!row || !box || box.scrollHeight - box.scrollTop - box.clientHeight > 2 || !row.querySelector('.md strong')) throw Error('Latest formatted reply missing or off screen: ' + name)
        if (i > 3) times.push(elapsed)
      }
      return times
    }, channels)
    if (!warmup) samples.switchMs.push(...times)
    const history = await readBack(win)
    if (!warmup) {
      samples.readBackMs.push(history.ms)
      samples.mountedRows.push(history.rows)
    }
    if (verify) await checkHistory(win)
  })
}

// Traverse at least one page from the server. A virtual list removes its tail while moving up.
async function readBack(win) {
  return win.evaluate(async () => {
    const el = document.querySelector('.messages')
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
    const mounted = () => [...el.querySelectorAll(':scope > [data-id]')].map(r => Number(r.dataset.id.split('-').at(-1)))
    const t = performance.now()
    let ids = mounted()
    for (let step = 0; step < 16 && ids[0] >= 9889; step++) {
      const first = ids[0]
      el.scrollTop = 0
      while (mounted()[0] === first && performance.now() - t < 10000) await frame()
      await frame()
      ids = mounted()
      for (let i = 1; i < ids.length; i++) {
        if (ids[i] !== ids[i-1] + (ids[i-1] % 10 === 2 ? 2 : 1)) throw Error('Gap in history ' + ids)
      }
    }
    if (!(ids[0] < 9889)) throw Error('Earlier history unreachable ' + ids)
    const result = { ms: performance.now() - t, rows: ids.length }
    el.scrollTop = el.scrollHeight
    for (let i = 0; i < 60 && mounted().at(-1) !== 9999; i++) await frame()
    await frame()
    if (mounted().at(-1) !== 9999) throw Error('Could not return to the latest message')
    return result
  })
}

async function checkHistory(win) {
  const list = win.locator('.messages').first()
  const rows = list.locator(':scope > [data-id]')
  await list.locator('[data-id$="-9992"] + .thread-reply-row .thread-reply__main').click()
  await win.waitForSelector('.side-panel [data-id$="-9993"]')
  await win.keyboard.press('Escape')
  await win.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
  await win.fill('.search input', 'sprint 9927')
  const current = await rows.last().getAttribute('data-id')
  const other = channels.find(name => !current.startsWith(name))
  await win.locator('.search__hit').filter({ hasText: other }).first().click()
  await win.waitForSelector('.messages .is-flash[data-id$="-9926"], .messages .is-flash[data-id$="-9927"]')
}

function report({ name, samples }) {
  const summary = {}
  for (const [metric, values] of Object.entries(samples)) {
    const sorted = values.toSorted((a, b) => a - b)
    const n = sorted.length
    const median = (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2
    summary[metric] = { n, median: +median.toFixed(2), p95: +sorted[Math.ceil(n * 0.95) - 1].toFixed(2) }
  }
  return { name, summary, samples }
}

const versions = []
try {
  if (process.argv[3]) versions.push(await prepare('before', resolve(process.argv[3])))
  versions.push(await prepare('current', process.cwd()))
  // Reverse the order every pair to share CPU load and OS cache effects.
  const order = i => i % 2 ? versions.toReversed() : versions
  for (let i = 0; i <= launches; i++) {
    for (const v of order(i)) await run(v, i === 0, i === launches)
  }
  console.log(JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version, versions: versions.map(report) }))
} finally {
  for (const v of versions) v.client.close()
}
