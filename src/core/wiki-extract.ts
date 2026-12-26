// What a file or a link says, as text the wiki's curator can read: PDF (unpdf, no worker),
// Word (mammoth), spreadsheets (exceljs, each sheet a table), CSV, plain text and Markdown;
// a web page through Readability, so only its main content comes along. All in the core,
// nothing leaves the computer except the fetch of the link itself.
import type { Cell, CellValue } from 'exceljs'
import { extname } from 'node:path'
import { L, locale } from '../shared/lang'
import { MAX_WIKI_FILE } from '../shared/rpc-shapes'
import { safeFetch } from './safe-fetch'
import { zipFromBuffer } from './zip'

export const MAX_FILE = MAX_WIKI_FILE
export const MAX_TEXT = 400_000 // characters kept from one source
// A public page's HTML takes many times its size to read, and one with words to keep is far smaller.
export const MAX_PAGE = 5 * 1024 * 1024
const TEXT = new Set(['.txt', '.md', '.markdown', '.json', '.log', '.yml', '.yaml'])
export const ACCEPTS = ['.pdf', '.docx', '.xlsx', '.csv', ...TEXT]

const tidy = (s: string): string => s.replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
const clip = (s: string): string => {
  const t = tidy(s)
  return t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT)}\n\n${L('core.wikiExtract.restOfTheTextWasCut')}` : t
}

// A grid as a Markdown table; a long one keeps its first rows.
function table(rows: string[][], max = 400): string {
  let width = 0
  for (const r of rows) {
    width = Math.max(width, r.length)
  }
  if (!width) return ''
  const cell = (v: string): string => v.replace(/\|/g, '\\|').replace(/\n/g, ' ').trim()
  const pad = (r: string[]): string[] => Array.from({ length: width }, (_, k) => cell(r[k] ?? ''))
  const [head, ...body] = rows
  const lines = [`| ${pad(head!).join(' | ')} |`, `| ${Array(width).fill('---').join(' | ')} |`, ...body.slice(0, max).map((r) => `| ${pad(r).join(' | ')} |`)]
  if (body.length > max) lines.push(L('core.wikiExtract.bodycountMoreRowsLeftOut', { bodyCount: body.length - max }))
  return lines.join('\n')
}

export function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  const sep = (text.split('\n')[0]!.match(/;/g)?.length ?? 0) > (text.split('\n')[0]!.match(/,/g)?.length ?? 0) ? ';' : ','
  let row: string[] = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') (cur += '"'), i++
      else if (ch === '"') quoted = false
      else cur += ch
    } else if (ch === '"') quoted = true
    else if (ch === sep) row.push(cur), (cur = '')
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(cur), rows.push(row), (row = []), (cur = '')
    } else cur += ch
  }
  if (cur || row.length) row.push(cur), rows.push(row)
  return rows.filter((r) => r.some((c) => c.trim()))
}

// A .docx or .xlsx is a zip. Before handing one to a parser, its own table of contents says how big it
// gets once opened: a few kilobytes can unpack into gigabytes and take the whole app down with them.
export const MAX_UNZIPPED = 200 * 1024 * 1024
const MAX_ZIP_ENTRIES = 5000
export function checkZip(data: Buffer): void {
  const tooBig = (): Error => new Error(L('core.wikiExtract.thisFileIsTooBigInsideTo'))
  let end = -1
  for (let k = data.length - 22; k >= 0 && k >= data.length - 22 - 65535; k--) if (data.readUInt32LE(k) === 0x06054b50) { end = k; break }
  if (end < 0) return // not a zip we can read the contents of: the parser says what's wrong with it
  const entries = data.readUInt16LE(end + 10)
  let at = data.readUInt32LE(end + 16)
  if (entries === 0xffff || at === 0xffffffff || entries > MAX_ZIP_ENTRIES) throw tooBig()
  let total = 0
  for (let k = 0; k < entries; k++) {
    if (at + 46 > data.length || data.readUInt32LE(at) !== 0x02014b50) return
    const size = data.readUInt32LE(at + 24)
    if (size === 0xffffffff) throw tooBig()
    total += size
    if (total > MAX_UNZIPPED) throw tooBig()
    at += 46 + data.readUInt16LE(at + 28) + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32)
  }
}

const DAY_MS = 86_400_000
const two = (n: number): string => String(n).padStart(2, '0')
// A cell's number format for what is above zero, and that without its quoted words and what goes in brackets.
const formatOf = (cell: Cell): string => (cell.numFmt ?? '').split(';')[0] ?? ''
const bare = (format: string): string => format.replaceAll(/"[^"]*"|\[[^\]]*\]|\\./gu, '')

// A sheet writes the same few ways in every cell, and what writes one takes memory V8 doesn't count: made again for each
// cell, those of a long sheet took gigabytes.
const days = new Map<string, Intl.DateTimeFormat>()
function dayText(at: Date): string {
  const place = locale()
  const writer = days.get(place) ?? new Intl.DateTimeFormat(place, { timeZone: 'UTC' })
  days.set(place, writer)
  return writer.format(at)
}
const amounts = new Map<string, Intl.NumberFormat>()
function amountText(n: number, options: Intl.NumberFormatOptions): string {
  const place = locale()
  const way = JSON.stringify([place, options])
  const writer = amounts.get(way) ?? new Intl.NumberFormat(place, options)
  amounts.set(way, writer)
  return writer.format(n)
}

// A day of the sheet has no time zone, and ExcelJS gives it at midnight UTC. A time alone comes as a part of the day
// the sheet counts from, and a sum of hours (a format in [h]) as a day after it.
function whenText(at: Date, format: string, from: number): string {
  if (Number.isNaN(at.getTime())) {
    return ''
  }
  const seconds = Math.round((at.getTime() - from) / 1000)
  const clock = (hours: number): string => `${two(hours)}:${two(Math.floor(seconds / 60) % 60)}${seconds % 60 ? `:${two(seconds % 60)}` : ''}`
  if (seconds >= 0 && /\[h+\]/iu.test(format)) {
    return clock(Math.floor(seconds / 3600))
  }
  const time = /[hs]/iu.test(bare(format)) ? clock(Math.floor(seconds / 3600) % 24) : ''
  if (time && seconds >= 0 && seconds < DAY_MS / 1000) {
    return time
  }
  const day = dayText(at)
  return time && seconds % (DAY_MS / 1000) ? `${day} ${time}` : day
}

// A number says it is a percentage or money only by its format. What the format would round off stays, up to cents.
function numberText(n: number, format: string): string {
  const plain = bare(format)
  const { after = '' } = /\.(?<after>[0#?]+)/u.exec(plain)?.groups ?? {}
  // A sheet shows 30 at most; what a number takes here is limited too.
  const minimumFractionDigits = Math.min(after.length, 20)
  const digits = { maximumFractionDigits: Math.max(minimumFractionDigits, 2), minimumFractionDigits }
  if (plain.includes('%')) {
    return amountText(n, { ...digits, style: 'percent' })
  }
  // [$R$-416], "R$" or a bare sign; [$-416] is only a language.
  const money = /\[\$(?<tagged>[^\]-]+)[^\]]*\]|"(?<quoted>[^"]*\p{Sc}[^"]*)"|(?<alone>\p{Sc})(?![^[]*\])/u.exec(format)
  const { tagged, quoted, alone } = money?.groups ?? {}
  const sign = (tagged ?? quoted ?? alone ?? '').trim()
  if (!money || !sign) {
    return String(n)
  }
  const amount = amountText(n, digits)
  return money.index < format.search(/[0#?]/u) ? `${sign} ${amount}` : `${amount} ${sign}`
}

// A spreadsheet's cell as it reads in the sheet. ExcelJS gives an object for formatted text, a link, an error and a
// formula, one inside the other at times. A formula with nothing kept reads as blank, and noResult counts it.
function cellText(v: CellValue, format: string, from: number): string {
  if (v === null || v === undefined) {
    return ''
  }
  if (v instanceof Date) {
    return whenText(v, format, from)
  }
  if (typeof v === 'number') {
    return numberText(v, format)
  }
  if (typeof v !== 'object') {
    return String(v)
  }
  if ('richText' in v) {
    return v.richText.map((r) => r.text).join('')
  }
  if ('error' in v) {
    return v.error
  }
  return cellText('text' in v ? v.text : v.result, format, from)
}

// A formula whose result isn't in the file: never calculated, or an empty text, which ExcelJS doesn't tell apart. In a
// cell formatted as a date, an error or a text comes as a date that isn't one.
const noResult = (v: CellValue): boolean =>
  typeof v === 'object' && v !== null && ('formula' in v || 'sharedFormula' in v) && (v.result === undefined || (v.result instanceof Date && Number.isNaN(v.result.getTime())))

// One page after the other, and none past what is kept: all of them at once, a long PDF took several times the memory.
async function pdfPages(data: Buffer): Promise<string[]> {
  const { getDocumentProxy } = await import('unpdf')
  const pdf = await getDocumentProxy(new Uint8Array(data))
  const pages: string[] = []
  let kept = 0
  for (let n = 1; n <= pdf.numPages && kept <= MAX_TEXT; n += 1) {
    // oxlint-disable-next-line no-await-in-loop -- each one leaves the memory before the next
    const page = await pdf.getPage(n)
    // oxlint-disable-next-line no-await-in-loop -- the same
    const { items } = await page.getTextContent()
    const text = items.map((item) => ('str' in item ? `${item.str}${item.hasEOL ? '\n' : ''}` : '')).join('')
    page.cleanup()
    kept += tidy(text).length
    pages.push(`${L('core.wikiExtract.page')} ${n}\n\n${text}`)
  }
  return pages
}

export async function extractFile(name: string, data: Buffer): Promise<string> {
  if (data.length > MAX_FILE) throw new Error(L('core.wikiExtract.fileIsOverMaxfileMb', { maxFile: MAX_FILE / 1024 / 1024 }))
  const ext = extname(name).toLowerCase()
  if (ext === '.pdf') {
    const pages = await pdfPages(data)
    const out = clip(pages.join('\n\n'))
    if (out.replace(/(Página|Page) \d+/g, '').trim().length < 20) throw new Error(L('core.wikiExtract.thisPdfHasNoTextItMustBe'))
    return out
  }
  if (ext === '.docx') {
    checkZip(data)
    const mammoth = await import('mammoth')
    const { value } = await mammoth.extractRawText({ buffer: data })
    return clip(value)
  }
  if (ext === '.xlsx') {
    checkZip(data)
    const { default: ExcelJS } = await import('exceljs')
    const book = new ExcelJS.Workbook()
    await book.xlsx.load(data as unknown as ArrayBuffer)
    const parts: string[] = []
    const from = book.properties.date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30)
    book.eachSheet((sheet) => {
      const rows: string[][] = []
      let blank = 0
      sheet.eachRow({ includeEmpty: false }, (row) => {
        const cells: string[] = []
        row.eachCell((cell, column) => {
          // What cells were merged into says it once, in the first of them.
          if (cell.isMerged && cell.master !== cell) {
            return
          }
          cells[column - 1] = cellText(cell.value, formatOf(cell), from)
          blank += noResult(cell.value) ? 1 : 0
        })
        if (cells.length) {
          rows.push(cells)
        }
      })
      // Over the table, so it stays when a long text is cut.
      const note = blank ? `${L('core.wikiExtract.formulasWithoutAResult', { n: blank })}\n\n` : ''
      if (rows.length) parts.push(`## ${sheet.name}\n\n${note}${table(rows)}`)
    })
    return clip(parts.join('\n\n'))
  }
  if (ext === '.csv') return clip(table(parseCsv(data.toString('utf8'))))
  if (TEXT.has(ext) || !ext) return clip(data.toString('utf8'))
  throw new Error(L('core.wikiExtract.iCantReadExtFilesYetPdfWord', { ext }))
}

