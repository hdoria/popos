// What a message can carry besides its text: images and files, picked, pasted or dropped. The
// conversation's composer and the Team page's ask box share it, so both take the same things.
import { L } from '../../../shared/lang'
import { withMessage } from '../../../shared/attach'
import { decodedLength, MESSAGE_ATTACHMENTS } from '../../../shared/message-attachments'
import { onPostgres } from '../served'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type SetStateAction, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { IMAGE_MIMES, MAX_FILE_BYTES, MAX_FILES_PER_MESSAGE, MAX_IMAGES_PER_MESSAGE, type FileUpload, type ImageUpload } from '../../../shared/types'
import { Icon } from './ui'

// Images go to the models as they are when small; big ones are scaled down
// (longest side MAX_SIDE) and re-encoded, so any screenshot or photo fits.
export const MAX_SIDE = 2000
export const MAX_RAW = 3_700_000 // base64 under the models' 5 MB

// An image (with what shows it) or, in the app, any other file: `url` empty, its text goes to the agents.
export type Attached = ImageUpload & { url: string; size?: number }
export const isFile = (a: Attached): boolean => !a.url

export const dataUrlOf = (blob: Blob): Promise<string> =>
  new Promise((ok, fail) => {
    const r = new FileReader()
    r.onload = () => ok(String(r.result))
    r.onerror = () => fail(r.error)
    r.readAsDataURL(blob)
  })

export async function prepareFile(file: File): Promise<Attached | string> {
  if (file.size === 0) return L('ui.attachments.nameIsEmpty', { name: file.name })
  if (file.size > MAX_FILE_BYTES) return L('ui.attachments.nameIsOverMaxfilebytesMb', { name: file.name, maxFileBytes: MAX_FILE_BYTES / 1024 / 1024 })
  try {
    const url = await dataUrlOf(file)
    return { name: file.name || L('ui.attachments.file'), mime: file.type || 'application/octet-stream', data: url.slice(url.indexOf(',') + 1), url: '', size: file.size }
  } catch {
    return L('ui.attachments.nameCouldntBeOpened', { name: file.name })
  }
}

export async function prepareImage(file: File): Promise<Attached | string> {
  if (!file.type.startsWith('image/')) return L('ui.attachments.nameIsntAnImage', { name: file.name })
  try {
    const src = await dataUrlOf(file) // the page's CSP takes data: images, not blob:
    const img = new Image()
    img.src = src
    await img.decode()
    const side = Math.max(img.naturalWidth, img.naturalHeight)
    let blob: Blob = file
    if (!IMAGE_MIMES.includes(file.type) || side > MAX_SIDE || file.size > MAX_RAW) {
      const k = Math.min(1, MAX_SIDE / side)
      const canvas = document.createElement('canvas')
      canvas.width = Math.round(img.naturalWidth * k)
      canvas.height = Math.round(img.naturalHeight * k)
      canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height)
      const encode = (type: string, q?: number): Promise<Blob | null> => new Promise((ok) => canvas.toBlob(ok, type, q))
      blob = (file.type === 'image/png' && (await encode('image/png'))) || file
      if (blob === file || blob.size > MAX_RAW) blob = (await encode('image/jpeg', 0.88)) ?? file
    }
    if (blob.size > MAX_RAW) return L('ui.attachments.nameIsTooBig', { name: file.name })
    const url = blob === file ? src : await dataUrlOf(blob)
    return { name: file.name || L('ui.attachments.image'), mime: blob.type, data: url.slice(url.indexOf(',') + 1), url, size: blob.size }
  } catch {
    return L('ui.attachments.nameCouldntBeOpenedTrySaving', { name: file.name })
  }
}

// A phone or a tablet: focusing the message field there raises the keyboard over the
// conversation, so it only takes the focus when the person taps it.
export const touchScreen = (): boolean => typeof matchMedia === 'function' && matchMedia('(hover: none) and (pointer: coarse)').matches

// What a paste attaches. Copying text from a spreadsheet, a page or a document often brings a
// picture of it too: that pastes as the text, not as an image the person never meant to send.
// A file copied in Finder or Explorer comes with its name as the text, and still attaches.
export function pastedFiles(files: File[], text: string, server: boolean): File[] {
  const usable = files.filter((f) => server || f.type.startsWith('image/'))
  const typed = text.trim()
  if (!usable.length || !typed) return usable
  const names = new Set(files.map((f) => f.name))
  return typed.split(/\r?\n/).every((line) => names.has(line.trim().split('/').pop() ?? '')) ? usable : []
}

