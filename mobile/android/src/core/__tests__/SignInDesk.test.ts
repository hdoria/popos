import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { JSON } from '../Models'
import { SignInDesk } from '../SignInDesk'

/** What the Store throws (Refusal): the server's no, with its code, or no answer at all. */
const no = (offline: boolean, code: string | null = null) => Object.assign(new Error('não'), { offline, code, why: 'não' })

/** A server whose answers wait until the test gives them. */
class Server {
  readonly asked: { method: string; params: Readonly<Record<string, JSON>>; ok: (v: JSON) => void; fail: (e: Error) => void }[] = []
  request(method: string, params: Record<string, JSON>): Promise<JSON | null> {
    return new Promise((ok, fail) => this.asked.push({ method, params, ok, fail }))
  }
  get methods(): string[] { return this.asked.map((a) => a.method) }
  last(method: string) {
    const found = this.asked.filter((a) => a.method === method).at(-1)
    if (!found) throw new Error(`never asked: ${method}`)
    return found
  }
  count(method: string): number { return this.asked.filter((a) => a.method === method).length }
}

const settled = () => vi.advanceTimersByTimeAsync(0)
const page = 'https://claude.ai/oauth/authorize?x=1'
const waiting = (attempt = 't1', more: Record<string, JSON> = {}) => ({ attempt, state: 'waiting', url: page, ...more })

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

async function started(signIn: JSON = { attempt: 't1', state: 'preparing' }) {
  const server = new Server()
  const desk = new SignInDesk(server)
  void desk.connect('anthropic', 'Claude de Ana')
  await settled()
  server.last('connectAiAccount').ok({ id: 's1', signIn })
  await settled()
  return { server, desk }
}
async function poll(server: Server, answer: JSON) {
  await vi.advanceTimersByTimeAsync(1500)
  server.last('aiAccountSignIn').ok(answer)
  await settled()
}

describe('signing in to a subscription', () => {
  test('two taps make one account, under the name shown', async () => {
    const server = new Server()
    const desk = new SignInDesk(server)
    void desk.connect('anthropic', 'Claude de Ana')
    void desk.connect('openai', 'ChatGPT de Ana')
    await settled()
    expect(server.asked.map((a) => [a.method, a.params])).toEqual([['connectAiAccount', { provider: 'anthropic', name: 'Claude de Ana' }]])
    expect([desk.step.kind, desk.name]).toEqual(['preparing', 'Claude de Ana'])
  })

  test('a name someone has gives way to the next, and any other no is said', async () => {
    const server = new Server()
    const desk = new SignInDesk(server)
    void desk.connect('anthropic', 'Claude de Ana')
    await settled()
    server.last('connectAiAccount').fail(no(false, 'name-taken'))
    await settled()
    expect(server.last('connectAiAccount').params).toEqual({ provider: 'anthropic', name: 'Claude de Ana 2' })
    server.last('connectAiAccount').fail(no(false))
    await settled()
    expect(desk.step).toEqual({ kind: 'refused', why: 'não' })
    expect(server.asked).toHaveLength(2)
    void desk.retry()
    await settled()
    expect(server.last('connectAiAccount').params.name).toBe('Claude de Ana')
  })

  test('an answer to the start that it cannot read is said in the app\'s words', async () => {
    const { desk } = await started({ state: 'novo' })
    expect(desk.step).toEqual({ kind: 'refused', why: 'Resposta inesperada do servidor.' })
  })

  test('leaving one whose start it cannot read still cancels it: the server takes no other meanwhile', async () => {
    const { server, desk } = await started({ attempt: 't1', state: 'novo' })
    expect(desk.step.kind).toBe('refused')
    void desk.leave()
    await settled()
    expect(server.last('cancelAiAccount').params).toEqual({ id: 's1', attempt: 't1' })
  })

  test('it follows the server from preparing to the page, and past a reading that fails', async () => {
    const { server, desk } = await started()
    await vi.advanceTimersByTimeAsync(1500)
    expect(server.last('aiAccountSignIn').params).toEqual({ id: 's1', attempt: 't1' })
    server.last('aiAccountSignIn').fail(no(true))
    await settled()
    expect(desk.step.kind).toBe('preparing')
    await poll(server, waiting())
    expect(desk.step).toEqual({ kind: 'waiting', url: page, userCode: null })
  })

  test('an answer it cannot read changes nothing', async () => {
    const { server, desk } = await started(waiting())
    for (const bad of [{ attempt: 't1', state: 'novo' }, { state: 'done' }, 'x'] as JSON[]) await poll(server, bad)
    expect(desk.step.kind).toBe('waiting')
  })

  test('with a code shown here, the page says when it is done', async () => {
    const { server, desk } = await started(waiting('t1', { userCode: 'ABCD-1234' }))
    expect(desk.step).toEqual({ kind: 'waiting', url: page, userCode: 'ABCD-1234' })
    await poll(server, { attempt: 't1', state: 'done' })
    expect(desk.step).toEqual({ kind: 'connected', plan: null })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(server.count('aiAccountSignIn')).toBe(1)
    await desk.leave()
    expect(server.methods).not.toContain('cancelAiAccount')
  })

  test('the code from the page goes up once, and is kept nowhere', async () => {
    const { server, desk } = await started(waiting())
    const code = 'codigo-de-mentira'
    void desk.finish(`  ${code} `)
    void desk.finish(code)
    await settled()
    expect(server.count('finishAiAccount')).toBe(1)
    expect(server.last('finishAiAccount').params).toEqual({ id: 's1', attempt: 't1', code })
    expect(desk.finishing).toBe(true)
    const { line: _line, ...kept } = desk as unknown as { line: unknown }
    expect(JSON.stringify(kept)).not.toContain(code)
    server.last('finishAiAccount').ok({ plan: 'max' })
    await settled()
    expect(desk.step).toEqual({ kind: 'connected', plan: 'max' })
  })

  test('nothing goes without a code, nor where the page asks for the one shown here', async () => {
    const { server, desk } = await started(waiting())
    await desk.finish('  ')
    expect(server.methods).not.toContain('finishAiAccount')
    const device = await started(waiting('t1', { userCode: 'ABCD' }))
    await device.desk.finish('x')
    expect(device.server.methods).not.toContain('finishAiAccount')
  })

  test('a code refused ends the attempt, and starting again keeps the account', async () => {
    const { server, desk } = await started(waiting())
    void desk.finish('errado')
    await settled()
    server.last('finishAiAccount').fail(no(false))
    await settled()
    expect(desk.step).toEqual({ kind: 'failed', reason: 'refused', said: 'não' })
    expect(desk.finishing).toBe(false)
    void desk.retry()
    await settled()
    expect(server.last('signInAiAccount').params).toEqual({ id: 's1' })
    server.last('signInAiAccount').ok(waiting('t2'))
    await settled()
    expect(desk.step.kind).toBe('waiting')
  })

  test('the poll does not end what the code is still deciding', async () => {
    const { server, desk } = await started(waiting())
    void desk.finish('codigo')
    await settled()
    await vi.advanceTimersByTimeAsync(3000)
    expect(server.count('aiAccountSignIn')).toBe(0)
    server.last('finishAiAccount').ok({})
    await settled()
    expect(desk.step.kind).toBe('connected')
  })

  test('a code whose answer never came leaves it in doubt, never refused', async () => {
    const { server, desk } = await started(waiting())
    void desk.finish('codigo')
    await settled()
    server.last('finishAiAccount').fail(no(true))
    await settled()
    expect([desk.step.kind, desk.finishing, desk.unanswered]).toEqual(['waiting', true, true])
    await poll(server, waiting())
    expect(desk.finishing).toBe(true)
    await poll(server, null)
    expect(desk.step).toEqual({ kind: 'inDoubt' })
  })

  test('one the server no longer has is over', async () => {
    const { server, desk } = await started(waiting())
    await poll(server, null)
    expect(desk.step).toEqual({ kind: 'failed', reason: 'expired', said: null })
  })

  test('why it failed comes from the server', async () => {
    const { server, desk } = await started()
    await poll(server, { attempt: 't1', state: 'failed', reason: 'managed' })
    expect(desk.step).toEqual({ kind: 'failed', reason: 'managed', said: null })
  })
})

