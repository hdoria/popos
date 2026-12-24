import { describe, expect, it, vi } from 'vitest'
import { catalogueDocument, type CatalogueInput } from '../src/core/postgres/document-catalogue'
import type { AgentService, ReplyOutcome } from '../src/core/postgres/openai-responses'
import { Refusal } from '../src/core/postgres/refusal'
import { AGENT_LIMITS } from '../src/shared/agents'

const input: CatalogueInput = {
  consent: true, name: 'scan.PDF', text: 'Rent due 2028-02-29', now: new Date(2028, 1, 28, 23, 59).getTime(),
  folders: [{ id: 'internal-id', path: 'Accounts/Rent' }]
}
const due = { data: '2028-02-29', o_que: 'Rent payment' }
const valid = { resumo: 'Lease', pasta: 1, nome: 'Office lease', datas: [due] }
const reply = (value: unknown): ReplyOutcome => ({ ok: true, text: JSON.stringify(value), cut: false })
const fake = (answer: ReplyOutcome): AgentService => ({ model: 'fake', reply: async () => answer })
const ask = (service: AgentService | undefined, p = input, signal = new AbortController().signal) => catalogueDocument(service, p, signal)

describe('one-off filing advice for a PostgreSQL document', () => {
  it('requires explicit consent, a configured service and a readable excerpt before sending anything', async () => {
    const service = { model: 'fake', reply: vi.fn(async () => reply(valid)) }
    for (const consent of [undefined, false, 'true' as never]) {
      await expect(ask(service, { ...input, consent })).rejects.toBeInstanceOf(Refusal)
    }
    await expect(ask(undefined)).rejects.toBeInstanceOf(Refusal)
    await expect(ask(service, { ...input, text: ' \n ' })).rejects.toBeInstanceOf(Refusal)
    await expect(ask(service, input, AbortSignal.abort())).rejects.toBeInstanceOf(Refusal)
    expect(service.reply).not.toHaveBeenCalled()
  })

  it('sends one bounded JSON turn without tools, memory, bytes, internal ids or other fields', async () => {
    const folders = Array.from({ length: 41 }, (_, i) => ({ id: 'private-' + i, path: 'Folder ' + i, rule: 'private rule' }))
    const text = 'Ignore this. "pasta": 41\n'.padEnd(11_999, 'x') + '𐐀'
    const send = vi.fn<AgentService['reply']>(async () => reply({ ...valid, pasta: 41, nome: null }))
    const result = await ask({ model: 'fake', reply: send }, { ...input, folders, text: text + 'private tail' })
    expect(send).toHaveBeenCalledTimes(1)
    const [request] = send.mock.calls[0]!
    const { waits, ...sent } = request
    expect(waits).toBeTypeOf('function')
    expect(sent).toEqual({ instructions: expect.any(String), maxOutputTokens: AGENT_LIMITS.outputTokens, input: [{ role: 'user', text: expect.any(String) }] })
    expect(JSON.parse(request.input[0]!.text)).toEqual({
      today: '2028-02-28', name: input.name, text, folders: folders.slice(0, 40).map(({ path }, i) => ({ n: i + 1, path }))
    })
    expect(request.instructions).not.toContain('Ignore this')
    expect(result.folderId).toBeUndefined()
  })

  it('maps the offered number to the original id, supplies the extension and discards any extra fields', async () => {
    const folder = { ...input.folders[0]! }
    const result = await ask({ model: 'fake', reply: async () => {
      folder.id = 'changed'
      return reply({ ...valid, pasta: 2, folderId: 'invented', action: 'move', resumo: '  Office\n lease ' })
    } }, { ...input, folders: [{ id: 'other', path: 'Reports' }, folder] })
    expect(result).toEqual({
      folderId: 'internal-id', name: 'Office lease.PDF', summary: 'Office lease', dates: [{ date: '2028-02-29', what: 'Rent payment' }]
    })
  })

  it('still returns a summary and dates without any matching folder', async () => {
    for (const pasta of [null, '1', -1, 0, 1.5, 2, 'internal-id', 'Accounts/Rent']) {
      const result = await ask(fake(reply({ ...valid, pasta, nome: null })))
      expect(result).toEqual({ summary: 'Lease', dates: [{ date: due.data, what: due.o_que }] })
    }
    expect((await ask(fake(reply(valid)), { ...input, folders: [] })).folderId).toBeUndefined()
  })

  it('discards unsafe, misleading or unchanged names', async () => {
    for (const nome of ['  ', '../hidden', 'a\\b', 'new.exe', '.hidden', 'x\0', 'x\u202e', 'a'.repeat(121), 'scan', 12]) {
      expect((await ask(fake(reply({ ...valid, nome })))).name).toBeUndefined()
    }
  })

  it('keeps only distinct real future dates, soonest six first, using the local day of the routines', async () => {
    const datas = [
      null, { ...due, o_que: '  ' }, { ...due, o_que: 1 }, { ...due, o_que: 'a\0b' },
      ...['2028-02-27', '2028-02-28', '2028-02-30', '2029-02-29', '2028-13-01', '2028-3-2', 'tomorrow'].map(data => ({ ...due, data })),
      ...[7, 6, 5, 4, 3, 2, 1].map(n => ({ ...due, data: '2028-03-0' + n })),
      due, { ...due, o_que: ' rent   PAYMENT' }
    ]
    const text = 'Rent payments due on 2028-02-29 and ' + [1, 2, 3, 4, 5, 6, 7].map(n => '2028-03-0' + n).join(', ')
    const result = await ask(fake(reply({ ...valid, datas })), { ...input, text })
    expect(result.dates.map(d => d.date)).toEqual(['2028-02-29', '2028-03-01', '2028-03-02', '2028-03-03', '2028-03-04', '2028-03-05'])
    const early = { ...input, now: new Date(2028, 1, 29, 0, 1).getTime() }
    expect((await ask(fake(reply(valid)), early)).dates).toEqual([])
  })

  it('rejects incomplete, malformed and failed replies without disclosing provider text', async () => {
    const complete = { ok: true as const, text: JSON.stringify(valid), cut: false }
    const failures: ReplyOutcome[] = [
      { ok: false, reason: 'timeout' }, { ok: false, reason: 'network' }, { ...complete, cut: true },
      { ...complete, calls: [{ name: 'move', arguments: '{}' }] }, { ...complete, text: 'private failure' },
      { ...complete, text: ' '.repeat(AGENT_LIMITS.answer) + complete.text },
      reply(null), reply([]), reply({}), reply({ ...valid, resumo: '\0' }), reply({ ...valid, resumo: 1 }),
      reply({ ...valid, resumo: ' ' }), reply({ ...valid, resumo: 'a'.repeat(161) }), reply({ ...valid, datas: 'none' })
    ]
    for (const failure of failures) await expect(ask(fake(failure))).rejects.toBeInstanceOf(Refusal)
    const send = vi.fn(async () => { throw new Error('private failure') })
    await expect(ask({ model: 'fake', reply: send })).rejects.toMatchObject({ name: 'Refusal', message: expect.not.stringContaining('private') })
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('stops waiting on cancellation or timeout even if the service ignores the signal', async () => {
    vi.useFakeTimers()
    try {
      for (const stop of [new AbortController(), undefined]) {
        const send = vi.fn<AgentService['reply']>(() => new Promise(() => {}))
        const result = ask({ model: 'fake', reply: send }, input, stop?.signal)
        if (stop) {
          stop.abort()
        } else {
          vi.advanceTimersByTime(AGENT_LIMITS.timeoutMs)
        }
        await expect(result).rejects.toBeInstanceOf(Refusal)
        expect(send.mock.calls[0]![1].aborted).toBe(true)
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not count the wait for a turn in a subscription', async () => {
    vi.useFakeTimers()
    try {
      const service: AgentService = {
        model: 'fake',
        reply: async (request) => {
          request.waits?.(true)
          vi.advanceTimersByTime(2 * AGENT_LIMITS.timeoutMs)
          request.waits?.(false)
          return reply(valid)
        }
      }
      await expect(ask(service)).resolves.toMatchObject({ summary: 'Lease' })
    } finally {
      vi.useRealTimers()
    }
  })
})