// What goes to sendMessage: pictures as they are, files by name and content.
export function uploadsOf(items: Attached[]): { images: ImageUpload[]; files: FileUpload[] } {
  return {
    images: items.filter((a) => !isFile(a)).map(({ name, mime, data }) => ({ name, mime, data })),
    files: items.filter(isFile).map(({ name, data }) => ({ name, data }))
  }
}

const itemBytes = (item: Attached): number => item.size ?? decodedLength(item.data)
const totalBytes = (items: Attached[]): number => items.reduce((sum, item) => sum + itemBytes(item), 0)

// Picker, paste, drop and "send to prompt" all reserve space in the same draft.
function appendAttachment(items: Attached[], item: Attached, limits?: typeof MESSAGE_ATTACHMENTS): string | undefined {
  if (limits) {
    if (items.length >= limits.count) return L('ui.attachments.upToMaxfilespermessageFiles', { maxFilesPerMessage: limits.count })
    const size = itemBytes(item)
    if (size > limits.bytes || totalBytes(items) + size > limits.total) return L('ui.attachments.nameIsTooBig', { name: item.name })
  } else {
    const count = items.filter((a) => isFile(a) === isFile(item)).length
    if (isFile(item) && count >= MAX_FILES_PER_MESSAGE) return L('ui.attachments.upToMaxfilespermessageFiles', { maxFilesPerMessage: MAX_FILES_PER_MESSAGE })
    if (!isFile(item) && count >= MAX_IMAGES_PER_MESSAGE) return L('ui.attachments.upToMaximagespermessageImages', { maxImagesPerMessage: MAX_IMAGES_PER_MESSAGE })
  }
  items.push(item)
}

// A draft owns outstanding reads, uploads and the send acknowledgement. Keeping these together
// lets a completion update its original conversation even after the field has been unmounted.
type DraftState = { text: string; items: Attached[]; pending: number; note: string; sending: boolean }
const empty = (): DraftState => ({ text: '', items: [], pending: 0, note: '', sending: false })
// Remember a send across a reconnect without persisting the names or bytes of the files.
// Reselecting the same files may produce new objects and blob URLs.
// `personalDocs`: the attempt carried the person's leave to read their personal Documents, so the same request asked
// again is the same only with the same choice. `searchWeb`: the same, of having the agents search the web.
export type KeptDraft = { text: string; clientId?: string; uploadHash?: string; personalDocs?: true; searchWeb?: true }
type Attempt = KeptDraft & { clientId: string }
interface Choices { personalDocs: boolean; searchWeb: boolean }
const requestOf = (text: string, hash: string | undefined, { personalDocs, searchWeb }: Choices): KeptDraft =>
  ({ text, ...(hash ? { uploadHash: hash } : {}), ...(personalDocs ? { personalDocs } : {}), ...(searchWeb ? { searchWeb } : {}) })
const sameRequest = (a: KeptDraft, b: KeptDraft): boolean =>
  a.text === b.text && a.uploadHash === b.uploadHash && a.personalDocs === b.personalDocs && a.searchWeb === b.searchWeb

async function uploadHash(uploads: ReturnType<typeof uploadsOf>, shareFiles: boolean | 'any'): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(shareFiles === false ? uploads : { ...uploads, shareFiles }))
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, '0')).join('')
}

export class MessageDraft {
  private state = empty()
  private listeners = new Set<() => void>()
  // Pressing send again on what didn't go (the same text and the same attachments) is the same send asked again,
  // with the same id: if the first one was written and only its answer was lost, the server writes it once. Anything
  // else, or anything after a send that went, is a new send with a new id, even with the same words. Nothing here
  // sends again by itself.
  private attempt: Attempt | undefined
  read = (): DraftState => this.state
  // The person changed a choice that travels with the send (their personal Documents): whatever follows is a new
  // request, with an id of its own, even if they change it back.
  forgetAttempt = (): void => { this.attempt = undefined }
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  private update(patch: Partial<DraftState>): void {
    this.state = { ...this.state, ...patch }
    this.listeners.forEach((fn) => fn())
  }
  setText = (text: SetStateAction<string>): void => this.update({ text: typeof text === 'function' ? text(this.state.text) : text })
  setItems = (items: SetStateAction<Attached[]>): void => this.update({ items: typeof items === 'function' ? items(this.state.items) : items })
  setNote = (note: string): void => this.update({ note })