describe('leaving a sign-in', () => {
  test('cancels it once, and stops asking', async () => {
    const { server, desk } = await started(waiting())
    void desk.leave()
    void desk.leave()
    await settled()
    expect(server.count('cancelAiAccount')).toBe(1)
    expect(server.last('cancelAiAccount').params).toEqual({ id: 's1', attempt: 't1' })
    await vi.advanceTimersByTimeAsync(5000)
    expect(server.methods).not.toContain('aiAccountSignIn')
  })

  test('before the account came, cancels it when it comes', async () => {
    const server = new Server()
    const desk = new SignInDesk(server)
    void desk.connect('anthropic', 'Claude de Ana')
    await settled()
    let left = false
    void desk.leave().then(() => { left = true })
    await settled()
    expect([left, server.methods]).toEqual([false, ['connectAiAccount']])
    server.last('connectAiAccount').ok({ id: 's1', signIn: waiting() })
    await settled()
    expect(server.last('cancelAiAccount').params).toEqual({ id: 's1', attempt: 't1' })
    expect(left).toBe(false)
    server.last('cancelAiAccount').ok(null)
    await settled()
    expect(left).toBe(true)
  })

  test('between two names, makes no other', async () => {
    const server = new Server()
    const desk = new SignInDesk(server)
    void desk.connect('anthropic', 'Claude de Ana')
    await settled()
    void desk.leave()
    server.last('connectAiAccount').fail(no(false, 'name-taken'))
    await settled()
    expect(server.methods).toEqual(['connectAiAccount'])
  })

  test('another account waits for the cancel of this one', async () => {
    const { server, desk } = await started(waiting())
    void desk.leave()
    void desk.connect('openai', 'ChatGPT de Ana')
    await settled()
    expect(server.count('connectAiAccount')).toBe(1)
    server.last('cancelAiAccount').fail(no(true))
    await settled()
    expect(server.last('connectAiAccount').params).toEqual({ provider: 'openai', name: 'ChatGPT de Ana' })
  })

  test('a late answer of what was left changes nothing', async () => {
    const { server, desk } = await started(waiting())
    void desk.finish('codigo')
    await settled()
    void desk.leave()
    await settled()
    server.last('finishAiAccount').ok({ plan: 'max' })
    await settled()
    expect(desk.step.kind).not.toBe('connected')
  })
})

test('signing in again starts from the account there is', async () => {
  const server = new Server()
  const desk = new SignInDesk(server)
  void desk.again({ id: 's9', provider: 'xai', name: 'Grok de Ana' })
  await settled()
  expect(server.asked.map((a) => [a.method, a.params])).toEqual([['signInAiAccount', { id: 's9' }]])
  expect([desk.provider, desk.name]).toEqual(['xai', 'Grok de Ana'])
  server.last('signInAiAccount').fail(no(false))
  await settled()
  expect(desk.step).toEqual({ kind: 'refused', why: 'não' })
  void desk.retry()
  await settled()
  expect(server.count('signInAiAccount')).toBe(2)
})
