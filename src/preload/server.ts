import { contextBridge, ipcRenderer } from 'electron'

// A server's page in the app's window (src/main/servers.ts) gets only this: hand the app a
// notification to show as its own, and hear where its click goes. Nothing else of this computer.
contextBridge.exposeInMainWorld('tucanoDesktop', {
  notify: (note: unknown): void => ipcRenderer.send('server:notify', note),
  onOpen: (cb: (note: unknown) => void): void => {
    ipcRenderer.on('server:open', (_e, note: unknown) => cb(note))
  },
  // The app's own updates: with a server on screen its page is the only one there to say a new
  // version is ready. It reads the state and asks for a look; putting the version in is asked of
  // the person by the app itself (src/main/index.ts), never done on the page's word alone.
  updateState: (): Promise<unknown> => ipcRenderer.invoke('server:update-state'),
  onUpdate: (cb: (state: unknown) => void): void => {
    ipcRenderer.on('server:update', (_e, state: unknown) => cb(state))
  },
  checkUpdates: (): void => ipcRenderer.send('server:update-check'),
  // Back to this computer's Tucano, on Settings › Servers: where it's lent to the server.
  openLending: (): void => ipcRenderer.send('server:lend'),
  // The way back, in the page's own workspace menu: this computer's workspaces and the servers
  // (DesktopPlaces), told again when they change; where to go, picked there; and whether the page draws
  // it now (then the app's bar over it goes away). os: for the window's buttons, on a Mac, over the page.
  places: (): Promise<unknown> => ipcRenderer.invoke('server:places'),
  onPlaces: (cb: () => void): (() => void) => {
    const listener = (): void => cb()
    ipcRenderer.on('server:places', listener)
    return () => ipcRenderer.removeListener('server:places', listener)
  },
  go: (place: unknown): void => ipcRenderer.send('server:go', place),
  own: (on: boolean): void => ipcRenderer.send('server:own', on),
  // This server's workspace name and picture, for the other servers' pages to show it by.
  face: (face: unknown): void => { ipcRenderer.send('server:face', face) },
  os: process.platform,
  // Calls: this app gives the server's page the camera. One from before it doesn't say so (renderer/src/call-devices.ts).
  camera: true,
  // The app's window closed, and no camera stays on (src/main/camera-off.ts). A page that was opening again just then
  // wasn't told, and hears it as it starts listening.
  onWindowClosed: (off: () => void): (() => void) => {
    let listening = true
    const listener = (): void => {
      off()
    }
    ipcRenderer.on('server:window-closed', listener)
    // The answer may get here after they touched the page, and turned the camera on: it is old by then.
    let touched = false
    const touch = (): void => {
      touched = true
    }
    const ask = async (): Promise<void> => {
      addEventListener('pointerdown', touch, true)
      addEventListener('keydown', touch, true)
      try {
        const held: unknown = await ipcRenderer.invoke('server:camera-held')
        if (held === true && listening && !touched) {
          off()
        }
      } finally {
        removeEventListener('pointerdown', touch, true)
        removeEventListener('keydown', touch, true)
      }
    }
    ask().catch(() => {
      // The app refuses the camera all the same.
    })
    return () => {
      listening = false
      ipcRenderer.removeListener('server:window-closed', listener)
    }
  },
  installUpdate: (): void => ipcRenderer.send('server:update-install')
})
