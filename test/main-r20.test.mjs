// Round 20 tests for src/main.ts: delayed <dialog id="dlg"> close races and stale async dialog closures.
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'vite'

const flush = (ms = 20) => new Promise((r) => setTimeout(r, ms))
const defer = () => { let resolve; const promise = new Promise((r) => { resolve = r }); return { promise, resolve } }

let tvBtns = []

function makeEl(tag = 'div') {
  const listeners = new Map()
  const children = new Map()
  return {
    tagName: tag.toUpperCase(),
    innerHTML: '',
    textContent: '',
    className: '',
    returnValue: '',
    open: false,
    dataset: {},
    style: {},
    classList: { toggle() {}, add() {}, remove() {} },
    setAttribute() {},
    addEventListener(type, fn, opts) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push({ fn, once: !!opts?.once })
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type)
      if (!list) return
      const i = list.findIndex((x) => x.fn === fn)
      if (i >= 0) list.splice(i, 1)
    },
    dispatch(type, evt = {}) {
      for (const entry of [...(listeners.get(type) ?? [])]) {
        if (entry.once) this.removeEventListener(type, entry.fn)
        entry.fn({ preventDefault() {}, stopPropagation() {}, ...evt })
      }
    },
    querySelector(sel) {
      if (!children.has(sel)) {
        const el = makeEl(sel === 'form' || sel === '#tf' ? 'form' : sel === 'input' ? 'input' : 'div')
        if (sel === 'form') {
          el.elements = {
            name: { value: 'Host-Edited' },
            ice: { value: '' },
            lock: { checked: true },
            auto: { checked: false },
          }
        }
        if (sel === 'input') el.value = '123456'
        children.set(sel, el)
      }
      return children.get(sel)
    },
    querySelectorAll(sel) { return sel === '[data-tv]' ? tvBtns : [] },
    closest() { return null },
    remove() {},
    select() {},
    showModal() {
      if (this.open) {
        const err = new Error('dialog is already open')
        err.name = 'InvalidStateError'
        throw err
      }
      this.open = true
    },
    close(val) {
      if (val !== undefined) this.returnValue = val
      if (!this.open) return
      this.open = false
      this.dispatch('close')
    },
  }
}

const realSetTimeout = globalThis.setTimeout
globalThis.setTimeout = (fn, ms, ...args) => {
  const h = realSetTimeout(fn, ms, ...args)
  if ((ms ?? 0) >= 1000) h.unref?.()
  return h
}

const appEl = makeEl('div')
const dlgEl = makeEl('dialog')
const toasts = []

let cfg = { hostId: 'h1', name: 'MyPC', devices: [], lockOnEnd: false }
let updateSettingsCalls = []
let newPairingCalls = []
let findTvsImpl = async () => []
let castInfoVal = null
let castToImpl = async () => {}
let totpEnableImpl = async () => true

globalThis.window = {
  zp: {
    autostartGet: async () => false,
    autostartSet: async () => {},
  },
  open() {},
}
globalThis.localStorage = { getItem: () => 'dark', setItem() {} }
globalThis.matchMedia = () => ({ matches: false, addEventListener() {} })
globalThis.location = { hash: '', pathname: '/', search: '' }
globalThis.history = { replaceState() {} }
globalThis.confirm = () => true
globalThis.document = {
  documentElement: { dataset: {}, classList: { add() {}, remove() {} } },
  body: { append(el) { if (el?.className === 'toast') toasts.push(el.textContent) } },
  getElementById: (id) => (id === 'app' ? appEl : id === 'dlg' ? dlgEl : makeEl('div')),
  querySelector: () => ({ setAttribute() {} }),
  createElement: (tag) => makeEl(tag),
}

globalThis.__zpMainR20Mocks = {
  qrcode: () => ({ addData() {}, make() {}, createSvgTag: () => '<svg></svg>' }),
  link: () => ({ lan() {}, onPresence: () => () => {} }),
  unlink() {},
  deriveKeys: async () => ({}),
  parsePairing: () => null,
  listHosts: async () => [],
  removeHost: async () => {},
  saveHost: async () => {},
  activeSessions: () => [],
  castInfo: () => castInfoVal,
  castStop: async () => {},
  castTo: (id) => castToImpl(id),
  findTvs: () => findTvsImpl(),
  hostCfg: () => cfg,
  hostStats: async () => [],
  installUpdate: async () => {},
  isHost: true,
  newPairing: async (name) => { newPairingCalls.push(name); return { code: 'c', link: 'l' } },
  revoke: async () => {},
  saveFailed: () => false,
  startHost: async () => {},
  totpBegin: () => ({ secret: 'SECRET', uri: 'otpauth://totp/x' }),
  totpDisable: async () => { cfg.totp = undefined },
  totpEnable: (secret, code) => totpEnableImpl(secret, code),
  updateInfo: () => null,
  updateSettings: async (name, ice, lock) => { updateSettingsCalls.push({ name, ice, lock }) },
  openSession() {},
  openWall() {},
  I: { moon: '', sun: '', open: '', pencil: '', x: '', settings: '' },
  LOGO: '',
}

