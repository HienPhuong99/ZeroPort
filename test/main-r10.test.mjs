// Round 10 tests for electron/main.js: sendToWin destroyed guards & hardened file:open sanitization.
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, basename } from 'node:path'
import os from 'node:os'

const tmpDl = await mkdtemp(join(os.tmpdir(), 'zp-r10-dl-'))
const ipcHandlers = new Map()
const ipcOnHandlers = new Map()
let winDestroyed = false
let wcDestroyed = false
let winWebContents = null
let sent = []
let termEmit = null
let tcpHostEmit = null
let tcpCtlEmit = null
let castRecorder = null

globalThis.__zpMainR10Mock = {
  electron: {
    app: {
      commandLine: { appendSwitch() {} },
      requestSingleInstanceLock: () => true,
      whenReady: () => Promise.resolve(),
      on() {},
      quit() {},
      getPath: (k) => (k === 'downloads' ? tmpDl : tmpDl),
      getVersion: () => '0.2.5',
      isPackaged: false,
      setPath() {},
      getLoginItemSettings: () => ({ openAtLogin: false }),
      setLoginItemSettings() {},
    },
    BrowserWindow: class {
      constructor() {
        this.webContents = {
          on() {},
          setWindowOpenHandler() {},
          isDestroyed: () => wcDestroyed,
          send: (ch, ...args) => {
            if (winDestroyed || wcDestroyed) throw new Error('Object has been destroyed')
            sent.push([ch, ...args])
          },
        }
        winWebContents = this.webContents
      }
      loadFile() {}
      loadURL() {}
      on() {}
      show() {}
      focus() {}
      hide() {}
      reload() {}
      isDestroyed() { return winDestroyed }
    },
    Tray: class {
      setToolTip() {}
      setContextMenu() {}
      on() {}
      isDestroyed() { return false }
      destroy() {}
    },
    Menu: { buildFromTemplate: (t) => t },
    nativeImage: { createFromPath: () => ({ resize: () => ({}) }) },
    ipcMain: {
      on: (ch, fn) => { ipcOnHandlers.set(ch, fn) },
      handle: (ch, fn) => { ipcHandlers.set(ch, fn) },
    },
    session: { defaultSession: { setPermissionRequestHandler() {}, setDisplayMediaRequestHandler() {} } },
    desktopCapturer: { getSources: async () => [] },
    screen: {
      getPrimaryDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }),
      getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, size: { width: 1920, height: 1080 }, scaleFactor: 1 }],
      on() {},
    },
    safeStorage: {},
    powerSaveBlocker: { start: () => 1, stop() {} },
    powerMonitor: { on() {} },
    clipboard: { readText: () => '', writeText() {} },
    dialog: { showOpenDialog: async () => ({ filePaths: [] }) },
    Notification: class { static isSupported() { return false } show() {} },
  },
  lan: { start: () => Promise.resolve(0), stop() {}, send() {}, listening: () => 47800, addrs: () => [] },
  cast: {
    stop: async () => {}, serve: () => false, find: async () => [],
    start: async (_id, _port, recorder) => { castRecorder = recorder; return 'TV' },
    data() {},
  },
  sys: {
    privacy() {}, termCloseAll() {}, annotate: async () => {}, tcpCloseAll() {},
    termOpen: (_id, emit) => { termEmit = emit },
    tcpHostOpen: (_sid, _id, _port, emit) => { tcpHostEmit = emit },
    tcpListen: async (_sid, _lp, _rp, emit) => { tcpCtlEmit = emit },
  },
}

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'electron') return { url: 'data:text/javascript,const e=globalThis.__zpMainR10Mock.electron;export const {app,BrowserWindow,Tray,Menu,nativeImage,ipcMain,session,desktopCapturer,screen,safeStorage,powerSaveBlocker,powerMonitor,clipboard,dialog,Notification}=e', shortCircuit: true }
    if (specifier === './input.js') return { url: 'data:text/javascript,export function inject(){}', shortCircuit: true }
    if (specifier === './lan.js') return { url: 'data:text/javascript,const l=globalThis.__zpMainR10Mock.lan;export const {start,stop,send,listening,addrs}=l', shortCircuit: true }
    if (specifier === './cast.js') return { url: 'data:text/javascript,const c=globalThis.__zpMainR10Mock.cast;export const {stop,serve,find,start,data}=c', shortCircuit: true }
    if (specifier === './system.js') return { url: 'data:text/javascript,const s=globalThis.__zpMainR10Mock.sys;export const {privacy,termCloseAll,annotate,tcpCloseAll,termOpen,tcpHostOpen,tcpListen}=s', shortCircuit: true }
    return next(specifier, context)
  },
})

