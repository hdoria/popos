// The desktop app is a client of servers (docs/desktop-client.md). Its window shows the
// connection page (connect-page.ts), and a paired server's page goes over it in a view of its own
// (servers.ts). Nothing of a local Tucano runs here: no core, no database, no workspaces, no agents,
// and nothing a server's page could use to reach this computer.
import { app, BrowserWindow, clipboard, dialog, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, Menu, nativeImage, type NativeImage, Notification, powerMonitor, protocol, safeStorage, screen, session, shell, Tray } from 'electron'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { L, lang, langOf, setLang } from '../shared/lang'
import { IDENTITY } from '../shared/identity'
import { PRODUCT } from '../shared/product'
import { chirpOf } from '../shared/types'
import { isOutsideLink } from '../shared/links'
import { pairProblem, placeOf, serverFace, serverNote, type DesktopPlaces } from '../shared/servers'
import { electronPasswordStore, onPath } from '../core/platform'
import { CONNECT_CSP, CONNECT_URL, connectPage } from './connect-page'
import { Door } from './door'
import { doorAction, markOf, sealsSafely, thisDoor } from './door-parts'
import { chosenServer } from './server-setting'
import { keepNoCameraList } from './camera-off'
import { BUTTONS_IN_BAR, Servers } from './servers'
import { Updates } from './updates'
import { placement } from './window-placement'

// What people read. The system's side of the app (its data folder, its keychain entry) goes by IDENTITY.name.
const NAME = PRODUCT.displayName
app.setName(IDENTITY.name)
// Opened at login: the window comes without taking the focus.
const background = process.argv.includes('--background')
// Set here and not in the menu entry, so it holds when an update restarts the app. Someone who
// chose a store with --password-store keeps it. The servers' access is sealed with it (safeStorage).
const passwordStore = electronPasswordStore()
if (passwordStore && !app.commandLine.hasSwitch('password-store')) app.commandLine.appendSwitch('password-store', passwordStore)
keepNoCameraList()
// Windows shows notifications only for an app with an id, the same as the installer's.
if (process.platform === 'win32') app.setAppUserModelId(IDENTITY.appId)

const systemLocale = ((): string | undefined => {
  if (process.env['TUCANO_LOCALE']) return process.env['TUCANO_LOCALE'] // a test picks it
  try {
    return app.getPreferredSystemLanguages()[0]
  } catch {
    return undefined
  }
})()
setLang(langOf(systemLocale))

// Run from the code (npm run dev), the app keeps its own data, apart from the installed one's.
if (!app.isPackaged && !process.env['TUCANO_DATA']) app.setPath('userData', join(app.getPath('appData'), `${IDENTITY.name} Dev`))
const dataDir = (): string => process.env['TUCANO_DATA'] ?? app.getPath('userData')
// popos://desktop/connect is the connection page; the other popos:// links come from the system (open-url, argv).
protocol.registerSchemesAsPrivileged([{ scheme: IDENTITY.scheme, privileges: { standard: true, secure: true, supportFetchAPI: true } }])

// The app's window, and nothing else: a server's page is a view in it, never a window of its own.
let mainWindow: BrowserWindow | null = null

// Only the connection page, in the app's window and its main frame, talks to main.
function fromApp(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  const frame = event.senderFrame
  const ok = !!frame && frame === event.sender.mainFrame && !!mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents && frame.url === CONNECT_URL
  if (!ok) console.error('[main] ignored a message from an untrusted or closed frame')
  return ok
}