// What has no known kind but reads as plain text (code, a config, a log): no NUL byte and valid UTF-8 at the start.
export const looksLikeText = (data: Buffer): boolean => {
  const head = data.subarray(0, 8192)
  return !head.includes(0) && !head.toString('utf8').includes('\uFFFD')
}

// A file attached to a message, as text for the agent. A .zip is opened in memory: first the list of what's in
// it, then the text of each file extractFile reads (or that is plain text). Every cap is checked against the
// zip's own table of contents before an entry is inflated, and a zip inside the zip is only listed, never opened.
// The wiki and Documents don't take a .zip: they call extractFile.
export const MAX_ZIP_READ = 200 // entries read from one .zip
const IMAGES = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.heic', '.heif', '.bmp', '.tif', '.tiff', '.ico'])
const size = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`)

export async function extractAttachment(name: string, data: Buffer): Promise<string> {
  if (extname(name).toLowerCase() !== '.zip') return extractFile(name, data)
  if (data.length > MAX_FILE) throw new Error(L('core.wikiExtract.fileIsOverMaxfileMb', { maxFile: MAX_FILE / 1024 / 1024 }))
  const zip = zipFromBuffer(data) // throws, saying the zip is broken
  const list: string[] = []
  const parts: string[] = []
  let read = 0
  let unzipped = 0
  let chars = 0
  for (const e of [...zip.entries.values(), ...zip.locked]) {
    const path = e.name.replace(/\\/g, '/')
    if (path.startsWith('__MACOSX/') || /(^|\/)\.DS_Store$/.test(path)) continue
    const ext = extname(path).toLowerCase()
    // Why this one isn't read, decided from the table of contents alone; undefined: read it.
    const skip = (): string | undefined => {
      if (path.startsWith('/') || /^[A-Za-z]:/.test(path) || path.split('/').includes('..')) return L('core.wikiExtract.zipSkipPath')
      if (zip.locked.includes(e)) return L('core.wikiExtract.zipSkipLocked')
      if (ext === '.zip') return L('core.wikiExtract.zipSkipZip')
      if (IMAGES.has(ext)) return L('core.wikiExtract.zipSkipImage')
      if (e.size > MAX_FILE) return L('core.wikiExtract.fileIsOverMaxfileMb', { maxFile: MAX_FILE / 1024 / 1024 })
      if (read >= MAX_ZIP_READ) return L('core.wikiExtract.zipSkipCount', { max: MAX_ZIP_READ })
      if (unzipped + e.size > MAX_UNZIPPED || chars >= MAX_TEXT) return L('core.wikiExtract.zipSkipTotal')
      return undefined
    }
    let why = skip()
    if (!why) {
      read++
      unzipped += e.size
      try {
        const bytes = zip.read(e.name, MAX_FILE)!
        // A kind extractFile reads goes through it (a scanned PDF says why it can't); anything else only as plain text.
        let text: string
        if (ACCEPTS.includes(ext)) text = await extractFile(path, bytes)
        else if (looksLikeText(bytes)) text = bytes.toString('utf8')
        else throw new Error(L('core.wikiExtract.zipSkipBinary'))
        if (text.trim()) {
          parts.push(`## ${path}\n\n${text.trim()}`)
          chars += text.length
        } else why = L('core.wikiExtract.zipSkipEmpty')
      } catch (err) {
        why = (err instanceof Error ? err.message : String(err)).split('\n')[0]!.slice(0, 160)
      }
    }
    list.push(`- ${path} (${size(e.size)})${why ? ` — ${why}` : ''}`)
  }
  if (!list.length) return L('core.wikiExtract.zipIsEmpty')
  return clip([L('core.wikiExtract.zipFiles', { n: list.length }), list.join('\n'), ...parts].join('\n\n'))
}

