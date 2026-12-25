// Round 15 tests for src/view.ts: async panel races (sysinfo, showWol) and strict showModal() guard.
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'vite'

const flush = (ms = 20) => new Promise((r) => setTimeout(r, ms))
const defer = () => { let resolve; const promise = new Promise((r) => { resolve = r }); return { promise, resolve } }

function makeEl(tag = 'div') {
  const listeners = new Map()
  return {
    tagName: tag.toUpperCase(),
    hidden: false,
    open: false,
    innerHTML: '',
    textContent: '',
    value: '',
    dataset: {},
    style: {},
    clientWidth: 1000,
    clientHeight: 500,
    videoWidth: 0,
    videoHeight: 0,
    srcObject: null,
    muted: true,
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener(type, fn, opts) {
      if (!listeners.has(type)) listeners.set(type, [])
      const entry = { fn, once: !!opts?.once }
      listeners.get(type).push(entry)
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type)
      if (!list) return
      const i = list.findIndex((x) => x.fn === fn)
      if (i >= 0) list.splice(i, 1)
    },
    dispatch(type, evt = {}) {
      const list = [...(listeners.get(type) ?? [])]
      for (const entry of list) {
        if (entry.once) this.removeEventListener(type, entry.fn)
        entry.fn({ preventDefault() {}, stopPropagation() {}, ...evt })
      }
    },
    setPointerCapture() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 500 }),
    querySelector(sel) {
      if (!this._children) this._children = new Map()
      if (!this._children.has(sel)) {
        const el = makeEl(sel === 'input' ? 'input' : sel === 'form' ? 'form' : 'div')
        this._children.set(sel, el)
      }
      return this._children.get(sel)
    },
    querySelectorAll: () => [],
    contains: () => false,
    getContext: () => ({ clearRect() {}, drawImage() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {} }),
    show() { this.open = true },
    showModal() {
      if (this.open) {
        const err = new Error('dialog is already open')
        err.name = 'InvalidStateError'
        throw err
      }
      this.open = true
    },
    close() {
      if (!this.open) return
      this.open = false
      this.dispatch('close')
    },
    focus() {},
    blur() {},
    setSelectionRange() {},
    click() {},
    animate() {},
  }
}

let els = {}
let winListeners = new Map()
let lastConnectOn = null
let listHostsImpl = async () => []

const sessionRoot = makeEl('div')
sessionRoot.querySelector = (sel) => {
  if (!els[sel]) {
    els[sel] = makeEl(sel === 'video' ? 'video' : sel === 'canvas' ? 'canvas' : 'div')
    if (sel === '#menu' || sel === '#note' || sel === '#stats') els[sel].hidden = true
  }
  return els[sel]
}

globalThis.window = { setTimeout, clearTimeout }
globalThis.document = {
  getElementById: (id) => (id === 'session' ? sessionRoot : makeEl('div')),
  addEventListener() {},
  removeEventListener() {},
  createElement: (tag) => makeEl(tag),
  pointerLockElement: null,
  fullscreenElement: null,
  documentElement: { requestFullscreen: async () => {} },
  exitFullscreen: async () => {},
  exitPointerLock() {},
  activeElement: null,
}
globalThis.matchMedia = () => ({ matches: false })
globalThis.devicePixelRatio = 1
globalThis.history = { state: null, pushState(s) { this.state = s }, replaceState(s) { this.state = s } }
globalThis.addEventListener = (type, fn, opts) => {
  if (!winListeners.has(type)) winListeners.set(type, [])
  winListeners.get(type).push(fn)
  opts?.signal?.addEventListener?.('abort', () => {
    const list = winListeners.get(type)
    const i = list?.indexOf(fn) ?? -1
    if (i >= 0) list.splice(i, 1)
  })
}
globalThis.removeEventListener = (type, fn) => {
  const list = winListeners.get(type)
  const i = list?.indexOf(fn) ?? -1
  if (i >= 0) list.splice(i, 1)
}
globalThis.requestAnimationFrame = () => 1
globalThis.cancelAnimationFrame = () => {}
globalThis.MediaRecorder = class { constructor() { throw new Error('unsupported') } }

globalThis.__zpViewR15Mocks = {
  connect: (_h, on) => {
    lastConnectOn = on
    return { send() {}, move() {}, otp() {}, pc: () => null, close() {} }
  },
  makeTransfer: () => ({ send: async () => {} }),
  openSink: async () => ({ write: async () => {}, close: async () => {} }),
  download: async () => {},
  makeTunnel: () => ({ open() {}, data: async () => {}, close() {} }),
  listHosts: () => listHostsImpl(),
  saveHost: async () => {},
  link: () => ({ lan() {} }),
  cleanAddrs: () => [],
  CLIP_MAX: 65536,
  I: { menu: '', keyboard: '', muted: '', sound: '', full: '', info: '' },
}

