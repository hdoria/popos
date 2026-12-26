import { File, FileMode } from 'expo-file-system'
import type { FileSource } from '../core/AgentTransfer'

/** A file the person picked, where it is. Its size is the one the app it comes from says, or the open file's. */
export function pickedSource(picked: { readonly uri: string; readonly size?: number }): FileSource {
  const file = new File(picked.uri)
  // `file.size` is no help: it says 0 when the other app gives none.
  return { size: picked.size || opened(file), bytes: () => file.bytes() }
}

/** The size of the file once open, or null when it comes through a pipe, which has none. */
function opened(file: File): number | null {
  try {
    const handle = file.open(FileMode.ReadOnly)
    try {
      return handle.size || null
    } finally {
      handle.close()
    }
  } catch {
    return null
  }
}
