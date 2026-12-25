// Round 16 tests for electron/main.js: empty display capture sources guard and file:close unlink on close() failure.
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import * as realFs from 'node:fs/promises'
import { join } from 'node:path'
import os from 'node:os'

const tmpDl = await realFs.mkdtemp(join(os.tmpdir(), 'zp-r16-dl-'))
const ipcHandlers = new Map()
let displayHandler = null
let winWebContents = null
let sources = []
let failNextClose = false

globalThis.__zpMainR16Mock = {
  fs: {
    ...realFs,
    open: async (path, flags) => {
      const fh = await realFs.open(path, flags)
      if (!failNextClose) return fh
      failNextClose = false
      const realClose = fh.close.bind(fh)
      fh.close = async () => {
        await realClose()
        throw new Error('simulated close flush error')
      }
      return fh
    },
  },
  electron: {
    app: {
      commandLine: { appendSwitch() {} },
      requestSingleInstanceLock: () => true,
      whenReady: () => Promise.resolve(),
      on() {},
      quit() {},
      getPath: () => tmpDl,
      getVersion: () => '0.2.5',
      isPackaged: false,
      setPath() {},
      getLoginItemSettings: () => ({ openAtLogin: false }),
      setLoginItemSettings() {},
    },
    BrowserWindow: class {
      constructor() {
        this.webContents = { on() {}, setWindowOpenHandler() {}, isDestroyed: () => false, send() {} }
        winWebContents = this.webContents
      }
      loadFile() {}
      loadURL() {}
      on() {}
      show() {}
      focus() {}
      hide() {}
      reload() {}
      isDestroyed() { return false }
    },
    Tray: class { setToolTip() {} setContextMenu() {} on() {} isDestroyed() { return false } destroy() {} },
    Menu: { buildFromTemplate: (t) => t },
    nativeImage: { createFromPath: () => ({ resize: () => ({}) }) },
    ipcMain: { on() {}, handle: (ch, fn) => { ipcHandlers.set(ch, fn) } },
    session: {
      defaultSession: {
        setPermissionRequestHandler() {},
        setDisplayMediaRequestHandler(fn) { displayHandler = fn },
      },
    },
    desktopCapturer: { getSources: async () => sources },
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
  cast: { stop: async () => {}, serve: () => false, find: async () => [], start: async () => 'TV', data() {} },
  sys: { privacy() {}, termCloseAll() {}, annotate: async () => {}, tcpCloseAll() {} },
}

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'node:fs/promises') {
      return { url: 'data:text/javascript,const f=globalThis.__zpMainR16Mock.fs;export const {readFile,mkdir,open,unlink,rename,writeFile}=f', shortCircuit: true }
    }
    if (specifier === 'electron') {
      return { url: 'data:text/javascript,const e=globalThis.__zpMainR16Mock.electron;export const {app,BrowserWindow,Tray,Menu,nativeImage,ipcMain,session,desktopCapturer,screen,safeStorage,powerSaveBlocker,powerMonitor,clipboard,dialog,Notification}=e', shortCircuit: true }
    }
    if (specifier === './input.js') return { url: 'data:text/javascript,export function inject(){}', shortCircuit: true }
    if (specifier === './lan.js') return { url: 'data:text/javascript,const l=globalThis.__zpMainR16Mock.lan;export const {start,stop,send,listening,addrs}=l', shortCircuit: true }
    if (specifier === './cast.js') return { url: 'data:text/javascript,const c=globalThis.__zpMainR16Mock.cast;export const {stop,serve,find,start,data}=c', shortCircuit: true }
    if (specifier === './system.js') return { url: 'data:text/javascript,const s=globalThis.__zpMainR16Mock.sys;export const {privacy,termCloseAll,annotate,tcpCloseAll}=s', shortCircuit: true }
    return next(specifier, context)
  },
})

await import('../electron/main.js')
await new Promise((r) => setImmediate(r))

test('setDisplayMediaRequestHandler denies cleanly when desktopCapturer returns no screens', async () => {
  assert.equal(typeof displayHandler, 'function')

  sources = []
  let got = null
  await displayHandler({ audioRequested: true }, (res) => { got = res })
  assert.deepEqual(got, {})

  const screen1 = { id: 'screen:1', display_id: '1' }
  sources = [screen1]
  got = null
  await displayHandler({ audioRequested: true }, (res) => { got = res })
  assert.deepEqual(got, { video: screen1, audio: 'loopback' })
})

test('file:close unlinks partial file when fh.close() fails even with ok === true', async () => {
  const ev = { sender: winWebContents }
  failNextClose = true
  const id = await ipcHandlers.get('file:open')(ev, 'partial.bin')
  await ipcHandlers.get('file:write')(ev, id, new Uint8Array([1, 2, 3, 4]))

  await assert.rejects(() => ipcHandlers.get('file:close')(ev, id, true), /simulated close flush error/)
  await assert.rejects(() => realFs.stat(join(tmpDl, 'ZeroPort', 'partial.bin')), { code: 'ENOENT' })
})

test.after(async () => {
  await realFs.rm(tmpDl, { recursive: true, force: true })
})
