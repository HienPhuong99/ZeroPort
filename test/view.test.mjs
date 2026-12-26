// src/view.ts run bundled against minimal DOM + controller/store mocks (no network, no Supabase).
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'vite'

const flush = () => new Promise((r) => setTimeout(r, 15))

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
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(fn)
    },
    removeEventListener() {},
    dispatch(type, evt = {}) {
      for (const fn of listeners.get(type) ?? []) fn({ preventDefault() {}, stopPropagation() {}, ...evt })
    },
    setPointerCapture() {},
    getBoundingClientRect: () => ({ left: 100, top: 100, width: 0, height: 0 }),
    querySelector(sel) {
      if (sel === 'strong') return this._strong ??= makeEl('strong')
      if (sel === 'form') return this._form ??= makeEl('form')
      if (sel === 'input') return this._input ??= makeEl('input')
      if (sel === 'button:not([hidden])') return makeEl('button')
      return makeEl('div')
    },
    querySelectorAll: () => [],
    contains: () => false,
    getContext: () => ({ clearRect() {}, drawImage() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {} }),
    show() { this.open = true },
    showModal() { this.open = true },
    close() { this.open = false },
    focus() {},
    blur() {},
    setSelectionRange() {},
    click() {},
    animate() {},
  }
}

let els = {}
let connectCalls = 0
let lastSent = []
let lastConnectOn = null
let lastTransferFailed = null
let saveHostHook = async () => {}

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
globalThis.addEventListener = () => {}
globalThis.removeEventListener = () => {}
globalThis.requestAnimationFrame = () => 1
globalThis.cancelAnimationFrame = () => {}
globalThis.MediaRecorder = class {
  constructor() { throw new Error('unsupported') }
}

globalThis.__zpViewMocks = {
  connect: (_h, on) => {
    connectCalls++
    lastConnectOn = on
    return {
      send: (m) => lastSent.push(m),
      move: (m) => lastSent.push(m),
      otp() {},
      pc: () => null,
      close() {},
    }
  },
  makeTransfer: (_ch, _open, _progress, failed) => {
    lastTransferFailed = failed
    return { send: async () => {} }
  },
  openSink: async () => ({ write: async () => {}, close: async () => {} }),
  download: async () => {},
  makeTunnel: () => ({ open() {}, data: async () => {}, close() {} }),
  listHosts: async () => [],
  saveHost: (h) => saveHostHook(h),
  link: () => ({ lan() {} }),
  cleanAddrs: () => [],
  CLIP_MAX: 65536,
  I: { menu: '', keyboard: '', muted: '', sound: '', full: '', info: '' },
}

const mocks = {
  './controller': 'export const { connect } = globalThis.__zpViewMocks;',
  './files': 'export const { download, makeTransfer, openSink } = globalThis.__zpViewMocks;',
  './tunnel': 'export const { makeTunnel } = globalThis.__zpViewMocks;',
  './store': 'export const { listHosts, saveHost } = globalThis.__zpViewMocks;',
  './proto': 'export const { CLIP_MAX, cleanAddrs } = globalThis.__zpViewMocks;',
  './signal': 'export const { link } = globalThis.__zpViewMocks;',
  './icons': 'export const { I } = globalThis.__zpViewMocks;',
}

globalThis.location = { origin: 'http://localhost', pathname: '/', search: '', hash: '' }
const out = await build({
  configFile: false,
  logLevel: 'silent',
  plugins: [{
    name: 'mock-view-deps',
    enforce: 'pre',
    resolveId: (id) => (id in mocks ? '\0' + id : null),
    load: (id) => (id.startsWith('\0') ? mocks[id.slice(1)] : null),
  }],
  build: {
    write: false,
    lib: { entry: 'src/view.ts', formats: ['es'] },
  },
})
const { openSession } = await import('data:text/javascript;base64,' + Buffer.from(out[0].output[0].code).toString('base64'))

