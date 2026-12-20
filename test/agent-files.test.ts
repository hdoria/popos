// Pictures and PDFs a person chooses to send to an agent on PostgreSQL (src/shared/agent-files.ts), without a
// database: which attachments may go and why one is refused, how the server's own OpenAI client puts them in a
// request (as input_image and input_file parts of the calling turn only), that the send's receipt tells a send with
// files for the agent from one without, and that the contract takes the choice only as a boolean. The AI service is
// a transport of the test's own: nothing reaches OpenAI. Made-up files only.
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { contentHash } from '../src/core/postgres/message-receipts'
import { openAiService, type Transport } from '../src/core/postgres/openai-responses'
import { AGENT_FILES, agentFiles } from '../src/shared/agent-files'
import { paramsError } from '../src/shared/rpc-shapes'

const MB = 1024 * 1024
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
const PDF = Buffer.from('%PDF-1.4 a made-up document')

describe('which attachments go to an agent', () => {
  it('takes only pictures and PDFs, in order, and leaves the rest in the chat', () => {
    const out = agentFiles([
      { kind: 'text', size: 10, name: 'notes.txt' },
      { kind: 'image', size: 10, name: 'a.png' },
      { kind: 'file', size: 10, name: 'b.zip' },
      { kind: 'pdf', size: 10, name: 'c.pdf' }
    ])
    expect(out.ok && out.files.map((f) => f.name)).toEqual(['a.png', 'c.pdf'])
  })

  it('refuses nothing to send, too many, one too big and too much in all', () => {
    expect(agentFiles([{ kind: 'csv', size: 1 }])).toEqual({ ok: false, reason: 'nothing' })
    expect(agentFiles(Array.from({ length: AGENT_FILES.count + 1 }, () => ({ kind: 'image', size: 1 })))).toEqual({ ok: false, reason: 'too-many' })
    expect(agentFiles([{ kind: 'pdf', size: AGENT_FILES.bytes + 1 }])).toEqual({ ok: false, reason: 'too-big' })
    expect(agentFiles([{ kind: 'pdf', size: 4 * MB }, { kind: 'image', size: 4 * MB }, { kind: 'image', size: 1 }])).toEqual({ ok: false, reason: 'too-much' })
    expect(agentFiles([{ kind: 'pdf', size: AGENT_FILES.bytes }, { kind: 'image', size: AGENT_FILES.total - AGENT_FILES.bytes }]).ok).toBe(true)
  })
})

describe('what the OpenAI client sends with files', () => {
  const capture = (): { transport: Transport; bodies: Record<string, unknown>[] } => {
    const bodies: Record<string, unknown>[] = []
    const transport: Transport = async (_url, init) => {
      bodies.push(JSON.parse(init.body) as Record<string, unknown>)
      return { status: 200, json: async () => ({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] }) }
    }
    return { transport, bodies }
  }

  it('puts the files on their turn as content parts, inline, and keeps every other turn plain text', async () => {
    const { transport, bodies } = capture()
    const service = openAiService({ TUCANO_OPENAI_API_KEY: 'sk-test-not-a-real-key' }, transport)!
    const out = await service.reply(
      {
        instructions: 'Be brief.',
        maxOutputTokens: 100,
        input: [
          { role: 'user', text: 'earlier question' },
          { role: 'assistant', text: 'earlier answer' },
          {
            role: 'user',
            text: 'what is in these?',
            files: [
              { kind: 'image', name: 'photo.png', mime: 'image/png', data: PNG },
              { kind: 'pdf', name: 'report.pdf', mime: 'application/pdf', data: PDF }
            ]
          }
        ]
      },
      new AbortController().signal
    )
    expect(out).toMatchObject({ ok: true, text: 'ok' })
    expect(bodies[0]).toMatchObject({ store: false })
    expect(bodies[0]!['input']).toEqual([
      { role: 'user', content: 'earlier question' },
      { role: 'assistant', content: 'earlier answer' },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'what is in these?' },
          { type: 'input_image', image_url: `data:image/png;base64,${PNG.toString('base64')}`, detail: 'auto' },
          { type: 'input_file', filename: 'document-2.pdf', file_data: `data:application/pdf;base64,${PDF.toString('base64')}` }
        ]
      }
    ])
  })

  it('never puts files on an assistant turn', async () => {
    const { transport, bodies } = capture()
    const service = openAiService({ TUCANO_OPENAI_API_KEY: 'sk-test-not-a-real-key' }, transport)!
    await service.reply({ instructions: '', maxOutputTokens: 10, input: [{ role: 'assistant', text: 'x', files: [{ kind: 'pdf', name: 'r.pdf', mime: 'application/pdf', data: PDF }] }] }, new AbortController().signal)
    expect(JSON.stringify(bodies[0])).not.toContain('input_file')
  })
})

describe('the receipt and the contract', () => {
  const sent = { text: 'look at this', attachments: [{ id: 'x', kind: 'image' as const, name: 'a.png', mime: 'image/png', data: PNG }] }

  it('keeps the digest of a send without files for the agent as it was, and tells one with them apart', () => {
    const before = createHash('sha256')
      .update(JSON.stringify(['look at this', '', '', '', [['a.png', 'image', 'image/png', createHash('sha256').update(PNG).digest('hex')]]]))
      .digest('hex')
    expect(contentHash(sent)).toBe(before)
    expect(contentHash({ ...sent, shareFiles: false })).toBe(before)
    expect(contentHash({ ...sent, shareFiles: true })).not.toBe(before)
  })

  it('takes shareFiles only as a boolean', () => {
    expect(paramsError('sendMessage', { conversationId: 'c', text: 't', shareFiles: true })).toBeUndefined()
    expect(paramsError('sendMessage', { conversationId: 'c', text: 't' })).toBeUndefined()
    expect(paramsError('sendMessage', { conversationId: 'c', text: 't', shareFiles: 'yes' })).toBeDefined()
  })
})
