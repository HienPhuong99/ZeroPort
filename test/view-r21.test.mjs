// Round 21 tests for src/view.ts: late tcpListen panel overwrite guard and annotation stroke cleanup.
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'vite'

const flush = (ms = 0) => new Promise((r) => setTimeout(r, ms))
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
      if (!this._children.has(sel)) {
        const el = makeEl(sel === 'input' ? 'input' : sel === 'form' || sel === '#tcpf' ? 'form' : 'div')
        if (sel === '#tcpf') el.elements = { lp: { value: '2222' }, rp: { value: '22' } }
        this._children.set(sel, el)
      }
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
let sent = []
let tcpListenImpl = async () => {}

const sessionRoot = makeEl('div')
sessionRoot.querySelector = (sel) => {
  if (!els[sel]) {
    els[sel] = makeEl(sel === 'video' ? 'video' : sel === 'canvas' || sel === '#anno' ? 'canvas' : 'div')
    if (sel === '#menu' || sel === '#note' || sel === '#stats' || sel === '#anno' || sel === '#anno-bar') els[sel].hidden = true
  }
  return els[sel]
}

globalThis.window = {
  setTimeout,
  clearTimeout,
  zp: {
    onTcpCtl: () => () => {},
    tcpListen: (...args) => tcpListenImpl(...args),
    tcpUnlisten() {},
    tcpCloseAll() {},
    tcpAck() {},
  },
}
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

globalThis.__zpViewR21Mocks = {
  connect: () => ({ send: (m) => sent.push(m), move() {}, otp() {}, pc: () => null, close() {} }),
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
  './controller': 'export const { connect } = globalThis.__zpViewR21Mocks;',
  './files': 'export const { download, makeTransfer, openSink } = globalThis.__zpViewR21Mocks;',
  './tunnel': 'export const { makeTunnel } = globalThis.__zpViewR21Mocks;',
  './store': 'export const { listHosts, saveHost } = globalThis.__zpViewR21Mocks;',
  './proto': 'export const { CLIP_MAX, cleanAddrs } = globalThis.__zpViewR21Mocks;',
  './signal': 'export const { link } = globalThis.__zpViewR21Mocks;',
  './icons': 'export const { I } = globalThis.__zpViewR21Mocks;',
}

globalThis.location = { origin: 'http://localhost', pathname: '/', search: '', hash: '' }
const out = await build({
  configFile: false, logLevel: 'silent',
  plugins: [{
    name: 'mock-view-r21-deps', enforce: 'pre',
    resolveId: (id) => (id in mocks ? '\0' + id : null),
    load: (id) => (id.startsWith('\0') ? mocks[id.slice(1)] : null),
  }],
  build: { write: false, lib: { entry: 'src/view.ts', formats: ['es'] } },
})
const { openSession } = await import('data:text/javascript;base64,' + Buffer.from(out[0].output[0].code).toString('base64'))

const menuDo = (m) => { const b = { dataset: { m } }; els['#menu'].dispatch('click', { target: { closest: () => b } }) }
const barDo = (a) => { const b = { dataset: { a } }; els['#bar'].dispatch('click', { target: { closest: () => b } }) }
const winDispatch = (type, evt = {}) => {
  for (const fn of [...(winListeners.get(type) ?? [])]) {
    fn({ preventDefault() {}, stopPropagation() {}, target: { closest: () => null }, ...evt })
  }
}

function reset() {
  els = {}
  winListeners = new Map()
  sent = []
  tcpListenImpl = async () => {}
}

test('late tcpListen() resolution does not overwrite Terminal panel opened meanwhile', async () => {
  reset()
  const listenD = defer()
  tcpListenImpl = () => listenD.promise
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})

  menuDo('tcp')
  assert.equal(els['#panel'].open, true)
  assert.match(els['#panel'].innerHTML, /Chuyển tiếp cổng TCP/)

  const form = els['#panel'].querySelector('#tcpf')
  form.dispatch('submit', { target: form })
  menuDo('term')
  assert.match(els['#panel'].innerHTML, /Terminal/)

  listenD.resolve()
  await flush(15)
  assert.equal(els['#panel'].open, true)
  assert.match(els['#panel'].innerHTML, /Terminal/)
  assert.doesNotMatch(els['#panel'].innerHTML, /Chuyển tiếp cổng TCP/)

  barDo('close')
})

test('exiting annotation mode while pointer is down resets stroke so re-entering sends no phantom stroke', () => {
  reset()
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})

  menuDo('anno')
  els['#anno'].dispatch('pointerdown', { pointerId: 1, clientX: 100, clientY: 100 })
  els['#anno-bar'].dispatch('click', { target: { closest: () => ({ id: 'anno-exit', dataset: {} }) } })
  assert.equal(els['#anno'].hidden, true)

  menuDo('anno')
  sent.length = 0
  els['#anno'].dispatch('pointermove', { pointerId: 1, clientX: 500, clientY: 250 })
  els['#anno'].dispatch('pointerup', { pointerId: 1 })
  assert.deepEqual(sent.filter((m) => m.t === 'anno' && Array.isArray(m.pts)), [])

  barDo('close')
})

test('window blur and openPanel finish active annotation stroke cleanly', async () => {
  reset()
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})

  menuDo('anno')
  els['#anno'].dispatch('pointerdown', { pointerId: 1, clientX: 100, clientY: 100 })
  els['#anno'].dispatch('pointermove', { pointerId: 1, clientX: 300, clientY: 200 })
  sent.length = 0

  winDispatch('blur')
  await flush(0)
  assert.equal(sent.filter((m) => m.t === 'anno' && Array.isArray(m.pts)).length, 1)

  sent.length = 0
  els['#anno'].dispatch('pointermove', { pointerId: 1, clientX: 600, clientY: 300 })
  assert.deepEqual(sent, [])

  els['#anno'].dispatch('pointerdown', { pointerId: 2, clientX: 100, clientY: 100 })
  els['#anno'].dispatch('pointermove', { pointerId: 2, clientX: 250, clientY: 150 })
  sent.length = 0

  menuDo('power')
  await flush(0)
  assert.equal(sent.filter((m) => m.t === 'anno' && Array.isArray(m.pts)).length, 1)

  sent.length = 0
  els['#anno'].dispatch('pointermove', { pointerId: 2, clientX: 700, clientY: 350 })
  assert.deepEqual(sent, [])

  barDo('close')
})
