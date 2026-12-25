// Picking my own picture: a hidden file field, the shrink to a 128 px square, and the save. The same in
// Completo (People › Você) and in Leve (Ajustes › Você). Only my own: no one sets someone else's.
import { useRef, type ReactNode } from 'react'
import { L } from '../../../shared/lang'
import { PICTURE_MAX_CHARS } from '../../../shared/workspace-picture'
import { getState, setMyPicture, toast, updateSettings, useStore, youPerson } from '../store'
import { squarePicture } from '../picture-file'
import { call } from '../rpc'
import { onPostgres, serves } from '../served'
import { MeAvatar } from './ui'

const said = (e: unknown): string => (e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e))

export function useMyPicture(): { field: ReactNode; pick: () => void; clear: () => void; picture: string | undefined } {
  const picture = useStore((s) => youPerson(s)?.picture)
  const input = useRef<HTMLInputElement>(null)
  const field = (
    <input
      ref={input}
      type="file"
      accept="image/png,image/jpeg,image/webp"
      hidden
      onChange={(e) => {
        const file = e.target.files?.[0]
        e.target.value = ''
        if (!file) return
        void squarePicture(file)
          .then((p) => setMyPicture(p))
          .catch((err: unknown) => toast(err instanceof DOMException ? L('ui.personPicture.thatImageDidntOpenTryAnother') : said(err)))
      }}
    />
  )
  return { field, pick: () => input.current?.click(), clear: () => void setMyPicture().catch((e: unknown) => toast(said(e))), picture }
}

// A person by their id, with their picture when they chose one; no id (an agent hidden from me, an
// old message): the initials only.
export function PersonAvatar({ id, initials, size }: { id: string | undefined; initials: string; size?: number }): ReactNode {
  const picture = useStore((s) => (id ? s.people.find((p) => p.id === id)?.picture : undefined))
  return <MeAvatar initials={initials} size={size} picture={picture} />
}

// Me, wherever my own face shows (the org chart's card, a reply I wrote).
export function MyAvatar({ initials, size }: { initials: string; size?: number }): ReactNode {
  const picture = useStore((s) => youPerson(s)?.picture)
  return <MeAvatar initials={initials} size={size} picture={picture} />
}

// All workspace pickers on this page share the latest choice, even across remounts.
let pictureChoice = 0

// On a server, the workspace's own picture (its settings): whoever looks after it picks it. A desktop's
// workspaces keep theirs in Manage workspaces.
export function useWorkspacePicture(): { field: ReactNode; pick: () => void; clear: () => void; picture: string | undefined } {
  const picture = useStore((s) => s.settings.workspacePicture || undefined)
  const input = useRef<HTMLInputElement>(null)
  const postgres = onPostgres()
  const actor = useStore(s => s.you)
  const save = async (choice: number, image?: string): Promise<void> => {
    if (choice !== pictureChoice) return
    if (postgres) {
      // A people refresh can replace the field while the image is being resized.
      const me = youPerson(getState())
      if (!me || me.id !== actor || (me.role !== 'owner' && me.role !== 'admin')) return
      if (!onPostgres() || !serves('setWorkspacePicture') || window.tucano.isSignedOut?.()) return
      await call('setWorkspacePicture', image === undefined ? {} : { picture: image })
      return
    }
    updateSettings({ workspacePicture: image ?? (null as unknown as string) }) // null clears it (settings-patch)
  }
  const field = (
    <input
      ref={input}
      type="file"
      accept="image/png,image/jpeg,image/webp"
      hidden
      onChange={(e) => {
        const file = e.target.files?.[0]
        e.target.value = ''
        if (!file) return
        const choice = ++pictureChoice
        void squarePicture(file, PICTURE_MAX_CHARS)
          .then(image => save(choice, image))
          .catch((err: unknown) => toast(err instanceof DOMException ? L('ui.personPicture.thatImageDidntOpenTryAnother') : said(err)))
      }}
    />
  )
  return { field, pick: () => input.current?.click(), clear: () => void save(++pictureChoice).catch((e: unknown) => toast(said(e))), picture }
}
