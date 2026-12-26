// Teardown & destroyed-window safety tests for electron/main.js (stubbed electron, no real window/tray/input).
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

const appHandlers = new Map()
const ipcOnHandlers = new Map()
const powerHandlers = new Map()
const blockers = new Map()
const stoppedBlockers = []
let nextBlocker = 1
let winDestroyed = false
let winWebContents = null
let sent = []
let trayInstance = null
let lanCb = null

const wcHandlers = new Map()
let afterQuit
globalThis.__zpMainMock = {
  electron: {
    app: {
      commandLine: { appendSwitch() {} },
      requestSingleInstanceLock: () => true,
      whenReady: () => Promise.resolve(),
      on: (ev, fn) => { appHandlers.set(ev, fn) },
      quit() {},
      getPath: () => '.',
      getVersion: () => '0.2.5',
      isPackaged: false,
      setPath() {},
      getLoginItemSettings: () => ({ openAtLogin: false }),
      setLoginItemSettings() {},
    },
    BrowserWindow: class {
      constructor() {
        this.webContents = {
          on: (ev, fn) => { wcHandlers.set(ev, fn) },
          setWindowOpenHandler() {},
          send: (ch, v) => { if (winDestroyed) throw new Error('Object has been destroyed'); sent.push([ch, v]) },
        }
        winWebContents = this.webContents
      }
      loadFile() {}
      loadURL() {}
      on() {}
      show() { if (winDestroyed) throw new Error('Object has been destroyed') }
      focus() { if (winDestroyed) throw new Error('Object has been destroyed') }
      hide() {}
      reload() {}
      isDestroyed() { return winDestroyed }
    },
    Tray: class {
      constructor() {
        this.destroyed = false
        this.destroyCalls = 0
        this.tooltip = ''
        this.handlers = new Map()
        trayInstance = this
      }
      setToolTip(t) { if (this.destroyed) throw new Error('Tray destroyed'); this.tooltip = t }
      setContextMenu(m) { this.menu = m }
      on(ev, fn) { this.handlers.set(ev, fn) }
      isDestroyed() { return this.destroyed }
      destroy() { this.destroyed = true; this.destroyCalls++ }
    },
    Menu: { buildFromTemplate: (t) => t },
    nativeImage: { createFromPath: () => ({ resize: () => ({}) }) },
    ipcMain: { on: (ch, fn) => { ipcOnHandlers.set(ch, fn) }, handle() {} },
    session: { defaultSession: { setPermissionRequestHandler() {}, setDisplayMediaRequestHandler() {} } },
    desktopCapturer: { getSources: async () => [] },
    screen: {
      getPrimaryDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }),
      getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, size: { width: 1920, height: 1080 }, scaleFactor: 1 }],
      on() {},
    },
    safeStorage: {},
    powerSaveBlocker: {
      start: (kind) => { const id = nextBlocker++; blockers.set(id, kind); return id },
      stop: (id) => { stoppedBlockers.push([id, blockers.get(id)]) },
    },
    powerMonitor: { on: (ev, fn) => { powerHandlers.set(ev, fn) } },
    clipboard: { readText: () => '', writeText() {} },
    dialog: { showOpenDialog: async () => ({ filePaths: [] }) },
    Notification: class { static isSupported() { return false } show() {} },
  },
  lan: { start: (cb) => { lanCb = cb; return Promise.resolve(0) }, stop() {}, send() {}, listening: () => 0, addrs: () => [] },
  cast: { stop: async () => {}, serve: () => false, find: async () => [], start: async () => '', data() {} },
  sys: { privacy() {}, termCloseAll() {}, annotate: async () => {}, tcpCloseAll() {} },
}

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'electron') return { url: 'data:text/javascript,const e=globalThis.__zpMainMock.electron;export const {app,BrowserWindow,Tray,Menu,nativeImage,ipcMain,session,desktopCapturer,screen,safeStorage,powerSaveBlocker,powerMonitor,clipboard,dialog,Notification}=e', shortCircuit: true }
    if (specifier === './input.js') return { url: 'data:text/javascript,export function inject(){}', shortCircuit: true }
    if (specifier === './lan.js') return { url: 'data:text/javascript,const l=globalThis.__zpMainMock.lan;export const {start,stop,send,listening,addrs}=l', shortCircuit: true }
    if (specifier === './cast.js') return { url: 'data:text/javascript,const c=globalThis.__zpMainMock.cast;export const {stop,serve,find,start,data}=c', shortCircuit: true }
    if (specifier === './system.js') return { url: 'data:text/javascript,const s=globalThis.__zpMainMock.sys;export const {privacy,termCloseAll,annotate,tcpCloseAll}=s', shortCircuit: true }
    return next(specifier, context)
  },
})

