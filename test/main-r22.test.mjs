// Round 22 tests for electron/main.js: orphaned v10 host.bin is preserved as host.bin.orphaned,
// and JSON.parse failure after successful decryption is never silently treated as orphaned.
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import * as realFs from 'node:fs/promises'
import realFsSync, { existsSync } from 'node:fs'
import { join } from 'node:path'
import os from 'node:os'

let currentDir = ''
let currentHandlers = new Map()
let currentWinWC = null
let decryptImpl = async () => { throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptStringAsync.') }

globalThis.__zpMainR22Mock = {
  fsPromises: realFs,
  fs: { existsSync: (p) => existsSync(p) },
  fsDefault: realFsSync,
  electron: {
    app: {
      commandLine: { appendSwitch() {} },
      requestSingleInstanceLock: () => true,
      whenReady: () => Promise.resolve(),
      on() {},
      quit() {},
      getPath: () => currentDir,
      getVersion: () => '0.2.6',
      isPackaged: false,
      setPath() {},
      getLoginItemSettings: () => ({ openAtLogin: false }),
      setLoginItemSettings() {},
    },
    BrowserWindow: class {
      constructor() {
        this.webContents = { on() {}, setWindowOpenHandler() {}, isDestroyed: () => false, send() {}, getURL: () => 'file:///index.html' }
        currentWinWC = this.webContents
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
    ipcMain: { on() {}, handle: (ch, fn) => { currentHandlers.set(ch, fn) } },
    session: { defaultSession: { setPermissionRequestHandler() {}, setDisplayMediaRequestHandler() {} } },
    desktopCapturer: { getSources: async () => [] },
    screen: {
      getPrimaryDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }),
      getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, size: { width: 1920, height: 1080 }, scaleFactor: 1 }],
      on() {},
    },
    safeStorage: {
      encryptStringAsync: async (s) => Buffer.concat([Buffer.from('v10'), Buffer.from(s)]),
      decryptStringAsync: (b) => decryptImpl(b),
    },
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
    if (specifier === 'node:fs') {
      return { url: 'data:text/javascript,export const existsSync = (p) => globalThis.__zpMainR22Mock.fs.existsSync(p); export default globalThis.__zpMainR22Mock.fsDefault', shortCircuit: true }
    }
    if (specifier === 'node:fs/promises') {
      return { url: 'data:text/javascript,const f=globalThis.__zpMainR22Mock.fsPromises;export const {readFile,mkdir,open,unlink,rename,writeFile}=f', shortCircuit: true }
    }
    if (specifier === 'electron') {
      return { url: 'data:text/javascript,const e=globalThis.__zpMainR22Mock.electron;export const {app,BrowserWindow,Tray,Menu,nativeImage,ipcMain,session,desktopCapturer,screen,safeStorage,powerSaveBlocker,powerMonitor,clipboard,dialog,Notification}=e', shortCircuit: true }
    }
    if (specifier === './input.js') return { url: 'data:text/javascript,export function inject(){}', shortCircuit: true }
    if (specifier === './lan.js') return { url: 'data:text/javascript,const l=globalThis.__zpMainR22Mock.lan;export const {start,stop,send,listening,addrs}=l', shortCircuit: true }
    if (specifier === './cast.js') return { url: 'data:text/javascript,const c=globalThis.__zpMainR22Mock.cast;export const {stop,serve,find,start,data}=c', shortCircuit: true }
    if (specifier === './system.js') return { url: 'data:text/javascript,const s=globalThis.__zpMainR22Mock.sys;export const {privacy,termCloseAll,annotate,tcpCloseAll}=s', shortCircuit: true }
    return next(specifier, context)
  },
})

async function loadMain(tag) {
  currentHandlers = new Map()
  currentWinWC = null
  await import(`../electron/main.js?case=${tag}`)
  await new Promise((r) => setImmediate(r))
  return { handlers: currentHandlers, sender: currentWinWC }
}

test('orphaned v10 host.bin is moved aside to host.bin.orphaned with original bytes intact', async (t) => {
  if (process.platform !== 'win32') return t.skip('win32-only recovery rule')
  const dir = await realFs.mkdtemp(join(os.tmpdir(), 'zp-r22-orphan-'))
  try {
    currentDir = dir
    const hostBin = join(dir, 'host.bin')
    const orphanBin = `${hostBin}.orphaned`
    const original = Buffer.concat([Buffer.from('v10'), Buffer.alloc(32, 0xab)])
    await realFs.writeFile(hostBin, original)
    decryptImpl = async () => { throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptStringAsync.') }

    const { handlers, sender } = await loadMain('preserve-orphan')
    const val = await handlers.get('cfg:get')({ sender })
    assert.equal(val, null)
    assert.equal(existsSync(hostBin), false)
    assert.equal(existsSync(orphanBin), true)
    assert.deepEqual(await realFs.readFile(orphanBin), original)
  } finally {
    await realFs.rm(dir, { recursive: true, force: true })
  }
})

test('decrypted v10 host.bin with invalid JSON throws instead of moving aside or resetting', async (t) => {
  if (process.platform !== 'win32') return t.skip('win32-only recovery rule')
  const dir = await realFs.mkdtemp(join(os.tmpdir(), 'zp-r22-badjson-'))
  try {
    currentDir = dir
    const hostBin = join(dir, 'host.bin')
    const orphanBin = `${hostBin}.orphaned`
    const original = Buffer.concat([Buffer.from('v10'), Buffer.from('{broken json')])
    await realFs.writeFile(hostBin, original)
    decryptImpl = async (b) => ({ result: b.subarray(3).toString('utf8') })

    const { handlers, sender } = await loadMain('bad-json')
    await assert.rejects(() => handlers.get('cfg:get')({ sender }), SyntaxError)
    assert.equal(existsSync(hostBin), true)
    assert.equal(existsSync(orphanBin), false)
  } finally {
    await realFs.rm(dir, { recursive: true, force: true })
  }
})