// The toucan's own sound for a server's notification: a knock at the door when an agent needs you,
// two notes when the work is done. Never more than one at a time.
let chirpedAt = 0
const resource = (name: string): string => (app.isPackaged ? join(process.resourcesPath, name) : join(app.getAppPath(), 'build', name))
const player = ((): ((file: string) => [string, string[]]) | null => {
  if (process.platform === 'darwin') return (f) => ['afplay', ['-v', '0.7', f]]
  if (process.platform === 'win32') return (f) => ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(New-Object Media.SoundPlayer '${f.replace(/'/g, "''")}').PlaySync()`]]
  if (process.platform !== 'linux') return null
  if (onPath('pw-play')) return (f) => ['pw-play', ['--volume=0.7', f]]
  if (onPath('paplay')) return (f) => ['paplay', ['--volume=45875', f]]
  if (onPath('aplay')) return (f) => ['aplay', ['-q', f]]
  return null
})()
function chirp(sound: 'chama' | 'pronto'): void {
  if (!player || Date.now() - chirpedAt < 1500) return
  chirpedAt = Date.now()
  const [bin, args] = player(join(resource('sounds'), `tucano-${sound}.wav`))
  execFile(bin, args, { windowsHide: true }, () => {})
}

// Closing the window keeps the app (a server's notifications still come); the tray icon brings it back or quits.
let tray: Tray | null = null
let quitting = false
let toldStillOpen = false
function trayIcon(): NativeImage {
  const icon = nativeImage.createFromPath(resource('tray.png'))
  if (process.platform === 'darwin') return nativeImage.createFromBuffer(icon.resize({ width: 36, height: 36 }).toPNG(), { scaleFactor: 2 })
  const size = process.platform === 'win32' ? 16 : 22
  return icon.resize({ width: size, height: size })
}
function setTray(): void {
  tray ??= new Tray(trayIcon())
  tray.setToolTip(NAME)
  tray.removeAllListeners('click')
  tray.removeAllListeners('right-click')
  tray.on('click', toggleWindow)
  if (process.platform !== 'darwin') return tray.setContextMenu(trayMenu())
  tray.on('right-click', () => tray?.popUpContextMenu(trayMenu()))
}
function trayMenu(): Menu {
  return Menu.buildFromTemplate([
    { label: L('main.index.openName', { name: NAME }), click: () => showWindow() },
    ...(servers.list().length ? [{ type: 'separator' as const }, ...servers.windowsMenu()] : []),
    { type: 'separator' },
    { label: L('main.index.quitName', { name: NAME }), click: () => app.quit() }
  ])
}
function toggleWindow(): void {
  const win = mainWindow
  if (process.platform === 'darwin' && win && !win.isDestroyed() && win.isVisible() && win.isFocused()) return win.hide()
  showWindow()
}
const noteIcon = (): { icon?: string } => (process.platform === 'linux' ? { icon: resource('tray.png') } : {})
function stillOpen(): void {
  if (process.platform === 'darwin' || quitting || toldStillOpen || !Notification.isSupported()) return
  toldStillOpen = true
  new Notification({ ...noteIcon(), title: L('main.index.nameIsStillOpen', { name: NAME }), body: process.platform === 'win32' ? L('main.index.serverNotificationsTray') : L('main.index.serverNotificationsClock'), silent: true }).show()
}

