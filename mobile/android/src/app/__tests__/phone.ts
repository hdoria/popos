/**
 * What the app takes from the phone, in memory: its files, its storage and its notifications. One module stands for all
 * of the phone's packages, here and in the root's tests against a real server (test/helpers/phone-app.ts).
 */

/** Every file, by its path. */
export const disk = new Map<string, string>()
/** What is kept outside the files: the texts not sent yet. */
export const storage = new Map<string, string>()
/** The notifications in the phone's list. */
export const notifications = new Map<string, Record<string, unknown>>()

/** The app a file is picked from: the size its open file has, whether it opens, and how many are open. */
export const provider: { closed: boolean; open: number; size: number | null } = { closed: false, open: 0, size: 0 }

export class Directory {
  readonly path: string
  constructor(...path: string[]) {
    this.path = path.join('/')
  }
  get exists(): boolean {
    return this.list().length > 0
  }
  create(): void {}
  list(): File[] {
    return [...disk.keys()].filter((p) => p.startsWith(this.path + '/')).map((p) => new File(this, p.slice(this.path.length + 1)))
  }
  delete(): void {
    for (const f of this.list()) f.delete()
  }
}

export class File {
  constructor(
    readonly folder: Directory,
    public name: string,
  ) {}
  get path(): string {
    return this.folder.path + '/' + this.name
  }
  get exists(): boolean {
    return disk.has(this.path)
  }
  /** What the phone says when the app a file comes from gives no size. */
  get size(): number {
    return 0
  }
  open(): { size: number | null; close(): void } {
    if (provider.closed) throw new Error('no handle')
    provider.open += 1
    return { size: provider.size, close: () => void (provider.open -= 1) }
  }
  create(): void {}
  write(value: string): void {
    this.writeSync(value)
  }
  writeSync(value: string): void {
    disk.set(this.path, value)
  }
  textSync(): string {
    const text = disk.get(this.path)
    if (text === undefined) throw new Error('no such file')
    return text
  }
  moveSync(other: File): void {
    other.writeSync(this.textSync())
    this.delete()
    this.name = other.name
  }
  delete(): void {
    disk.delete(this.path)
  }
}

export const FileMode = { ReadOnly: 'r' }
export const Paths = { cache: 'cache', document: 'doc' }

export const randomUUID = (): string => crypto.randomUUID()

export const getLocales = (): { languageCode: string; languageTag: string; decimalSeparator: string }[] => [
  { languageCode: 'pt', languageTag: 'pt-BR', decimalSeparator: ',' },
]

export const Platform = { OS: 'android' }
export const AndroidImportance = { NONE: 0, HIGH: 4 }
export const getPermissionsAsync = async (): Promise<{ granted: boolean }> => ({ granted: true })
export const getNotificationChannelAsync = async (): Promise<{ importance: number }> => ({ importance: AndroidImportance.HIGH })
export const setNotificationChannelAsync = async (): Promise<void> => {}
export const getDevicePushTokenAsync = async (): Promise<{ type: string; data: null }> => ({ type: 'none', data: null })
export const addPushTokenListener = (): { remove(): void } => ({ remove: () => {} })
export const scheduleNotificationAsync = async (asked: { identifier: string; content: { data: Record<string, unknown> } }): Promise<void> => {
  notifications.set(asked.identifier, asked.content.data)
}
export const getPresentedNotificationsAsync = async (): Promise<{ request: { identifier: string; content: { data: Record<string, unknown> } } }[]> =>
  [...notifications].map(([identifier, data]) => ({ request: { identifier, content: { data } } }))
export const dismissNotificationAsync = async (identifier: string): Promise<void> => {
  notifications.delete(identifier)
}

export default {
  getItem: async (key: string): Promise<string | null> => storage.get(key) ?? null,
  setItem: async (key: string, value: string): Promise<void> => {
    storage.set(key, value)
  },
  multiRemove: async (keys: string[]): Promise<void> => {
    for (const key of keys) storage.delete(key)
  },
}
