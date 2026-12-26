import { randomUUID } from 'expo-crypto'
import { Directory, File, Paths } from 'expo-file-system'

const root = (...inside: string[]) => new Directory(Paths.cache, 'agent-export', ...inside)

/** How long the file stays after the chooser gives control back: the app that took it may still be reading. */
const GRACE = 60_000

/**
 * Every file of agents written to be shared: none stays after the person signs out, for the next one, or
 * for when the app opens again (GRACE doesn't run while the app is in the background).
 */
export function eraseExports(): void {
  const folder = root()
  if (folder.exists) folder.delete()
}

/** A file of agents on disk, only for the system to share it. `erase` takes it out, and no other: one shared before may still be read. */
export function writeExport(name: string, text: string): { readonly file: File; erase(): void } {
  const folder = root(randomUUID())
  folder.create({ intermediates: true, idempotent: true })
  const file = new File(folder, name)
  file.create({ overwrite: true })
  file.write(text)
  return {
    file,
    erase: () => {
      if (folder.exists) folder.delete()
    },
  }
}

/** Writes the file, has the system share it, and takes it out a while later. */
export async function shareExport(name: string, text: string, share: (file: File) => Promise<void>): Promise<void> {
  const out = writeExport(name, text)
  try {
    await share(out.file)
  } finally {
    setTimeout(out.erase, GRACE)
  }
}