function showWindow(): void {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : createWindow()
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

// New versions: a server's page on screen says when one is ready, and restarting puts it in
// (or it goes in the next time the app quits).
const updates = new Updates((state) => servers.tell('server:update', state))
// A server's page reads the state and asks for a look; restarting is always asked of the person here,
// so a server can't restart this app on its own word.
const fromServer = (e: IpcMainEvent | IpcMainInvokeEvent): boolean => {
  const frame = e.senderFrame
  return !!frame && frame === e.sender.mainFrame && !!servers.serverOf(e.sender, frame.url)
}
ipcMain.handle('server:update-state', (e) => (fromServer(e) ? updates.get() : null))
// Only a clear no has a page come back seen, and one that isn't known gets none.
ipcMain.handle('server:closed-since-camera', (e) => !fromServer(e) || servers.closedSinceCamera(e.sender))
ipcMain.on('server:update-check', (e) => fromServer(e) && updates.check())
ipcMain.on('server:update-install', (e) => {
  const state = updates.get()
  if (!fromServer(e) || state.status !== 'ready' || !mainWindow || mainWindow.isDestroyed()) return
  const answer = dialog.showMessageBoxSync(mainWindow, {
    type: 'question',
    buttons: [L('main.index.restartNow'), L('main.index.later')],
    defaultId: 0,
    cancelId: 1,
    message: L('main.index.restartToInstallTucano', { next: state.next ?? '' }).replace(' ?', '?'),
    detail: L('main.index.appClosesAndOpensAgainOn')
  })
  if (answer === 0) updates.install()
})

function createWindow(): BrowserWindow {
  servers.windowOpening()
  const path = join(dataDir(), 'window.json')
  let bounds
  let maximized = false
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8'))
    bounds = placement(saved, screen.getAllDisplays().map((d) => d.workArea))
    maximized = !!bounds && saved.maximized === true
  } catch { /* First launch or invalid preferences. */ }
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    ...bounds,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: NAME,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    autoHideMenuBar: process.platform !== 'darwin',
    ...(process.platform === 'linux' ? { icon: resource('icon.png') } : {}),
    trafficLightPosition: BUTTONS_IN_BAR,
    webPreferences: { preload: join(import.meta.dirname, '../preload/connect.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false }
  })
  win.on('close', () => {
    try { writeFileSync(path, JSON.stringify({ ...win.getNormalBounds(), maximized: win.isMaximized() })) } catch { /* Best effort. */ }
  })
  win.once('ready-to-show', () => {
    if (maximized) win.maximize()
    if (background) win.showInactive()
    else win.show()
  })
  mainWindow = win
  // A server on screen keeps the window's size (servers.ts), and comes back in a window made again.
  win.on('resize', () => servers.place())
  win.webContents.once('did-finish-load', () => servers.place())
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
    servers.windowClosed()
    stillOpen()
  })
  // The window only ever shows the connection page: web and mail links go to the system, anything else nowhere.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isOutsideLink(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  const stay = (event: { preventDefault: () => void }, url: string): void => {
    if (url === CONNECT_URL) return
    event.preventDefault()
    if (isOutsideLink(url)) void shell.openExternal(url)
  }
  win.webContents.on('will-navigate', stay)
  win.webContents.on('will-redirect', stay)
  win.webContents.on('will-attach-webview', (e) => e.preventDefault())
  void win.loadURL(CONNECT_URL)
  return win
}

// One app per data folder. Opening it again just brings the window back. `PopOS --quit`
// (install.ps1, before it replaces the app) asks the open one to quit, and never opens one itself.
if (process.env['TUCANO_DATA']) app.setPath('userData', process.env['TUCANO_DATA'])
const quitOnly = process.argv.includes('--quit')
const primary = app.requestSingleInstanceLock() && !quitOnly
if (!primary) app.quit()

// The app's own page draws itself again: the servers changed, or where someone is in signing in.
function tellPage(): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('servers')
}

// The servers' access is kept sealed by the system's keychain; where it can't be, nothing is saved.
const servers = new Servers({
  dataDir,
  seal: (text) => (sealsSafely() ? safeStorage.encryptString(text).toString('base64') : null),
  unseal: (sealed) => {
    try {
      return safeStorage.decryptString(Buffer.from(sealed, 'base64'))
    } catch {
      return null
    }
  },
  changed: () => {
    setMenu()
    tellPage()
    tellPlaces()
  },
  window: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null),
  showLocal: () => showWindow(),
  invited: async (origin, code) => {
    await door.openInvite(origin, code)
  }
})

// Signing in on the app's own page: this side talks to the server and keeps the key.
const door = new Door({
  server: () => chosenServer(dataDir(), PRODUCT.server),
  door: thisDoor,
  lang,
  canKeep: sealsSafely,
  keep: async (origin, key) => await servers.keep(origin, key),
  changed: tellPage
})