  async send(deliver: (text: string, uploads: ReturnType<typeof uploadsOf>, clientId: string) => Promise<boolean>, shareFiles: boolean | 'any' = false, personalDocs = false, searchWeb = false): Promise<boolean> {
    const { text, items, pending, sending } = this.state
    if (pending || sending || (!text.trim() && !items.length)) return false
    this.update({ sending: true })
    try {
      const uploads = uploadsOf(items)
      const hash = items.length ? await uploadHash(uploads, shareFiles) : undefined
      const previous = this.attempt
      const request = requestOf(text, hash, { personalDocs, searchWeb })
      const attempt = previous && sameRequest(previous, request) ? previous : { ...request, clientId: crypto.randomUUID() }
      this.attempt = attempt
      if (!(await deliver(text, uploads, attempt.clientId))) return false
      if (this.attempt === attempt) this.attempt = undefined
      // Preserve edits made while the acknowledgement was in flight.
      this.update({
        text: this.state.text === text ? '' : this.state.text,
        items: this.state.items.filter((a) => !items.includes(a)),
        ...(this.state.pending ? {} : { note: '' })
      })
      return true
    } finally {
      this.update({ sending: false })
    }
  }

  kept(): KeptDraft {
    const { text } = this.state
    return this.attempt?.text === text ? { ...this.attempt } : { text }
  }

  restore(kept: KeptDraft): void {
    this.attempt = kept.clientId ? { ...kept, clientId: kept.clientId } : undefined
    this.setText(kept.text)
  }

  // The picker, paste and a drop on a channel use the same limits and destination.
  attach(files: File[]): Promise<void> {
    return onPostgres() ? this.add(files, undefined, MESSAGE_ATTACHMENTS) : this.add(files, window.tucano?.upload)
  }

  // Pictures copied from a reply have already been read.
  addImages(images: Attached[]): number {
    const items = [...this.state.items]
    const before = items.length
    const limits = onPostgres() ? MESSAGE_ATTACHMENTS : undefined
    const errors = images.map((image) => appendAttachment(items, image, limits)).filter(Boolean)
    this.update({ items, note: [...new Set(errors)].join(' ') })
    return items.length - before
  }

  // `upload`: where a file that doesn't fit goes instead (a server's disk). `limits`: what one message may carry at
  // all (PostgreSQL keeps them in the database: src/shared/message-attachments.ts); what is over them is said, not sent.
  async add(files: File[], upload?: Window['tucano']['upload'], limits?: typeof MESSAGE_ATTACHMENTS): Promise<void> {
    if (!files.length) return
    this.update({ pending: this.state.pending + 1, ...(this.state.pending ? {} : { note: '' }) })
    const errors: string[] = []
    try {
      // Avoid reading an entire multi-file drop into memory when only a few can fit.
      if (limits && files.length > limits.count) {
        errors.push(L('ui.attachments.upToMaxfilespermessageFiles', { maxFilesPerMessage: limits.count }))
        return
      }
      const fits = upload ? withMessage(files.map((f) => ({ size: f.type.startsWith('image/') ? 0 : f.size, type: f.type }))) : undefined
      const prepared = await Promise.all(files.map(async (file, i) => {
        if (file.type.startsWith('image/')) return prepareImage(file)
        if (fits && !fits[i]) return null
        if (limits && file.size > limits.bytes) return L('ui.attachments.nameIsOverMaxfilebytesMb', { name: file.name, maxFileBytes: limits.bytes / 1024 / 1024 })
        return prepareFile(file)
      }))
      // Commit the reservation before awaiting any upload. Another batch sees the new total.
      const items = [...this.state.items]
      const remote: File[] = []
      for (const [i, item] of prepared.entries()) {
        if (typeof item === 'string') { errors.push(item); continue }
        if (!item || (upload && !withMessage([{ size: itemBytes(item), type: files[i]!.type }], totalBytes(items))[0])) {
          remote.push(files[i]!)
          continue
        }
        const error = appendAttachment(items, item, limits)
        if (error) errors.push(error)
      }
      this.setItems(items)
      if (upload && remote.length) {
        const sent = await Promise.allSettled(remote.map(async (f) => upload(f, 'message')))
        const lines: string[] = []
        for (const r of sent) {
          if (r.status === 'fulfilled') lines.push(L('ui.attachments.fileSentP', { p: r.value }))
          else errors.push(r.reason instanceof Error ? r.reason.message : String(r.reason))
        }
        if (lines.length) this.setText((text) => [...(text.trim() ? [text.trimEnd()] : []), ...lines].join('\n'))
      }
    } finally {
      this.update({ pending: this.state.pending - 1, note: [this.state.note, ...new Set(errors)].filter(Boolean).join(' ') })
    }
  }
}

