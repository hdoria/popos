// A page as the browser's bridge drives a signed-in server (/events, /rpc), for tests against a real PostgreSQL.
import type { CoreEvent, Wire } from '../../src/shared/rpc'

export const waitFor = async (what: string, ok: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> => {
  for (const end = Date.now() + ms; !(await ok()); await new Promise((r) => setTimeout(r, 25))) if (Date.now() > end) throw new Error(`${what} never happened`)
}

export interface Page {
  id: string
  events: () => CoreEvent[]
  ended: () => boolean
  call: <T = unknown>(method: string, params?: unknown) => Promise<T>
  close: () => void
}

// One page: the line, then calls answered on it. `who`: the headers that sign it in (a key's cookie, or what an
// in-process server reads). `late`: its opening not asked for yet.
export async function openPage(base: string, who: Record<string, string>, late = false): Promise<Page> {
  const headers = { ...who, origin: base }
  const ac = new AbortController()
  const r = await fetch(`${base}/events`, { headers, signal: ac.signal })
  if (r.status !== 200) throw new Error(`/events answered ${r.status}`)
  const wires: Wire[] = []
  let hello = ''
  let done = false
  const reader = r.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  void (async () => {
    try {
      for (;;) {
        const { done: end, value } = await reader.read()
        if (end) break
        buffer += decoder.decode(value, { stream: true })
        let cut: number
        while ((cut = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, cut)
          buffer = buffer.slice(cut + 2)
          const event = /^event: (.*)$/m.exec(block)?.[1]
          const data = /^data: (.*)$/m.exec(block)?.[1] ?? ''
          if (event === 'hello') hello = data
          else if (!event) wires.push(JSON.parse(data) as Wire)
        }
      }
    } catch {
      // Aborted by the test.
    }
    done = true
  })()
  await waitFor('hello', () => !!hello)
  let seq = 0
  const page: Page = {
    id: hello,
    events: () => wires.flatMap((w) => ('event' in w ? [w.event] : [])),
    ended: () => done,
    call: async <T,>(method: string, params?: unknown): Promise<T> => {
      const id = ++seq
      const sent = await fetch(`${base}/rpc?c=${encodeURIComponent(hello)}`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ id, method, params }) })
      if (sent.status !== 204) throw new Error(`/rpc answered ${sent.status}`)
      let answer: Wire | undefined
      await waitFor(`the answer to ${method}`, () => !!(answer = wires.find((w) => 'id' in w && w.id === id)), 20_000)
      const a = answer as { result?: unknown; error?: string; code?: string }
      if (a.error !== undefined) throw Object.assign(new Error(a.error), a.code !== undefined && { code: a.code })
      return a.result as T
    },
    close: () => ac.abort()
  }
  if (!late) await page.call('snapshot', {})
  return page
}
