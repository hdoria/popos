import { contextBridge, ipcRenderer } from 'electron'

// The desktop client's connection page (src/main/connect-page.ts) gets only this: the servers
// without their tokens, pairing with a link (main asks the person first, naming the server), and
// which server is on screen. Nothing of the legacy app's bridge to a local core.
contextBridge.exposeInMainWorld('tucanoConnect', {
  list: (): Promise<unknown> => ipcRenderer.invoke('servers:list'),
  pair: (link: unknown): Promise<unknown> => ipcRenderer.invoke('connect:pair', link),
  open: (id: unknown): void => ipcRenderer.send('servers:open', id),
  back: (): void => ipcRenderer.send('servers:local'),
  forget: (id: unknown): Promise<unknown> => ipcRenderer.invoke('connect:forget', id),
  onChanged: (cb: () => void): void => {
    ipcRenderer.on('servers', () => cb())
  }
})
