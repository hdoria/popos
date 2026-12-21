// node scripts/bench-interactions.mjs [path-to-built-baseline]
// Sends cross the HTTP bridge and wait for the echoed message from the server.
// Stream stress isolates the renderer by injecting events at its MessagePort.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { desktop, person } from './lib/bench-desktop.mjs'

function stats(values) {
  const sorted = values.toSorted((a, b) => a - b)
  const at = (p) => +sorted[Math.ceil(sorted.length * p) - 1].toFixed(2)
  const n = sorted.length
  const median = (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2
  return { n, median: +median.toFixed(2), p95: at(0.95), max: at(1) }
}

async function measure(cwd) {
  const sent = []
  const client = await desktop(cwd, {
    channels: ['bench'],
    calls: {
      typing: () => {},
      sendMessage({ conversationId, text }, emit) {
        const id = 'sent-' + sent.length
        sent.push(text)
        emit({ type: 'message', message: { id, conversationId, author: person, text, at: Date.UTC(2025, 0, 1) + sent.length } })
      },
    },
  })
  try {
    return await client.run(win => interactions(win, sent))
  } finally {
    client.close()
  }
}

async function interactions(win, sent) {
  await win.waitForSelector('.composer textarea')
  await win.addInitScript(() =>
    window.addEventListener('message', (e) => {
      if (e.data === 'core:port' && e.ports[0]) window.benchPort = e.ports[0]
    }),
  )
  await win.reload()
  await win.waitForSelector('.composer textarea')
  const stream = await win.evaluate(async () => {
    const push = (event) => window.benchPort.dispatchEvent(new MessageEvent('message', { data: { event } }))
    const ids = Array.from({ length: 4 }, (_, i) => 'stress-' + i)
    const base = Date.UTC(2025, 0, 1)
    const message = (id, i) => ({
      id,
      conversationId: 'bench',
      author: { kind: 'agent', id: 'lia' },
      text: '**Report** ',
      at: base + i,
      run: { status: 'working', steps: [] },
    })
    ids.forEach((id, i) => push({ type: 'message', message: message(id, i) }))
    const frame = () => new Promise((done) => requestAnimationFrame(done))
    await frame()
    await frame()
    const sent = []
    const lag = []
    const periods = []
    const last = new Map()
    const start = performance.now()
    let prior = await frame()
    const timer = setInterval(() => {
      const text = ' chunk' + sent.length + ' '
      sent.push(performance.now())
      for (const id of ids) push({ type: 'delta', id, text })
      if (sent.length === 120) clearInterval(timer)
    }, 20)
    while (performance.now() - start < 8000) {
      const now = await frame()
      periods.push(now - prior)
      prior = now
      for (const id of ids) {
        const row = document.querySelector('[data-id="' + id + '"] .md')
        const n = Number(row?.textContent.match(/chunk(\d+)\s*$/)?.[1])
        if (!Number.isFinite(n) || n === last.get(id)) continue
        lag.push(performance.now() - sent[(last.get(id) ?? -1) + 1])
        last.set(id, n)
      }
      if (ids.every((id) => last.get(id) === 119)) break
    }
    clearInterval(timer)
    if (!ids.every((id) => last.get(id) === 119)) throw Error('Missing stream tails ' + JSON.stringify([...last]))
    return { periods, lag }
  })
  // Reload to discard the simulated work before measuring real sends.
  await win.reload()
  const send = []
  for (let i = 0; i < 13; i++) {
    const text = 'bench-' + i + '-end'
    await win.fill('.composer textarea', text)
    const elapsed = await win.evaluate(async ({ i, text }) => {
      const frame = () => new Promise((done) => requestAnimationFrame(done))
      await frame()
      const start = performance.now()
      document.querySelector('.composer__send').click()
      while (performance.now() - start < 5000) {
        await frame()
        const row = document.querySelector('.messages .msg--me[data-id="sent-' + i + '"]')
        if (!row?.textContent.includes(text)) continue
        const rect = row.getBoundingClientRect()
        const list = row.closest('.messages').getBoundingClientRect()
        if (rect.top < list.bottom && rect.bottom > list.top) {
          await frame()
          return performance.now() - start
        }
      }
      throw Error('Message not visible')
    }, { i, text })
    assert.equal(sent[i], text)
    if (i) send.push(elapsed)
    await win.waitForTimeout(350)
  }
  assert.equal(sent.length, 13)
  return {
    sendMs: stats(send),
    streamLagMs: stats(stream.lag),
    frameMs: stats(stream.periods),
    frameBudgets: [60, 120, 144].map((hz) => ({
      hz,
      ms: +(1000 / hz).toFixed(2),
      within: stream.periods.filter((t) => t <= 1000 / hz + 0.2).length,
    })),
    send,
  }
}
const before = process.argv[2] ? await measure(resolve(process.argv[2])) : undefined
console.log(JSON.stringify({ platform: process.platform, before, current: await measure(process.cwd()) }))
