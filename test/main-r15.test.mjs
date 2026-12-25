// Round 15 tests for src/main.ts: concurrent <dialog id="dlg"> races and saveFailed() toast wording.
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'vite'

const flush = (ms = 20) => new Promise((r) => setTimeout(r, ms))
const defer = () => { let resolve; const promise = new Promise((r) => { resolve = r }); return { promise, resolve } }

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
        const el = makeEl(sel === 'form' ? 'form' : sel === 'input' ? 'input' : 'div')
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
    querySelectorAll() { return [] },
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
      this._showModalCalls = (this._showModalCalls ?? 0) + 1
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
let unsaved = false
let autostartGetImpl = async () => false
let autostartSetCalls = []
let updateSettingsCalls = []
let findTvsImpl = async () => []
let totpEnableResult = true

globalThis.window = {
  zp: {
    autostartGet: () => autostartGetImpl(),
    autostartSet: async (v) => { autostartSetCalls.push(v) },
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

globalThis.__zpMainR15Mocks = {
  qrcode: () => ({ addData() {}, make() {}, createSvgTag: () => '<svg></svg>' }),
  link: () => ({ lan() {}, onPresence: () => () => {} }),
  unlink() {},
  deriveKeys: async () => ({}),
  parsePairing: () => null,
  listHosts: async () => [],
  removeHost: async () => {},
  saveHost: async () => {},
  activeSessions: () => [],
  castInfo: () => null,
  castStop: async () => {},
  castTo: async () => {},
  findTvs: () => findTvsImpl(),
  hostCfg: () => cfg,
  hostStats: async () => [],
  installUpdate: async () => {},
  isHost: true,
  newPairing: async () => ({ code: 'c', link: 'l' }),
  revoke: async () => {},
  saveFailed: () => unsaved,
  startHost: async () => {},
  totpBegin: () => ({ secret: 'SECRET', uri: 'otpauth://totp/x' }),
  totpDisable: async () => { cfg.totp = undefined },
  totpEnable: async () => totpEnableResult,
  updateInfo: () => null,
  updateSettings: async (name, ice, lock) => { updateSettingsCalls.push({ name, ice, lock }) },
  openSession() {},
  openWall() {},
  I: { moon: '', sun: '', open: '', pencil: '', x: '', settings: '' },
  LOGO: '',
}

const mocks = {
  './style.css': '',
  'qrcode-generator': 'export default globalThis.__zpMainR15Mocks.qrcode;',
  './signal': 'export const { link, unlink } = globalThis.__zpMainR15Mocks;',
  './proto': 'export const { deriveKeys, parsePairing } = globalThis.__zpMainR15Mocks;',
  './store': 'export const { listHosts, removeHost, saveHost } = globalThis.__zpMainR15Mocks;',
  './host': 'export const { activeSessions, castInfo, castStop, castTo, findTvs, hostCfg, hostStats, installUpdate, isHost, newPairing, revoke, saveFailed, startHost, totpBegin, totpDisable, totpEnable, updateInfo, updateSettings } = globalThis.__zpMainR15Mocks;',
  './view': 'export const { openSession } = globalThis.__zpMainR15Mocks;',
  './wall': 'export const { openWall } = globalThis.__zpMainR15Mocks;',
  './icons': 'export const { I, LOGO } = globalThis.__zpMainR15Mocks;',
}

const out = await build({
  configFile: false, logLevel: 'silent',
  plugins: [{
    name: 'mock-main-r15-deps', enforce: 'pre',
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
  dlgEl._showModalCalls = 0
  dlgEl.innerHTML = ''
  dlgEl.returnValue = ''
  toasts.length = 0
  updateSettingsCalls = []
  autostartSetCalls = []
  unsaved = false
  cfg = { hostId: 'h1', name: 'MyPC', devices: [], lockOnEnd: false }
  autostartGetImpl = async () => false
  findTvsImpl = async () => []
}

test('double-clicking settings while autostartGet is pending opens dialog once and saves once', async () => {
  resetDlg()
  const d1 = defer(), d2 = defer()
  let n = 0
  autostartGetImpl = () => (++n === 1 ? d1.promise : d2.promise)

  clickAct('settings')
  clickAct('settings')
  d1.resolve(true)
  d2.resolve(false)
  await flush(20)

  assert.equal(dlgEl._showModalCalls, 1)
  assert.equal(dlgEl.open, true)
  assert.match(dlgEl.innerHTML, /Cài đặt máy này/)

  dlgEl.close('ok')
  await flush(20)
  assert.equal(updateSettingsCalls.length, 1)
  assert.deepEqual(updateSettingsCalls[0], { name: 'Host-Edited', ice: '', lock: true })
  assert.deepEqual(toasts, ['Đã lưu'])
})

test('stale findTvs response does not overwrite a newer TV dialog', async () => {
  resetDlg()
  const d1 = defer(), d2 = defer()
  let n = 0
  findTvsImpl = () => (++n === 1 ? d1.promise : d2.promise)

  clickAct('tv')
  await flush(10)
  assert.equal(dlgEl.open, true)

  dlgEl.close('')
  clickAct('tv')
  await flush(10)
  assert.equal(dlgEl.open, true)

  const box = dlgEl.querySelector('#tvs')
  box.innerHTML = 'Đang tìm...'

  d1.resolve([{ id: 'http://old', name: 'TV Cũ' }])
  await flush(20)
  assert.doesNotMatch(box.innerHTML, /TV Cũ/)

  d2.resolve([{ id: 'http://new', name: 'TV Mới' }])
  await flush(20)
  assert.match(box.innerHTML, /TV Mới/)

  dlgEl.close('')
})

test('toasts report disk-save retry when saveFailed() is true', async () => {
  resetDlg()
  unsaved = true

  // 1. Settings save
  clickAct('settings')
  await flush(20)
  dlgEl.close('ok')
  await flush(20)
  assert.deepEqual(toasts, ['Đã áp dụng — đang tự thử lưu lại xuống đĩa'])

  // 2. Disable 2FA
  toasts.length = 0
  cfg.totp = { secret: 'S', last: 1 }
  clickAct('settings')
  await flush(20)
  await dlgEl.querySelector('#totp').onclick()
  await flush(20)
  assert.deepEqual(toasts, ['Đã tắt xác thực 2 lớp — đang tự thử lưu lại xuống đĩa'])

  // 3. Enable 2FA
  toasts.length = 0
  cfg.totp = undefined
  clickAct('settings')
  await flush(20)
  await dlgEl.querySelector('#totp').onclick()
  await flush(20)
  await dlgEl.querySelector('#tf').onsubmit({ preventDefault() {} })
  await flush(20)
  assert.deepEqual(toasts, ['Đã bật xác thực 2 lớp — đang tự thử lưu lại xuống đĩa'])
})