export function useAttachments(focus: () => void, draft: MessageDraft) {
  const state = useSyncExternalStore(draft.subscribe, draft.read, draft.read)
  const active = useRef(draft)
  active.current = draft
  const add = useCallback(async (files: File[]): Promise<void> => {
    // On PostgreSQL every file goes with the message, within its limits: there is no server disk to send one to.
    await draft.attach(files)
    if (active.current === draft) focus()
  }, [draft, focus])
  return {
    ...state, note: state.pending ? L('ui.attachments.preparing') : state.note,
    setText: draft.setText, setItems: draft.setItems, setNote: draft.setNote, add,
    uploading: state.pending > 0 || state.sending
  }
}

// A file dragged over the window shows the overlay, and one dropped where `claim` says comes to
// `onFiles` (anywhere else it's only kept from opening in place of the app). True while dragging.
export function useFileDrop(claim: (e: DragEvent) => boolean, onFiles: (files: File[]) => void): boolean {
  const [dragging, setDragging] = useState(false)
  const latest = useRef({ claim, onFiles })
  latest.current = { claim, onFiles }
  useEffect(() => {
    let depth = 0
    const files = (e: DragEvent): boolean => !!e.dataTransfer?.types.includes('Files')
    const enter = (e: DragEvent): void => {
      if (!files(e)) return
      depth++
      setDragging(true)
    }
    const over = (e: DragEvent): void => {
      if (files(e)) e.preventDefault()
    }
    const leave = (e: DragEvent): void => {
      if (files(e) && --depth <= 0) (depth = 0), setDragging(false)
    }
    const drop = (e: DragEvent): void => {
      if (!files(e)) return
      e.preventDefault()
      depth = 0
      setDragging(false)
      if (latest.current.claim(e)) latest.current.onFiles([...(e.dataTransfer?.files ?? [])])
    }
    window.addEventListener('dragenter', enter)
    window.addEventListener('dragover', over)
    window.addEventListener('dragleave', leave)
    window.addEventListener('drop', drop)
    return () => {
      window.removeEventListener('dragenter', enter)
      window.removeEventListener('dragover', over)
      window.removeEventListener('dragleave', leave)
      window.removeEventListener('drop', drop)
    }
  }, [])
  return dragging
}

// What covers the window while a file is dragged over it: where it goes, and who sees it.
export function DropOverlay({ who }: { who: string }): ReactNode {
  return createPortal(
    <div className="drop-overlay">
      <div className="drop-overlay__card">
        <Icon name="image" size={28} />
        <strong>{L('ui.attachments.dropToAttach')}</strong>
        <span className="muted">{who}</span>
      </div>
    </div>,
    document.body
  )
}

// The clip, and the system's file picker it opens.
export function AttachButton({ add }: { add: (files: File[]) => void }): ReactNode {
  const picker = useRef<HTMLInputElement>(null)
  return (
    <>
      <button type="button" className="icon-btn" title={L('ui.attachments.attachAFileOrAnImageOrDrag')} onClick={() => picker.current?.click()}>
        <Icon name="clip" size={15} />
      </button>
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          add([...(e.target.files ?? [])])
          e.target.value = ''
        }}
      />
    </>
  )
}

// The chips above a field: a picture with its thumbnail, a file with its name, each with a way to take it off.
export function AttachedList({ items, onRemove }: { items: Attached[]; onRemove: (index: number) => void }): ReactNode {
  if (!items.length) return null
  return (
    <div className="composer__images">
      {items.map((img, i) =>
        isFile(img) ? (
          <div key={i} className="composer__file" title={img.name}>
            {img.mime.startsWith('video/') ? (
              <span className="composer__file-glyph" role="img" aria-label={L('ui.attachments.video')}><Icon name="play" size={13} /></span>
            ) : (
              <Icon name="clip" size={13} />
            )}
            <span className="composer__file-name">{img.name}</span>
            <button type="button" className="composer__file-x" title={L('ui.attachments.remove')} onClick={() => onRemove(i)}>
              <Icon name="x" size={11} />
            </button>
          </div>
        ) : (
          <div key={i} className="composer__image" title={img.name}>
            <img src={img.url} alt={img.name} />
            <button type="button" className="composer__image-x" title={L('ui.attachments.remove')} onClick={() => onRemove(i)}>
              <Icon name="x" size={11} />
            </button>
          </div>
        )
      )}
    </div>
  )
}