const mocks = {
  './style.css': '',
  'qrcode-generator': 'export default globalThis.__zpMainR20Mocks.qrcode;',
  './signal': 'export const { link, unlink } = globalThis.__zpMainR20Mocks;',
  './proto': 'export const { deriveKeys, parsePairing } = globalThis.__zpMainR20Mocks;',
  './store': 'export const { listHosts, removeHost, saveHost } = globalThis.__zpMainR20Mocks;',
  './host': 'export const { activeSessions, castInfo, castStop, castTo, findTvs, hostCfg, hostStats, installUpdate, isHost, newPairing, revoke, saveFailed, startHost, totpBegin, totpDisable, totpEnable, updateInfo, updateSettings } = globalThis.__zpMainR20Mocks;',
  './view': 'export const { openSession } = globalThis.__zpMainR20Mocks;',
  './wall': 'export const { openWall } = globalThis.__zpMainR20Mocks;',
  './icons': 'export const { I, LOGO } = globalThis.__zpMainR20Mocks;',
}

const out = await build({
  configFile: false, logLevel: 'silent',
  plugins: [{
    name: 'mock-main-r20-deps', enforce: 'pre',
    resolveId: (id) => (id in mocks ? '\0' + id.replace(/\.css$/, '.js') : null),
    load: (id) => {
      if (!id.startsWith('\0')) return null
      const key = id.slice(1).replace(/\.js$/, '.css')
      return key in mocks ? mocks[key] : mocks[id.slice(1)]
    },
  }],
  build: { write: false, lib: { entry: 'src/main.ts', formats: ['es'] } },
})
await import('data:text/javascript;base64,' + Buffer.from(out[0].output[0].code).toString('base64'))
await flush(20)

const clickAct = (act) => {
  const btn = { dataset: { act }, closest: () => null }
  appEl.dispatch('click', { target: { closest: (sel) => (sel === '[data-act]' ? btn : null) } })
}

function resetDlg() {
  if (dlgEl.open) dlgEl.close('')
  dlgEl.innerHTML = ''
  dlgEl.returnValue = ''
  tvBtns = []
  toasts.length = 0
  updateSettingsCalls = []
  newPairingCalls = []
  cfg = { hostId: 'h1', name: 'MyPC', devices: [], lockOnEnd: false }
  findTvsImpl = async () => []
  castInfoVal = null
  castToImpl = async () => {}
  totpEnableImpl = async () => true
}

test('delayed close after cancelling ask() does not accept returnValue from a newer dialog', async () => {
  resetDlg()
  clickAct('pair')
  assert.equal(dlgEl.open, true)

  // Browser closes dialog synchronously on Cancel, queuing the 'close' event
  dlgEl.open = false
  dlgEl.returnValue = ''
  clickAct('settings')
  await flush(10)
  assert.equal(dlgEl.open, true)

  // Newer dialog gets confirmed before the stale queued 'close' from ask() fires
  dlgEl.returnValue = 'ok'
  dlgEl.dispatch('close')
  await flush(20)

  assert.deepEqual(newPairingCalls, [])
  dlgEl.close('')
})

test('delayed close after saving showSettings() preserves submit once even if another dialog resets returnValue', async () => {
  resetDlg()
  clickAct('settings')
  await flush(10)
  assert.equal(dlgEl.open, true)

  const form = dlgEl.querySelector('form')
  form.onsubmit({ submitter: { getAttribute: () => 'ok' } })
  dlgEl.open = false
  dlgEl.returnValue = 'ok'

  // Another dialog opens immediately and resets dlg.returnValue before queued close arrives
  clickAct('tv')
  await flush(10)
  dlgEl.returnValue = ''
  dlgEl.dispatch('close')
  await flush(20)

  assert.equal(updateSettingsCalls.length, 1)
  assert.deepEqual(updateSettingsCalls[0], { name: 'Host-Edited', ice: '', lock: true })
  dlgEl.close('')
})

test('late castTo() and totpEnable() resolutions do not close a newer dialog', async () => {
  resetDlg()
  const castD = defer()
  const tvBtn = { dataset: { tv: 'http://tv1' }, textContent: 'TV 1', onclick: null }
  tvBtns = [tvBtn]
  findTvsImpl = async () => [{ id: 'http://tv1', name: 'TV 1' }]
  castToImpl = () => castD.promise
  castInfoVal = null

  clickAct('tv')
  await flush(20)
  assert.equal(typeof tvBtn.onclick, 'function')
  const castPending = tvBtn.onclick()

  dlgEl.close('')
  clickAct('settings')
  await flush(15)
  assert.equal(dlgEl.open, true)
  assert.match(dlgEl.innerHTML, /Cài đặt máy này/)

  castD.resolve()
  await castPending
  await flush(15)
  assert.equal(dlgEl.open, true)
  assert.match(dlgEl.innerHTML, /Cài đặt máy này/)

  // Now check totpEnable() resolving after switching to TV dialog
  const totpD = defer()
  totpEnableImpl = () => totpD.promise
  await dlgEl.querySelector('#totp').onclick()
  await flush(10)
  assert.match(dlgEl.innerHTML, /Bật xác thực 2 lớp/)

  const totpPending = dlgEl.querySelector('#tf').onsubmit({ preventDefault() {} })
  dlgEl.close('')
  tvBtns = []
  findTvsImpl = async () => []
  clickAct('tv')
  await flush(15)
  assert.equal(dlgEl.open, true)
  assert.match(dlgEl.innerHTML, /Chiếu lên TV/)

  totpD.resolve(true)
  await totpPending
  await flush(15)
  assert.equal(dlgEl.open, true)
  assert.match(dlgEl.innerHTML, /Chiếu lên TV/)
  dlgEl.close('')
})
