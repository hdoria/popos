// Test the production HTTP handler with a stand-in for its database read.
// postgres-message-attachments-web covers the real session and channel access.
import { createServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AttachmentDetails, AttachmentFile } from '../src/core/postgres/history'
import { isAttachmentPath, serveAttachment } from '../src/server/postgres-attachments'
import { attachment } from '../src/server/guard'

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e'
const PICTURE = '183d08c8-c908-4afc-a460-21718c0c9d6c'
const OTHER = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
const DOCX = 'Report.docx'
const ACCENTED = 'relatório (png alta).png'
const stored = (file: Omit<AttachmentDetails, 'size'>, text: string): AttachmentFile => ({ ...file, size: Buffer.byteLength(text), data: Buffer.from(text) })
const files = new Map<string, AttachmentFile>([
  [ID, stored({ name: DOCX, kind: 'file', mime: 'application/octet-stream' }, 'PK docx bytes')],
  [PICTURE, stored({ name: ACCENTED, kind: 'image', mime: 'image/png' }, 'png bytes')],
  [OTHER, stored({ name: 'secret.txt', kind: 'text', mime: 'text/plain' }, 'not yours')]
])
const member = { id: 'bia', name: 'Bia', role: 'member', about: '' } as const
let server: Server
let base: string
let allowed = true
// The attachments whose bytes were read.
let read: string[] = []

// The raw path goes out as written: fetch would tidy `..` away before the server ever saw it.
const get = (path: string, method = 'GET'): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> =>
  new Promise((resolve, reject) => {
    const req = request(`${base}${path}`, { path, method }, (res) => {
      const parts: Buffer[] = []
      res.on('data', (c: Buffer) => parts.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts) }))
    })
    req.on('error', reject)
    req.end()
  })

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (!isAttachmentPath(url.pathname)) return void res.writeHead(418).end()
    const mayRead = (who: { id: string }): boolean => allowed && who.id === member.id
    serveAttachment({
      attachmentDetails: async (who, id) => {
        const file = mayRead(who) ? files.get(id) : undefined
        return file && { name: file.name, kind: file.kind, mime: file.mime, size: file.size }
      },
      attachmentFile: async (who, id) => {
        read.push(id)
        return mayRead(who) ? files.get(id) : undefined
      }
    }, req, res, url, member, () => true, error => { throw error })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()))
})

describe('an artifact, downloaded from a server', () => {
  it('comes as an attachment under its real name, with its bytes', async () => {
    const r = await get(`/artifact/${ID}/${encodeURIComponent(DOCX)}?download=1`)
    expect(r.status).toBe(200)
    expect(r.headers['content-type']).toBe('application/octet-stream')
    expect(r.headers['content-disposition']).toBe(`attachment; filename="${DOCX}"; filename*=UTF-8''${DOCX}`)
    expect(r.headers['content-length']).toBe(String('PK docx bytes'.length))
    expect(r.headers['x-content-type-options']).toBe('nosniff')
    expect(r.headers['content-security-policy']).toBe("sandbox; default-src 'none'")
    expect(r.body.toString()).toBe('PK docx bytes')
  })

  it('keeps accents, spaces and parentheses in the name it saves under', async () => {
    const r = await get(`/artifact/${PICTURE}/${encodeURIComponent(ACCENTED)}?download`)
    expect(r.status).toBe(200)
    const cd = String(r.headers['content-disposition'])
    expect(cd).toMatch(/^attachment; filename="relat_rio \(png alta\)\.png"; filename\*=UTF-8''/)
    const encoded = cd.split("filename*=UTF-8''")[1]!
    expect(encoded).not.toMatch(/[ ()'*]/) // RFC 5987: those are escaped too
    expect(decodeURIComponent(encoded)).toBe(ACCENTED)
  })

  it('previews a picture inline under the sandbox policy', async () => {
    const r = await get(`/artifact/${PICTURE}/${encodeURIComponent(ACCENTED)}`)
    expect(r.status).toBe(200)
    expect(r.headers['content-type']).toBe('image/png')
    expect(r.headers['content-security-policy']).toBe("sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'")
    expect(r.headers['content-disposition']).toMatch(/^inline;/)
  })

  it('says what a download would, without reading its bytes, when only the headers are asked for', async () => {
    const path = `/artifact/${PICTURE}/${encodeURIComponent(ACCENTED)}`
    const whole = await get(path)
    read = []
    const head = await get(path, 'HEAD')
    const renamed = await get(`/artifact/${PICTURE}/another.png`, 'HEAD')
    allowed = false
    const refused = await get(path, 'HEAD')
    allowed = true
    expect(read).toStrictEqual([])
    expect(head.status).toBe(200)
    expect(head.body).toHaveLength(0)
    expect(head.headers['content-length']).toBe(String(whole.body.length))
    expect({ ...head.headers, date: '' }).toStrictEqual({ ...whole.headers, date: '' })
    expect(renamed.status).toBe(404)
    expect(refused.status).toBe(404)
  })

  it('is not found for someone who may not see it, download or not', async () => {
    allowed = false
    try {
      expect((await get(`/artifact/${ID}/${encodeURIComponent(DOCX)}?download=1`)).status).toBe(404)
      expect((await get(`/artifact/${ID}/${encodeURIComponent(DOCX)}`)).status).toBe(404)
    } finally {
      allowed = true
    }
  })

  it('requires the exact stored name for that attachment', async () => {
    for (const name of [encodeURIComponent(ACCENTED), `..%2F${OTHER}%2Fsecret.txt`, '..%2F..%2Fserver-token', '%2E%2E%2F%2E%2E%2Fserver-token', '..%5C..%5Cserver-token', 'sub', 'missing.docx', '%E0%A4%A'])
      expect((await get(`/artifact/${ID}/${name}?download=1`)).status, name).toBe(404)
    // A bare `..` or `.` is folded away by the address itself; an id that isn't one, or a deeper
    // path: the server leaves them outside the attachment handler.
    for (const path of [`/artifact/${ID}/..?download=1`, `/artifact/${ID}/%2E%2E?download=1`, `/artifact/${ID}/.?download=1`, '/artifact/../server-token?download=1', `/artifact/${ID}/sub/x?download=1`, '/artifact/not-an-id/x?download=1']) {
      expect((await get(path)).status, path).toBe(418)
    }
  })
})

describe('the attachment header', () => {
  it('lets nothing in a name end the header or add another', () => {
    const h = attachment('a"b\\c\r\nSet-Cookie: x=1.txt')
    expect(h).not.toMatch(/[\r\n]/)
    expect(h.split('filename="')[1]!.split('"')[0]).toBe('a_b_c__Set-Cookie: x=1.txt')
    expect(decodeURIComponent(h.split("filename*=UTF-8''")[1]!)).toBe('a"b\\c\r\nSet-Cookie: x=1.txt')
  })
})
