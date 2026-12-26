import { randomUUID } from 'expo-crypto'
import { Directory, File, Paths } from 'expo-file-system'

const root = (...inside: string[]) => new Directory(Paths.cache, 'agent-export', ...inside)

/** Every file of agents written to be shared: none stays after the person signs out, or for the next one. */
export function eraseExports(): void {
  const folder = root()
  if (folder.exists) folder.delete()
}

/** A file of agents on disk, only for the system to share it. `erase` takes it out when that ends. */
export function writeExport(name: string, text: string): { readonly file: File; erase(): void } {
  eraseExports()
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