function reset() {
  els = {}
  connectCalls = 0
  lastSent = []
  lastConnectOn = null
  lastTransferFailed = null
  saveHostHook = async () => {}
}

test('pointerdown on 0x0 or out-of-bounds video clamps coordinates and never sends NaN', () => {
  reset()
  const host = { hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }
  openSession(host, () => {})

  // 0x0 bounding rect must not produce NaN/Infinity.
  els['#stage'].dispatch('pointerdown', { pointerType: 'mouse', pointerId: 1, button: 0, clientX: 50, clientY: 50 })
  const mm0 = lastSent.find((m) => m.t === 'mm')
  assert.ok(mm0 && Number.isFinite(mm0.x) && Number.isFinite(mm0.y))
  assert.ok(mm0.x >= 0 && mm0.x <= 1 && mm0.y >= 0 && mm0.y <= 1)

  // Out-of-bounds pointer on normal rect must clamp to [0, 1].
  lastSent = []
  els.video.getBoundingClientRect = () => ({ left: 100, top: 100, width: 200, height: 100 })
  els['#stage'].dispatch('pointerdown', { pointerType: 'mouse', pointerId: 2, button: 0, clientX: 999, clientY: -50 })
  const mm1 = lastSent.find((m) => m.t === 'mm')
  assert.deepEqual(mm1, { t: 'mm', x: 1, y: 0 })

  els['#bar'].dispatch('click', { target: { closest: () => ({ dataset: { a: 'close' } }) } })
})

test('screenshot and toggleRec fail gracefully with a notice when no video stream is active', () => {
  reset()
  const host = { hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }
  openSession(host, () => {})

  els['#menu'].dispatch('click', { target: { closest: () => ({ dataset: { m: 'shot' } }) } })
  assert.match(els['#note'].textContent, /Chưa có hình ảnh/)

  els['#menu'].dispatch('click', { target: { closest: () => ({ dataset: { m: 'rec' } }) } })
  assert.match(els['#note'].textContent, /Chưa có luồng hình/)

  // Even when srcObject exists, MediaRecorder constructor failure must be caught.
  els.video.srcObject = {}
  els['#menu'].dispatch('click', { target: { closest: () => ({ dataset: { m: 'rec' } }) } })
  assert.match(els['#note'].textContent, /Không ghi hình được/)

  els['#bar'].dispatch('click', { target: { closest: () => ({ dataset: { a: 'close' } }) } })
})

test('closing session while codec-switch saveHost is pending does not reopen a zombie session', async () => {
  reset()
  let finishSave
  saveHostHook = () => new Promise((res) => { finishSave = res })
  const host = { hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0, prefer444: false }
  let onCloseCalls = 0
  openSession(host, () => { onCloseCalls++ })
  assert.equal(connectCalls, 1)

  // Trigger codec switch to AV1 (saveHost stays pending).
  els['#menu'].dispatch('click', { target: { closest: () => ({ dataset: { q: 'AV1 (chữ nét)' } }) } })
  // User closes the session before saveHost resolves.
  els['#bar'].dispatch('click', { target: { closest: () => ({ dataset: { a: 'close' } }) } })
  assert.equal(onCloseCalls, 1)

  finishSave()
  await flush()
  assert.equal(connectCalls, 1, 'must NOT reopen a zombie session after close')
})

test('file transfer failure surfaces a notice and stays silent after close', () => {
  reset()
  const host = { hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }
  openSession(host, () => {})

  lastConnectOn.file({})
  assert.equal(typeof lastTransferFailed, 'function')

  lastTransferFailed('report.pdf', new Error('disk full'))
  assert.equal(els['#note'].hidden, false)
  assert.match(els['#note'].textContent, /report\.pdf.*thất bại/)

  lastTransferFailed('', new Error('bad header'))
  assert.match(els['#note'].textContent, /Nhận tệp thất bại/)

  els['#bar'].dispatch('click', { target: { closest: () => ({ dataset: { a: 'close' } }) } })
  els['#note'].hidden = true
  els['#note'].textContent = ''
  lastTransferFailed('late.bin', new Error('late'))
  assert.equal(els['#note'].hidden, true)
  assert.equal(els['#note'].textContent, '')
})