await import('../electron/main.js')
await new Promise((r) => setImmediate(r))

test('an extra window with work under way asks before it closes; quitting never waits', async () => {
  const on = new Map(), { dialog } = globalThis.__zpMainMock.electron, before = dialog.showMessageBox
  let answer = 1, asked = 0, closed = 0
  dialog.showMessageBox = async () => { asked++; return { response: answer } }
  try {
    wcHandlers.get('did-create-window')({ webContents: { on: (ev, fn) => on.set(ev, fn), setWindowOpenHandler() {} }, isDestroyed: () => false, destroy: () => closed++ })
    const close = async (handlers = on) => { let through = false; await handlers.get('will-prevent-unload')({ preventDefault: () => (through = true) }); return through }
    assert.deepEqual([await close(), asked, closed], [false, 1, 0]) // stay
    answer = 0
    assert.deepEqual([await close(), asked, closed], [false, 2, 1]) // close anyway
    afterQuit = async () => assert.deepEqual([await close(), await close(wcHandlers), asked], [true, true, 2])
  } finally { dialog.showMessageBox = before }
})

test('before-quit destroys tray icon and stops both powerSaveBlockers cleanly', () => {
  assert.ok(trayInstance, 'tray created on ready')
  assert.equal(trayInstance.destroyed, false)

  // Activate a session so prevent-display-sleep blocker starts too
  const setSessions = ipcOnHandlers.get('sessions')
  setSessions({ sender: winWebContents }, 1)
  assert.match(trayInstance.tooltip, /1/)
  // Trigger win.webContents check via powerMonitor while alive first
  powerHandlers.get('lock-screen')()
  assert.deepEqual(sent.at(-1), ['locked', true])

  // Simulate destroyed window before late events arrive
  winDestroyed = true
  assert.doesNotThrow(() => powerHandlers.get('lock-screen')())
  assert.doesNotThrow(() => powerHandlers.get('unlock-screen')())
  assert.doesNotThrow(() => lanCb({ v: 1 }))
  assert.doesNotThrow(() => appHandlers.get('second-instance')())
  assert.doesNotThrow(() => trayInstance.handlers.get('click')())
  assert.doesNotThrow(() => trayInstance.menu[0].click())

  // Simulate before-quit teardown
  appHandlers.get('before-quit')()
  assert.equal(trayInstance.destroyed, true)
  assert.equal(trayInstance.destroyCalls, 1)
  assert.ok(stoppedBlockers.some(([, kind]) => kind === 'prevent-app-suspension'), 'must stop prevent-app-suspension blocker')
  assert.ok(stoppedBlockers.some(([, kind]) => kind === 'prevent-display-sleep'), 'must stop prevent-display-sleep blocker')

  // Calling before-quit or sessions IPC after quit must not throw on destroyed tray
  assert.doesNotThrow(() => appHandlers.get('before-quit')())
  assert.doesNotThrow(() => setSessions({ sender: winWebContents }, 1))
  assert.equal(trayInstance.destroyCalls, 1)
})

test('after quit began, no window holds the app back', () => afterQuit())
