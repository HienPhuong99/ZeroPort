// Tests for orphaned host.bin recovery (Windows safeStorage without Local State), cfg:reset, and lazy startHost save.
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import * as realFs from 'node:fs/promises'
import realFsSync, { existsSync } from 'node:fs'
import { join } from 'node:path'
import os from 'node:os'
import { build } from 'vite'

let currentDir = ''
let currentHandlers = new Map()
let currentWinWC = null
let decryptImpl = async () => { throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptStringAsync.') }

globalThis.__zpCfgRecMock = {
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
      getVersion: () => '0.2.5',
      isPackaged: false,
      setPath() {},
      getLoginItemSettings: () => ({ openAtLogin: false }),
      setLoginItemSettings() {},
    },
    BrowserWindow: class {
      constructor() {
        this.webContents = { on() {}, setWindowOpenHandler() {}, isDestroyed: () => false, send() {} }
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
      return { url: 'data:text/javascript,export const existsSync = (p) => globalThis.__zpCfgRecMock.fs.existsSync(p); export default globalThis.__zpCfgRecMock.fsDefault', shortCircuit: true }
    }
    if (specifier === 'node:fs/promises') {
      return { url: 'data:text/javascript,const f=globalThis.__zpCfgRecMock.fsPromises;export const {readFile,mkdir,open,unlink,rename,writeFile}=f', shortCircuit: true }
    }
    if (specifier === 'electron') {
      return { url: 'data:text/javascript,const e=globalThis.__zpCfgRecMock.electron;export const {app,BrowserWindow,Tray,Menu,nativeImage,ipcMain,session,desktopCapturer,screen,safeStorage,powerSaveBlocker,powerMonitor,clipboard,dialog,Notification}=e', shortCircuit: true }
    }
    if (specifier === './input.js') return { url: 'data:text/javascript,export function inject(){}', shortCircuit: true }
    if (specifier === './lan.js') return { url: 'data:text/javascript,const l=globalThis.__zpCfgRecMock.lan;export const {start,stop,send,listening,addrs}=l', shortCircuit: true }
    if (specifier === './cast.js') return { url: 'data:text/javascript,const c=globalThis.__zpCfgRecMock.cast;export const {stop,serve,find,start,data}=c', shortCircuit: true }
    if (specifier === './system.js') return { url: 'data:text/javascript,const s=globalThis.__zpCfgRecMock.sys;export const {privacy,termCloseAll,annotate,tcpCloseAll}=s', shortCircuit: true }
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

test('cfg:get resets orphaned v10 host.bin when Local State did not exist at boot on win32', async (t) => {
  if (process.platform !== 'win32') return t.skip('win32-only recovery rule')
  const dir = await realFs.mkdtemp(join(os.tmpdir(), 'zp-cfg-nols-'))
  try {
    currentDir = dir
    const hostBin = join(dir, 'host.bin')
    await realFs.writeFile(hostBin, Buffer.concat([Buffer.from('v10'), Buffer.alloc(32, 0xab)]))
    decryptImpl = async () => { throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptStringAsync.') }

    const { handlers, sender } = await loadMain('no-ls')
    const val = await handlers.get('cfg:get')({ sender })
    assert.equal(val, null)
    assert.equal(existsSync(hostBin), false, 'orphaned host.bin should be unlinked')
  } finally {
    await realFs.rm(dir, { recursive: true, force: true })
  }
})

test('cfg:get fails loudly and preserves host.bin when Local State existed at boot', async () => {
  const dir = await realFs.mkdtemp(join(os.tmpdir(), 'zp-cfg-withls-'))
  try {
    currentDir = dir
    const hostBin = join(dir, 'host.bin')
    await realFs.writeFile(join(dir, 'Local State'), '{}')
    await realFs.writeFile(hostBin, Buffer.concat([Buffer.from('v10'), Buffer.alloc(32, 0xcd)]))
    decryptImpl = async () => { throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptStringAsync.') }

    const { handlers, sender } = await loadMain('with-ls')
    await assert.rejects(() => handlers.get('cfg:get')({ sender }), /decrypting/)
    assert.equal(existsSync(hostBin), true, 'host.bin must be preserved when Local State existed')
  } finally {
    await realFs.rm(dir, { recursive: true, force: true })
  }
})

test('cfg:reset deletes host.bin and succeeds when host.bin is missing', async () => {
  const dir = await realFs.mkdtemp(join(os.tmpdir(), 'zp-cfg-reset-'))
  try {
    currentDir = dir
    const hostBin = join(dir, 'host.bin')
    await realFs.writeFile(hostBin, Buffer.from('v10abc'))

    const { handlers, sender } = await loadMain('reset')
    await handlers.get('cfg:reset')({ sender })
    assert.equal(existsSync(hostBin), false, 'host.bin should be deleted')
    await handlers.get('cfg:reset')({ sender }) // idempotent when already absent
  } finally {
    await realFs.rm(dir, { recursive: true, force: true })
  }
})

test('cfg:set writes zp1 direct DPAPI host.bin and cfg:get reads it back without Local State', async (t) => {
  if (process.platform !== 'win32') return t.skip('win32-only DPAPI test')
  const dir = await realFs.mkdtemp(join(os.tmpdir(), 'zp-cfg-dpapi-'))
  try {
    currentDir = dir
    decryptImpl = async () => { throw new Error('safeStorage must not be called for zp1') }
    const { handlers, sender } = await loadMain('zp1-roundtrip')
    const sample = { hostId: 'h-dpapi', name: 'Máy nhà', devices: [{ id: 'd1', name: 'Phone' }] }
    await handlers.get('cfg:set')({ sender }, sample)

    const raw = await realFs.readFile(join(dir, 'host.bin'))
    assert.equal(raw.subarray(0, 3).toString('ascii'), 'zp1')
    assert.equal(existsSync(join(dir, 'Local State')), false)
    assert.deepEqual(await handlers.get('cfg:get')({ sender }), sample)
  } finally {
    await realFs.rm(dir, { recursive: true, force: true })
  }
})

test('cfg:get migrates readable legacy v10 host.bin to zp1 on win32', async (t) => {
  if (process.platform !== 'win32') return t.skip('win32-only DPAPI migration test')
  const dir = await realFs.mkdtemp(join(os.tmpdir(), 'zp-cfg-migrate-'))
  try {
    currentDir = dir
    const hostBin = join(dir, 'host.bin')
    const sample = { hostId: 'h-legacy', name: 'Old Host', devices: [] }
    await realFs.writeFile(join(dir, 'Local State'), '{}')
    await realFs.writeFile(hostBin, Buffer.concat([Buffer.from('v10'), Buffer.from(JSON.stringify(sample))]))
    decryptImpl = async (b) => ({ result: b.subarray(3).toString('utf8') })

    const { handlers, sender } = await loadMain('v10-migrate')
    assert.deepEqual(await handlers.get('cfg:get')({ sender }), sample)

    const migrated = await realFs.readFile(hostBin)
    assert.equal(migrated.subarray(0, 3).toString('ascii'), 'zp1')

    decryptImpl = async () => { throw new Error('safeStorage must not be called after migration') }
    assert.deepEqual(await handlers.get('cfg:get')({ sender }), sample)
  } finally {
    await realFs.rm(dir, { recursive: true, force: true })
  }
})

test('cfg:get resets orphaned v10 host.bin when Local State was created after host.bin', async (t) => {
  if (process.platform !== 'win32') return t.skip('win32-only recovery rule')
  const dir = await realFs.mkdtemp(join(os.tmpdir(), 'zp-cfg-newer-ls-'))
  try {
    currentDir = dir
    const hostBin = join(dir, 'host.bin')
    await realFs.writeFile(hostBin, Buffer.concat([Buffer.from('v10'), Buffer.alloc(32, 0xef)]))
    const past = new Date(Date.now() - 60_000)
    await realFs.utimes(hostBin, past, past)
    await realFs.writeFile(join(dir, 'Local State'), '{}')
    decryptImpl = async () => { throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptStringAsync.') }

    const { handlers, sender } = await loadMain('newer-ls')
    const val = await handlers.get('cfg:get')({ sender })
    assert.equal(val, null)
    assert.equal(existsSync(hostBin), false, 'orphaned host.bin older than Local State should be unlinked')
  } finally {
    await realFs.rm(dir, { recursive: true, force: true })
  }
})

test('startHost does not eagerly save fresh null config, and does save when closing open log entry', async () => {
  let saved = 0
  let nextCfg = null
  const zp = new Proxy({
    platform: 'win32',
    cfgGet: async () => nextCfg,
    cfgSet: async (c) => { saved++; nextCfg = structuredClone(c) },
    hostname: async () => 'test-host',
    lanAddrs: async () => [],
    macs: async () => [],
    updateCheck: async () => null,
    displays: async () => ({ display: '1', displays: [] }),
  }, { get: (o, k) => o[k] ?? (() => {}) })

  const prevWindow = globalThis.window
  const prevZp = globalThis.zp
  const prevSig = globalThis.__signal
  const prevSetInterval = globalThis.setInterval
  const timers = []
  globalThis.setInterval = (fn, ms) => { const id = prevSetInterval(fn, ms); timers.push(id); return id }
  Object.assign(globalThis, {
    window: { zp }, zp,
    __signal: { link: () => ({ send() {}, onMsg() {} }), supa: { rpc() {} } },
  })
  try {
    const out = await build({
      configFile: false, logLevel: 'silent',
      plugins: [{
        name: 'fakes', enforce: 'pre',
        resolveId: (id) => (id === './signal' ? '\0signal' : /entry$/.test(id) ? '\0entry' : null),
        load: (id) => (id === '\0signal' ? 'export const { link, supa } = globalThis.__signal' : id === '\0entry' ? `export * from '/src/host.ts'` : null),
      }],
      build: { write: false, minify: false, target: 'es2022', lib: { entry: 'entry', formats: ['es'], fileName: 'h' } },
    })
    const code = [out].flat()[0].output[0].code
    const h = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))

    saved = 0
    nextCfg = null
    await h.startHost(() => {})
    assert.equal(saved, 0, 'must not call cfgSet on fresh null config')

    saved = 0
    nextCfg = { hostId: 'h1', name: 'host', devices: [], log: [{ devId: 'd1', dev: 'phone', from: 1000 }] }
    await h.startHost(() => {})
    assert.equal(saved, 1, 'must call cfgSet when closing open log entry')
    assert.equal(nextCfg.log[0].to, 0)
  } finally {
    timers.forEach((id) => clearInterval(id))
    globalThis.setInterval = prevSetInterval
    if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow
    if (prevZp === undefined) delete globalThis.zp; else globalThis.zp = prevZp
    if (prevSig === undefined) delete globalThis.__signal; else globalThis.__signal = prevSig
  }
})
