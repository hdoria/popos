// A real server-client desktop using the same local HTTP fixture as the benchmarks.
import assert from 'node:assert/strict'
import { agent, person } from './lib/bench-desktop.mjs'
import { measure, shot, until, withApp, writeFrames } from './screens/lib.mjs'

export const size = '1280x900'

const channels = ['planning', 'releases']
const lines = [
  ['What should we review today?', 'The **release checklist** is ready for review.'],
  ['What changed in this build?', 'The **message search** now shows the author.']
]
const messages = channels.flatMap((conversationId, i) => [
  { id: conversationId + '-question', conversationId, author: person, text: lines[i][0], at: Date.UTC(2025, 0, 1, 12) },
  { id: conversationId + '-reply', conversationId, author: agent, text: lines[i][1], at: Date.UTC(2025, 0, 1, 12, 1),
    run: { status: 'done', steps: [] } },
])

export default async function story({ out }) {
  await withApp({ channels, messages, calls: {} }, async page => {
    const rows = []
    for (const channel of channels) {
      await page.locator('.sidebar .nav-item').filter({ hasText: channel }).click()
      const selector = '.messages [data-id="' + channel + '-reply"]'
      await until(page, selector + ' .md strong')
      const frame = await shot(page, channel)
      const [row] = await measure(page, selector)
      assert(row.box.w > 0 && row.box.h > 0, 'Empty reply in ' + channel)
      rows.push({ ...row, frame })
    }
    writeFrames(out, rows)
  })
}