await import('../electron/main.js')
await new Promise((r) => setImmediate(r))

test('sendToWin guards term, tcp:host, tcp:ctl, and cast recorder when win or webContents is destroyed', async () => {
  const ev = { sender: winWebContents }
  await ipcHandlers.get('term:open')(ev, 's1')
  ipcOnHandlers.get('tcp:host:open')(ev, 's1', 1, 22)
  await ipcHandlers.get('tcp:ctl:listen')(ev, 's1', 2222, 22)
  await ipcHandlers.get('cast:start')(ev, 'tv1')

  // Alive: messages delivered
  termEmit('data', 'hi')
  tcpHostEmit('close', 1)
  tcpCtlEmit('open', 1, 22)
  castRecorder.begin(7)
  assert.equal(sent.length, 4)

  // Window destroyed
  winDestroyed = true
  assert.doesNotThrow(() => termEmit('data', 'late'))
  assert.doesNotThrow(() => tcpHostEmit('data', 1, new Uint8Array([1])))
  assert.doesNotThrow(() => tcpCtlEmit('close', 1))
  assert.doesNotThrow(() => castRecorder.end(7))

  // Only webContents destroyed
  winDestroyed = false
  wcDestroyed = true
  assert.doesNotThrow(() => termEmit('exit', 0))
  assert.doesNotThrow(() => tcpHostEmit('close', 1))
  assert.doesNotThrow(() => tcpCtlEmit('data', 1, new Uint8Array([2])))
  assert.doesNotThrow(() => castRecorder.begin(8))
  assert.equal(sent.length, 4)
})

test('file:open sanitizes Windows multi-dot reserved names, trailing dots/spaces, and long UTF-8 emoji names', async () => {
  const ev = { sender: winWebContents }
  const openFile = ipcHandlers.get('file:open')
  const closeFile = ipcHandlers.get('file:close')

  const cases = [
    ['CON.tar.gz', 'file.gz'],
    ['report.txt   ', 'report.txt'],
    ['   ...', 'file'],
    ['LPT1.bin. ', 'file.bin'],
  ]
  for (const [raw, expected] of cases) {
    const id = await openFile(ev, raw)
    const savedPath = await closeFile(ev, id, true)
    assert.equal(basename(savedPath), expected, `for input ${JSON.stringify(raw)}`)
  }

  // Long emoji filename (~320 UTF-8 bytes) must cap cleanly <= 180 bytes without lone surrogates
  const longName = '😀'.repeat(80) + '.txt'
  const idLong = await openFile(ev, longName)
  const savedLong = basename(await closeFile(ev, idLong, true))
  assert.ok(Buffer.byteLength(savedLong) <= 180, `expected <= 180 UTF-8 bytes, got ${Buffer.byteLength(savedLong)}`)
  assert.ok(savedLong.endsWith('.txt'))
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(savedLong), 'no lone surrogates')
})

test('file:pick names the file that cannot be opened and still hands over the others', async () => {
  const { dialog } = globalThis.__zpMainR10Mock.electron, ev = { sender: winWebContents }
  const good = join(tmpDl, 'good.txt')
  await writeFile(good, 'abc')
  dialog.showOpenDialog = async () => ({ filePaths: [good, join(tmpDl, 'gone.txt')] })
  const [ok, bad] = await ipcHandlers.get('file:pick')(ev)
  assert.deepEqual([ok.name, ok.size, bad.name, bad.id], ['good.txt', 3, 'gone.txt', undefined])
  assert.match(bad.error, /ENOENT/)
  await ipcHandlers.get('file:done')(ev, ok.id)
})

test.after(async () => {
  await rm(tmpDl, { recursive: true, force: true })
})