// A server's page lists the servers (src/preload/server.ts): ids, addresses and how each one shows, never a
// token. No workspace of this computer's: there is none.
const desktopPlaces = (): DesktopPlaces => ({
  workspaces: [],
  servers: servers.summary().map((s) => ({ id: s.id, name: s.name, open: s.open, face: servers.face(s.id) })),
  ...(process.platform === 'darwin' ? { windowButtons: mainWindow?.isFullScreen() !== true } : {})
})
let toldPlaces = ''
function tellPlaces(): void {
  const now = JSON.stringify(desktopPlaces())
  if (now === toldPlaces) return
  toldPlaces = now
  servers.tell('server:places', null)
}
// A Mac's window has no buttons in full screen, so a page leaves them no room.
app.on('browser-window-created', (_e, win) => {
  win.on('enter-full-screen', tellPlaces)
  win.on('leave-full-screen', tellPlaces)
  tellPlaces()
})
ipcMain.handle('server:places', (e) => (fromServer(e) ? desktopPlaces() : null))
ipcMain.on('server:go', (e, raw: unknown) => {
  // Only the server on screen: its menu is what was clicked.
  const id = fromServer(e) ? servers.serverOf(e.sender, e.senderFrame?.url) : undefined
  const place = servers.summary().some((s) => s.open && s.id === id) ? placeOf(raw) : null
  if (place?.kind === 'server') void servers.show(place.id).catch(console.error)
  if (place?.kind === 'connect') {
    servers.showLocal()
    // The server's page had the keyboard, and it's gone.
    mainWindow?.webContents.focus()
  }
})
// On a Mac, a server's page that draws the way back itself (its workspace menu is on screen) fills the window, with
// the window's buttons in its header; the bar comes back when it stops. Elsewhere the bar always stays.
ipcMain.on('server:own', (e, on: unknown) => {
  const frame = e.senderFrame
  const id = frame && frame === e.sender.mainFrame ? servers.serverOf(e.sender, frame.url) : undefined
  if (process.platform === 'darwin' && id !== undefined && typeof on === 'boolean') {
    servers.own(id, on)
  }
})

// A server's page says how it shows among the others, also with another one on screen. Told to the other pages at most
// four times a second, however often it says it.
let facesTold: NodeJS.Timeout | undefined
ipcMain.on('server:face', (e, raw: unknown) => {
  const frame = e.senderFrame
  const id = frame && frame === e.sender.mainFrame ? servers.serverOf(e.sender, frame.url) : undefined
  const face = serverFace(raw)
  if (id !== undefined && face && servers.setFace(id, face)) {
    facesTold ??= setTimeout(() => {
      facesTold = undefined
      tellPlaces()
    }, 250)
  }
})

// The connection page: the list without tokens, pairing after main's own dialog names the server,
// opening, going back and forgetting (asked here too).
ipcMain.handle('servers:list', (e) => (fromApp(e) ? servers.summary() : []))
ipcMain.handle('connect:door', async (e, sent: unknown) => (fromApp(e) ? await door.act(doorAction(sent)) : null))
ipcMain.handle('connect:pair', async (e, link: unknown) => {
  if (!fromApp(e) || typeof link !== 'string' || link.length >= 4096) return { result: 'invalid' }
  const result = await servers.pair(link, true)
  return result === 'invalid' || result === 'used' || result === 'unreachable' ? { result, ...pairProblem(result) } : { result }
})
ipcMain.on('servers:open', (e, id: unknown) => fromApp(e) && typeof id === 'string' && void servers.show(id))
ipcMain.on('servers:local', (e) => fromApp(e) && servers.showLocal())
ipcMain.handle('connect:forget', (e, id: unknown) => (fromApp(e) && typeof id === 'string' ? servers.forget(id, true) : false))

// A server's page hands its notifications here (src/preload/server.ts): the app shows them as its own,
// and a click puts that server, and what it's about, on screen. No more than a few a minute.
const serverNotes = new Map<string, number[]>()
ipcMain.on('server:notify', (e, raw: unknown) => {
  const frame = e.senderFrame
  const id = frame && frame === e.sender.mainFrame ? servers.serverOf(e.sender, frame.url) : undefined
  const note = id ? serverNote(raw) : null
  if (!id || !note || !Notification.isSupported()) return
  const now = Date.now()
  const recent = (serverNotes.get(id) ?? []).filter((t) => now - t < 60_000)
  if (recent.length >= 20) return
  serverNotes.set(id, [...recent, now])
  const sound = chirpOf(note.kind, note.sound)
  if (sound) chirp(sound)
  const n = new Notification({ title: note.title, body: note.body, silent: true, ...noteIcon() })
  n.on('click', () => void servers.openNote(id, note).catch(console.error))
  n.show()
})