const menuDo = (m) => els['#menu'].dispatch('click', { target: { closest: () => ({ dataset: { m } }) } })
const barDo = (a) => els['#bar'].dispatch('click', { target: { closest: () => ({ dataset: { a } }) } })

test('soft keyboard: an emoji is one character to delete, never half of one', (t) => {
  reset()
  t.after(() => barDo('close')) // an open session keeps a timer running
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})
  const kb = els['#kb'], pad = kb.value
  const type = (text) => { lastSent = []; kb.value = pad + text; kb.dispatch('input'); return lastSent }
  assert.deepEqual(type('😀'), [{ t: 'tx', s: '😀', bs: 0 }])
  assert.deepEqual(type('😁'), [{ t: 'tx', s: '😁', bs: 1 }]) // both start with the same UTF-16 unit
  assert.deepEqual(type(''), [{ t: 'tx', s: '', bs: 1 }])
  assert.deepEqual(type('viê'), [{ t: 'tx', s: 'viê', bs: 0 }])
  assert.deepEqual(type('việt'), [{ t: 'tx', s: 'ệt', bs: 1 }])
})

test('after a reconnect the open terminal gets a new shell', (t) => {
  reset()
  t.after(() => barDo('close')) // an open session keeps a timer running
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})
  const opens = () => lastSent.filter((m) => m.t === 'term' && m.open).length
  lastConnectOn.state('connected')
  assert.equal(opens(), 0)
  menuDo('term')
  assert.equal(opens(), 1)
  lastConnectOn.state('offline')
  lastConnectOn.state('connected') // the host closed the old shell with the old session
  assert.equal(opens(), 2)
})

test('a recording that ended with the connection is not shown as still running', (t) => {
  reset()
  t.after(() => barDo('close')) // an open session keeps a timer running
  const before = globalThis.MediaRecorder
  let r
  globalThis.MediaRecorder = class { constructor() { r = this; this.state = 'recording'; this.mimeType = 'video/webm' } start() {} stop() {} }
  try {
    openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})
    els.video.srcObject = {}
    menuDo('rec')
    r.state = 'inactive'; r.onstop() // the browser stops it when the tracks end
    barDo('more')
    assert.doesNotMatch(els['#menu'].innerHTML, /Dừng ghi/)
  } finally { globalThis.MediaRecorder = before }
})

test('turning the sound on says so when the host has none, and only then', (t) => {
  reset()
  t.after(() => barDo('close'))
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})
  els.video.muted = true
  const on = () => { els['#note'].textContent = ''; barDo('sound'); return els['#note'].textContent }
  assert.equal(on(), '') // an older host does not say
  barDo('sound')
  lastConnectOn.ctl({ t: 'state', audio: false })
  assert.match(on(), /không lấy được tiếng/)
  barDo('sound')
  lastConnectOn.ctl({ t: 'state', audio: true })
  assert.equal(on(), '')
})

test('a picture the host has lost is covered until it is back', (t) => {
  reset()
  t.after(() => barDo('close'))
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})
  els.video.videoWidth = 1920
  lastConnectOn.state('connected')
  assert.equal(els['#veil'].hidden, true)
  lastConnectOn.ctl({ t: 'state', picture: false })
  assert.equal(els['#veil'].hidden, false)
  assert.match(els['#veil-msg'].textContent, /mất hình/)
  lastConnectOn.ctl({ t: 'state', picture: true })
  assert.equal(els['#veil'].hidden, true)
  lastConnectOn.ctl({ t: 'state', picture: false })
  lastConnectOn.state('connected') // a new connection starts afresh; hosts up to 0.2.6 never say
  assert.equal(els['#veil'].hidden, true)
})