export type Fetcher = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>

// Server wiki imports accept public web pages and PDFs. Other downloads can be
// binary even if their URL looks like a page. `turn`: waited for with the page
// downloaded, before it is opened. An answer without one waits for nothing.
export function extractPublicPage(url: string, fetcher: Fetcher = safeFetch({ standardPortsOnly: true }), turn?: () => Promise<void>) {
  return extractLink(url, async (address, init) => {
    const response = await fetcher(address, init)
    const type = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    if (type?.startsWith('text/') || type === 'application/xhtml+xml' || type === 'application/pdf') {
      if (response.ok) {
        await turn?.()
      }
      return response
    }
    throw new Error(L('core.postgresWiki.pageUnreadable'))
  }, MAX_PAGE)
}

// A web page's main content, and its title. Fetched through the guard against the inside (see
// safe-fetch) unless the caller passes the plain fetch: the desktop's own person, on their computer.
export async function extractLink(url: string, fetcher: Fetcher = safeFetch(), maxPage = MAX_FILE): Promise<{ title: string; text: string }> {
  if (!/^https?:\/\//i.test(url)) throw new Error(L('core.wikiExtract.linkMustStartWithHttpOrHttps'))
  const res = await fetcher(url, { headers: { 'user-agent': 'Mozilla/5.0 (Tucano wiki)', accept: 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.8' }, signal: AbortSignal.timeout(30_000) })
  if (!res.ok) throw new Error(L('core.wikiExtract.pageAnsweredStatus', { status: res.status }))
  const type = res.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.length > MAX_FILE) throw new Error(L('core.wikiExtract.pageIsOver20Mb'))
  const last = new URL(res.url || url).pathname.split('/').pop() || 'arquivo'
  if (type.includes('pdf')) return { title: decodeURIComponent(last), text: await extractFile(`${last}.pdf`, buf) }
  if (!type.includes('html')) return { title: decodeURIComponent(last), text: clip(buf.toString('utf8')) }
  if (buf.length > maxPage) {
    throw new Error(L('core.postgresWiki.pageUnreadable'))
  }
  const { parseHTML } = await import('linkedom')
  const { Readability } = await import('@mozilla/readability')
  const { document } = parseHTML(buf.toString('utf8'))
  const article = new Readability(document as unknown as Document).parse()
  const title = (article?.title || document.querySelector('title')?.textContent || new URL(url).hostname).trim()
  // Paragraph by paragraph, so the curator sees the shape of the text.
  const html = article?.content ?? document.body?.innerHTML ?? ''
  const { document: doc } = parseHTML(`<!doctype html><html><body>${html}</body></html>`)
  const blocks = [...doc.querySelectorAll('h1,h2,h3,h4,p,li,pre,blockquote,td')].map((e) => {
    const t = (e.textContent ?? '').replace(/\s+/g, ' ').trim()
    if (!t) return ''
    if (/^H\d$/.test(e.tagName)) return `${'#'.repeat(Math.min(4, Number(e.tagName[1]) + 1))} ${t}`
    if (e.tagName === 'LI') return `- ${t}`
    return t
  })
  const text = clip(blocks.filter(Boolean).join('\n\n') || (article?.textContent ?? ''))
  if (text.length < 40) throw new Error(L('core.wikiExtract.iFoundNoTextOnThatPageIt'))
  return { title, text }
}