// A popos://connect or popos://sign-in-return link: on a Mac the system hands it over by open-url; on Windows and
// Linux it comes as an argument, to this instance or (the app already open) to second-instance.
const linkIn = (argv: string[]): string | undefined => argv.find((a) => a.startsWith(`${IDENTITY.scheme}://`))
let pendingLink = linkIn(process.argv)
const openLink = (link: string): void => {
  if (app.isReady()) void servers.openLink(link)
  else pendingLink = link
}
app.on('open-url', (e, url) => {
  e.preventDefault()
  openLink(url)
})
app.on('second-instance', (_e, argv) => {
  if (argv.includes('--quit')) return app.quit()
  const link = linkIn(argv)
  if (link) openLink(link)
  else if (!argv.includes('--background')) showWindow()
})

function setMenu(): void {
  app.setAboutPanelOptions({ applicationName: NAME, applicationVersion: app.getVersion() })
  const macOnly: Electron.MenuItemConstructorOptions[] =
    process.platform === 'darwin'
      ? [
          { role: 'services', label: L('main.index.services') },
          { type: 'separator' },
          { role: 'hide', label: L('main.index.hideName', { name: NAME }) },
          { role: 'hideOthers', label: L('main.index.hideOthers') },
          { role: 'unhide', label: L('main.index.showAll') },
          { type: 'separator' }
        ]
      : []
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { label: NAME, submenu: [{ role: 'about', label: L('main.index.aboutName', { name: NAME }) }, { type: 'separator' }, ...macOnly, { role: 'quit', label: L('main.index.quitName', { name: NAME }) }] },
      { role: 'editMenu', label: L('main.index.edit') },
      { role: 'viewMenu', label: L('main.index.view') },
      { label: L('main.index.servers'), submenu: servers.menu(() => clipboard.readText()) },
      { role: 'windowMenu', label: L('main.index.window') }
    ])
  )
  if (tray) setTray()
}

if (primary) void app.whenReady().then(() => {
  // The connection page asks for nothing; a server's page asks its own session (servers.ts guard).
  session.defaultSession.setPermissionRequestHandler((_c, _p, done) => done(false))
  session.defaultSession.setPermissionCheckHandler(() => false)
  protocol.handle(IDENTITY.scheme, (req) =>
    req.url !== CONNECT_URL
      ? new Response('not found', { status: 404 })
      : new Response(connectPage({ lang: lang(), mac: process.platform === 'darwin', localKept: existsSync(join(dataDir(), 'tucano.db')), mark: markOf(resource('icon.png')) }), {
          headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': CONNECT_CSP, 'Cache-Control': 'no-store' }
        })
  )
  setMenu()
  // A server's page that didn't load while the computer slept, or while the app was away: tried again now.
  powerMonitor.on('resume', () => servers.wake())
  powerMonitor.on('unlock-screen', () => servers.wake())
  app.on('browser-window-focus', () => servers.wake())
  app.on('child-process-gone', (_e, d) => d.type === 'GPU' && servers.repaint())
  createWindow()
  setTray()
  updates.start()
  // Only the installed app takes popos:// links: a development run would take them from it. tucano:// stays the
  // Tucano app's, which may be on the same computer: a link of that scheme connects here only when pasted.
  if (app.isPackaged) app.setAsDefaultProtocolClient(IDENTITY.scheme)
  servers.restore()
  if (pendingLink) void servers.openLink(pendingLink)
  pendingLink = undefined
  app.on('activate', () => {
    if (!mainWindow || mainWindow.isDestroyed()) createWindow()
  })
})

// A Mac keeps the app in the Dock, Linux and Windows in the tray; elsewhere it quits.
app.on('window-all-closed', () => {
  if (!['darwin', 'linux', 'win32'].includes(process.platform)) app.quit()
})
app.on('before-quit', () => {
  quitting = true
  servers.quit()
})