const mocks = {
  './controller': 'export const { connect } = globalThis.__zpViewR15Mocks;',
  './files': 'export const { download, makeTransfer, openSink } = globalThis.__zpViewR15Mocks;',
  './tunnel': 'export const { makeTunnel } = globalThis.__zpViewR15Mocks;',
  './store': 'export const { listHosts, saveHost } = globalThis.__zpViewR15Mocks;',
  './proto': 'export const { CLIP_MAX, cleanAddrs } = globalThis.__zpViewR15Mocks;',
  './signal': 'export const { link } = globalThis.__zpViewR15Mocks;',
  './icons': 'export const { I } = globalThis.__zpViewR15Mocks;',
}

globalThis.location = { origin: 'http://localhost', pathname: '/', search: '', hash: '' }
const out = await build({
  configFile: false, logLevel: 'silent',
  plugins: [{
    name: 'mock-view-r15-deps', enforce: 'pre',
    resolveId: (id) => (id in mocks ? '\0' + id : null),
    load: (id) => (id.startsWith('\0') ? mocks[id.slice(1)] : null),
  }],
  build: { write: false, lib: { entry: 'src/view.ts', formats: ['es'] } },
})
const { openSession } = await import('data:text/javascript;base64,' + Buffer.from(out[0].output[0].code).toString('base64'))

const menuDo = (m) => { const b = { dataset: { m } }; els['#menu'].dispatch('click', { target: { closest: () => b } }) }
const barDo = (a) => { const b = { dataset: { a } }; els['#bar'].dispatch('click', { target: { closest: () => b } }) }
const sysinfoMsg = () => ({ t: 'sysinfo', host: 'H', user: 'u', os: 'win', cpu: 'cpu', memUsed: 1 << 30, memTotal: 4 << 30, uptime: 120, procs: [] })

function reset() {
  els = {}
  winListeners = new Map()
  lastConnectOn = null
  listHostsImpl = async () => []
}

test('late sysinfo reply does not overwrite an open Terminal panel', () => {
  reset()
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})

  menuDo('info')
  menuDo('term')
  assert.equal(els['#panel'].open, true)
  assert.match(els['#panel'].innerHTML, /Terminal/)

  lastConnectOn.ctl(sysinfoMsg())
  assert.equal(els['#panel'].open, true)
  assert.match(els['#panel'].innerHTML, /Terminal/)
  assert.doesNotMatch(els['#panel'].innerHTML, /Thông tin hệ thống/)

  barDo('close')
})

test('late sysinfo reply does not reopen a closed System Info panel', () => {
  reset()
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})

  menuDo('info')
  lastConnectOn.ctl(sysinfoMsg())
  assert.equal(els['#panel'].open, true)
  assert.match(els['#panel'].innerHTML, /Thông tin hệ thống/)

  els['#panel'].close()
  assert.equal(els['#panel'].open, false)

  lastConnectOn.ctl(sysinfoMsg())
  assert.equal(els['#panel'].open, false)

  barDo('close')
})

test('stale showWol resolution does not overwrite Power panel opened meanwhile', async () => {
  reset()
  const hostsDeferred = defer()
  listHostsImpl = () => hostsDeferred.promise
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})

  menuDo('wol')
  menuDo('power')
  assert.equal(els['#panel'].open, true)
  assert.match(els['#panel'].innerHTML, /Khoá \/ nguồn máy chủ/)

  hostsDeferred.resolve([{ hostId: 'h2', devId: 'd2', name: 'Other', macs: ['aa:bb:cc:dd:ee:ff'] }])
  await flush(15)
  assert.equal(els['#panel'].open, true)
  assert.match(els['#panel'].innerHTML, /Khoá \/ nguồn máy chủ/)
  assert.doesNotMatch(els['#panel'].innerHTML, /Wake-on-LAN/)

  barDo('close')
})

test('queued close event from previous panel does not cancel a new sysinfo request', () => {
  reset()
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})

  // Open Power panel, then simulate browser closing it synchronously while queuing the 'close' event
  menuDo('power')
  assert.equal(els['#panel'].open, true)
  els['#panel'].open = false

  // User clicks System Info before the queued 'close' event arrives
  menuDo('info')
  els['#panel'].dispatch('close')

  lastConnectOn.ctl(sysinfoMsg())
  assert.equal(els['#panel'].open, true)
  assert.match(els['#panel'].innerHTML, /Thông tin hệ thống/)

  barDo('close')
})

test('progress of other files does not wipe the message about a file that failed', () => {
  reset()
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})
  const text = () => els['#note'].textContent, up = (name) => lastConnectOn.ctl({ t: 'xfer', dir: 'up', name, done: 5, size: 5 })
  up('a.txt')
  assert.match(text(), /a\.txt/)
  lastConnectOn.ctl({ t: 'note', s: 'b.bin hỏng', ms: 10_000 })
  up('c.txt')
  assert.equal(text(), 'b.bin hỏng')
  lastConnectOn.ctl({ t: 'note', s: 'd.bin hỏng', ms: 10_000 })
  assert.equal(text(), 'b.bin hỏng · d.bin hỏng')
  barDo('close')
})
