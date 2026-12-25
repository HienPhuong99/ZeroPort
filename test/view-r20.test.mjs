// Round 20 tests for src/view.ts: opening a new session tears down the previous active session.
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'vite'

const flush = (ms = 0) => new Promise((r) => setTimeout(r, ms))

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
    setPointerCapture() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 500 }),
    querySelector(sel) {
      if (!this._children) this._children = new Map()
      if (!this._children.has(sel)) this._children.set(sel, makeEl(sel === 'input' ? 'input' : sel === 'form' ? 'form' : 'div'))
      return this._children.get(sel)
    },
    querySelectorAll: () => [],
    closest: () => null,
    contains: () => false,
    getContext: () => ({ clearRect() {}, drawImage() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {} }),
    show() { this.open = true },
    showModal() { this.open = true },
    close() { if (!this.open) return; this.open = false; this.dispatch('close') },
    focus() {},
    blur() {},
    setSelectionRange() {},
    click() {},
    animate() {},
  }
}

let els = {}
let winListeners = new Map()
let remotes = []
let clearedIntervals = []
let nextIntervalId = 1

const sessionRoot = makeEl('div')
sessionRoot.querySelector = (sel) => {
  if (!els[sel]) {
    els[sel] = makeEl(sel === 'video' ? 'video' : sel === 'canvas' ? 'canvas' : 'div')
    if (sel === '#menu' || sel === '#note' || sel === '#stats' || sel === '#anno') els[sel].hidden = true
  }
  return els[sel]
}

globalThis.window = { setTimeout, clearTimeout }
globalThis.setInterval = () => nextIntervalId++
globalThis.clearInterval = (id) => { clearedIntervals.push(id) }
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

globalThis.__zpViewR20Mocks = {
  connect: () => {
    const r = {
      sent: [],
      closed: false,
      send(m) { this.sent.push(m) },
      move() {},
      otp() {},
      pc: () => null,
      close() { this.closed = true },
    }
    remotes.push(r)
    return r
  },
  makeTransfer: () => ({ send: async () => {} }),
  openSink: async () => ({ write: async () => {}, close: async () => {} }),
  download: async () => {},
  makeTunnel: () => ({ open() {}, data: async () => {}, close() {} }),
  listHosts: async () => [],
  saveHost: async () => {},
  link: () => ({ lan() {} }),
  cleanAddrs: () => [],
  CLIP_MAX: 65536,
  I: { menu: '', keyboard: '', muted: '', sound: '', full: '', info: '' },
}

const mocks = {
  './controller': 'export const { connect } = globalThis.__zpViewR20Mocks;',
  './files': 'export const { download, makeTransfer, openSink } = globalThis.__zpViewR20Mocks;',
  './tunnel': 'export const { makeTunnel } = globalThis.__zpViewR20Mocks;',
  './store': 'export const { listHosts, saveHost } = globalThis.__zpViewR20Mocks;',
  './proto': 'export const { CLIP_MAX, cleanAddrs } = globalThis.__zpViewR20Mocks;',
  './signal': 'export const { link } = globalThis.__zpViewR20Mocks;',
  './icons': 'export const { I } = globalThis.__zpViewR20Mocks;',
}

globalThis.location = { origin: 'http://localhost', pathname: '/', search: '', hash: '' }
const out = await build({
  configFile: false, logLevel: 'silent',
  plugins: [{
    name: 'mock-view-r20-deps', enforce: 'pre',
    resolveId: (id) => (id in mocks ? '\0' + id : null),
    load: (id) => (id.startsWith('\0') ? mocks[id.slice(1)] : null),
  }],
  build: { write: false, lib: { entry: 'src/view.ts', formats: ['es'] } },
})
const { openSession } = await import('data:text/javascript;base64,' + Buffer.from(out[0].output[0].code).toString('base64'))

const barDo = (a) => { const b = { dataset: { a } }; els['#bar'].dispatch('click', { target: { closest: () => b } }) }
const winDispatch = (type, evt = {}) => {
  for (const fn of [...(winListeners.get(type) ?? [])]) {
    fn({ preventDefault() {}, stopPropagation() {}, target: { closest: () => null }, ...evt })
  }
}

function reset() {
  els = {}
  winListeners = new Map()
  remotes = []
  clearedIntervals = []
  nextIntervalId = 1
}

test('opening a second session tears down the first session without calling its onClose', async () => {
  reset()
  let closed1 = 0, closed2 = 0
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC1', keys: {}, added: 0 }, () => { closed1++ })
  assert.equal(remotes.length, 1)

  openSession({ hostId: 'h2', devId: 'd2', name: 'PC2', keys: {}, added: 0 }, () => { closed2++ })
  assert.equal(remotes.length, 2)
  assert.equal(remotes[0].closed, true)
  assert.equal(remotes[1].closed, false)
  assert.equal(closed1, 0)
  assert.equal(closed2, 0)
  assert.deepEqual(clearedIntervals, [1])

  winDispatch('keydown', { code: 'KeyA', key: 'a', keyCode: 65 })
  await flush(0)
  assert.deepEqual(remotes[0].sent, [])
  assert.deepEqual(remotes[1].sent, [{ t: 'k', c: 'KeyA', d: 1 }])

  barDo('close')
  assert.equal(remotes[1].closed, true)
  assert.equal(closed1, 0)
  assert.equal(closed2, 1)
  assert.deepEqual(clearedIntervals, [1, 2])
})

test('closing the replacement session only triggers its own teardown and onClose', () => {
  reset()
  let closed1 = 0, closed2 = 0
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC1', keys: {}, added: 0 }, () => { closed1++ })
  openSession({ hostId: 'h2', devId: 'd2', name: 'PC2', keys: {}, added: 0 }, () => { closed2++ })
  barDo('close')
  assert.equal(closed1, 0)
  assert.equal(closed2, 1)
  assert.equal(remotes[0].closed, true)
  assert.equal(remotes[1].closed, true)
})
