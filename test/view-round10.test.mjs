// Round 10 tests for src/view.ts: mouse button release on blur/pointercancel, pinch dist=0 NaN guard, termTimer & tcpListen cleanup.
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'vite'

const flush = (ms = 20) => new Promise((r) => setTimeout(r, ms))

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
    removeEventListener(type, fn) {
      const list = listeners.get(type)
      if (!list) return
      const i = list.indexOf(fn)
      if (i >= 0) list.splice(i, 1)
    },
    dispatch(type, evt = {}) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn({ preventDefault() {}, stopPropagation() {}, ...evt })
    },
    setPointerCapture() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 500 }),
    querySelector(sel) {
      if (!this._children) this._children = new Map()
      if (!this._children.has(sel)) {
        const el = makeEl(sel === 'input' ? 'input' : sel === 'form' ? 'form' : 'div')
        if (sel === '#tcpf') el.elements = { lp: { value: '2222' }, rp: { value: '22' } }
        this._children.set(sel, el)
      }
      return this._children.get(sel)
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
let winListeners = new Map()
let lastSent = []
let lastConnectOn = null
let resolveTcpListen = null
let unlistenCalls = []

const sessionRoot = makeEl('div')
sessionRoot.querySelector = (sel) => {
  if (!els[sel]) {
    els[sel] = makeEl(sel === 'video' ? 'video' : sel === 'canvas' ? 'canvas' : 'div')
    if (sel === '#menu' || sel === '#note' || sel === '#stats') els[sel].hidden = true
  }
  return els[sel]
}

const zp = {
  onTcpCtl: () => () => {},
  tcpAck() {},
  tcpCloseAll() {},
  tcpCtlSend: async () => {},
  tcpCtlDrop() {},
  tcpListen: () => new Promise((res) => { resolveTcpListen = res }),
  tcpUnlisten: (sid, lp) => { unlistenCalls.push([sid, lp]) },
}

globalThis.window = { setTimeout, clearTimeout, zp }
globalThis.zp = zp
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
const dispatchWin = (type) => { for (const fn of [...(winListeners.get(type) ?? [])]) fn() }
globalThis.requestAnimationFrame = () => 1
globalThis.cancelAnimationFrame = () => {}
globalThis.MediaRecorder = class { constructor() { throw new Error('unsupported') } }

globalThis.__zpViewR10Mocks = {
  connect: (_h, on) => {
    lastConnectOn = on
    return {
      send: (m) => lastSent.push(m),
      move: (m) => lastSent.push(m),
      otp() {},
      pc: () => null,
      close() {},
    }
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
  './controller': 'export const { connect } = globalThis.__zpViewR10Mocks;',
  './files': 'export const { download, makeTransfer, openSink } = globalThis.__zpViewR10Mocks;',
  './tunnel': 'export const { makeTunnel } = globalThis.__zpViewR10Mocks;',
  './store': 'export const { listHosts, saveHost } = globalThis.__zpViewR10Mocks;',
  './proto': 'export const { CLIP_MAX, cleanAddrs } = globalThis.__zpViewR10Mocks;',
  './signal': 'export const { link } = globalThis.__zpViewR10Mocks;',
  './icons': 'export const { I } = globalThis.__zpViewR10Mocks;',
}

globalThis.location = { origin: 'http://localhost', pathname: '/', search: '', hash: '' }
const out = await build({
  configFile: false, logLevel: 'silent',
  plugins: [{
    name: 'mock-view-r10-deps', enforce: 'pre',
    resolveId: (id) => (id in mocks ? '\0' + id : null),
    load: (id) => (id.startsWith('\0') ? mocks[id.slice(1)] : null),
  }],
  build: { write: false, lib: { entry: 'src/view.ts', formats: ['es'] } },
})
const { openSession } = await import('data:text/javascript;base64,' + Buffer.from(out[0].output[0].code).toString('base64'))

const menuDo = (m) => els['#menu'].dispatch('click', { target: { closest: () => ({ dataset: { m } }) } })
const barDo = (a) => els['#bar'].dispatch('click', { target: { closest: () => ({ dataset: { a } }) } })

function reset() {
  els = {}
  winListeners = new Map()
  lastSent = []
  lastConnectOn = null
  resolveTcpListen = null
  unlistenCalls = []
}

test('held mouse buttons are released on blur and mouse pointercancel', async () => {
  reset()
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})

  // Hold button 0, blur window -> must release button 0
  els['#stage'].dispatch('pointerdown', { pointerType: 'mouse', pointerId: 1, button: 0, clientX: 100, clientY: 100 })
  dispatchWin('blur')
  await flush(10)
  assert.ok(lastSent.some((m) => m.t === 'mb' && m.b === 0 && m.d === 0), 'blur must release held mouse button 0')

  // Hold button 2, mouse pointercancel -> must release button 2
  lastSent = []
  els['#stage'].dispatch('pointerdown', { pointerType: 'mouse', pointerId: 2, button: 2, clientX: 100, clientY: 100 })
  els['#stage'].dispatch('pointercancel', { pointerType: 'mouse', pointerId: 2, button: 2 })
  assert.ok(lastSent.some((m) => m.t === 'mb' && m.b === 2 && m.d === 0), 'pointercancel must release held mouse button 2')

  barDo('close')
})

test('buttons pressed while another is held reach the host, which the browser reports as pointermove', async () => {
  reset()
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})
  const ev = (type, button, buttons) => els['#stage'].dispatch(type, { pointerType: 'mouse', pointerId: 1, button, buttons, clientX: 100, clientY: 100 })
  ev('pointerdown', 0, 1); ev('pointermove', 2, 3); ev('pointermove', -1, 3); ev('pointermove', 0, 2); ev('pointerup', 2, 0)
  const sent = () => lastSent.filter((m) => m.t === 'mb').map((m) => `${m.b}${m.d ? '+' : '-'}`).join(' ')
  assert.equal(sent(), '0+ 2+ 0- 2-')
  lastSent = []
  ev('pointerdown', 0, 1); dispatchWin('blur'); await flush(10); ev('pointermove', -1, 1); ev('pointerup', 0, 0)
  assert.equal(sent(), '0+ 0-')
  barDo('close')
})

test('text the host copied while this window was in the background is not overwritten by the older local text', async () => {
  reset()
  let local = 'A', focused = true
  const must = () => { if (!focused) throw new Error('Document is not focused') }
  Object.defineProperty(globalThis.navigator, 'clipboard', { configurable: true, value: { readText: async () => { must(); return local }, writeText: async (t) => { must(); local = t } } })
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})
  const focus = async (on) => { focused = on; dispatchWin(on ? 'focus' : 'blur'); await flush(10) }
  const sent = () => lastSent.filter((m) => m.t === 'clip').map((m) => m.s)
  await focus(true)
  assert.deepEqual(sent(), ['A'])
  await focus(false); lastConnectOn.ctl({ t: 'clip', s: 'B' }); await flush(10); await focus(true)
  assert.deepEqual([local, sent()], ['B', ['A']])
  await focus(false); lastConnectOn.ctl({ t: 'clip', s: 'C' }); await flush(10); local = 'D'; await focus(true) // copied here meanwhile
  assert.deepEqual([local, sent()], ['D', ['A', 'D']])
  barDo('close')
  delete globalThis.navigator.clipboard
})

test('pinch-zoom when two.dist is 0 does not produce NaN in video.style.transform', () => {
  reset()
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})

  // Two touches at the exact same point (two.dist === 0)
  els['#stage'].dispatch('pointerdown', { pointerType: 'touch', pointerId: 1, clientX: 200, clientY: 200, timeStamp: 10 })
  els['#stage'].dispatch('pointerdown', { pointerType: 'touch', pointerId: 2, clientX: 200, clientY: 200, timeStamp: 10 })
  // Move second finger by 40px so |now.dist - two.dist| > 24 enters pinch mode with two.dist === 0
  els['#stage'].dispatch('pointermove', { pointerType: 'touch', pointerId: 2, clientX: 240, clientY: 200, timeStamp: 20 })
  assert.ok(!String(els.video.style.transform).includes('NaN'), `transform must not contain NaN, got ${els.video.style.transform}`)

  barDo('close')
})

test('close() cancels pending termTimer and unlistens tcpListen that resolves late', async () => {
  reset()
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})

  // Queue a termOut flush (50ms timer) then close immediately
  menuDo('term')
  const pre = els['#panel'].querySelector('#term-out')
  pre.textContent = ''
  lastConnectOn.ctl({ t: 'term', s: 'should-not-flush' })

  // Start tcpListen and leave it pending
  menuDo('tcp')
  const tcpForm = els['#panel'].querySelector('#tcpf')
  tcpForm.dispatch('submit', { target: tcpForm })
  assert.equal(typeof resolveTcpListen, 'function')

  // Close session before either completes
  barDo('close')
  await flush(80)
  assert.equal(pre.textContent, '', 'termTimer must be cleared on close')

  // Resolve tcpListen after close -> must immediately call tcpUnlisten
  resolveTcpListen({ localPort: 2222, remotePort: 22 })
  await flush(20)
  assert.equal(unlistenCalls.length, 1)
  assert.equal(unlistenCalls[0][1], 2222)
})

test('presses, releases and scrolling carry the position on the reliable channel, where a lost move cannot misplace them', () => {
  reset()
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})
  const ev = (type, clientX, clientY, more) => els['#stage'].dispatch(type, { pointerType: 'mouse', pointerId: 1, button: 0, buttons: 1, clientX, clientY, timeStamp: 1000, ...more })
  const sent = () => lastSent.splice(0).map((m) => (m.t === 'mm' ? `@${m.x},${m.y}` : m.t === 'mb' ? (m.d ? 'down' : 'up') : m.t)).join(' ')
  lastSent = [] // both channels end up here, so a position seen twice went out on each of them
  ev('pointerdown', 100, 100); ev('pointermove', 500, 250, { button: -1 }); ev('pointerup', 500, 250)
  const mouse = sent()
  ev('pointermove', 200, 100, { button: -1, buttons: 0 }); ev('wheel', 200, 100, { deltaMode: 0, deltaX: 0, deltaY: 100 }); ev('wheel', 200, 100, { deltaMode: 0, deltaX: 0, deltaY: 100 })
  const wheel = sent()
  ev('pointerdown', 700, 400, { pointerType: 'touch' }); ev('pointerup', 700, 400, { pointerType: 'touch', timeStamp: 1050 })
  const touch = sent()
  barDo('close') // before the checks: an open session keeps the process alive
  assert.deepEqual([mouse, wheel, touch], ['@0.1,0.2 down @0.5,0.5 @0.5,0.5 up', '@0.2,0.2 @0.2,0.2 mw mw', '@0.7,0.8 @0.7,0.8 down up'])
})

test('a press says where it happens, except when only the host knows', () => {
  reset()
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})
  const tap = (clientX, clientY, t) => { for (const [type, timeStamp] of [['pointerdown', t], ['pointerup', t + 50]]) els['#stage'].dispatch(type, { pointerType: 'touch', pointerId: 1, clientX, clientY, timeStamp }) }
  const presses = () => lastSent.splice(0).filter((m) => m.t === 'mb').map(({ d, x, y }) => ({ d, x, y }))
  lastSent = []
  tap(700, 400, 1000)
  const direct = presses()
  barDo('touch') // trackpad: a tap clicks where the host's pointer is
  tap(100, 100, 5000)
  const trackpad = presses()
  barDo('close')
  assert.deepEqual(direct, [{ d: 1, x: 0.7, y: 0.8 }, { d: 0, x: 0.7, y: 0.8 }])
  assert.deepEqual(trackpad, [{ d: 1, x: undefined, y: undefined }, { d: 0, x: undefined, y: undefined }])
})

test('letters and backspaces from an input tool such as Unikey reach the host', async () => {
  reset()
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})
  const press = (keyCode, code, key, target = { closest: () => null }) => { for (const t of ['keydown', 'keyup']) for (const fn of winListeners.get(t)) fn({ keyCode, code, key, target, preventDefault() {} }) }
  lastSent = []
  press(69, 'KeyE', 'e'); press(8, '', 'Backspace'); press(231, '', 'ê'); press(231, 'KeyW', 'đ')
  press(231, 'KeyW', 'x', els['#kb']) // the hidden text field reports this one itself
  await flush(10)
  const sent = lastSent.filter((m) => m.t === 'k' || m.t === 'tx').map((m) => (m.t === 'tx' ? m.s : m.c + (m.d ? '+' : '-'))).join(' ')
  barDo('close')
  assert.equal(sent, 'KeyE+ KeyE- Backspace+ Backspace- ê đ')
})

test('no press reaches the host while its picture is lost, a button held before is still released', () => {
  reset()
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})
  const ev = (type, button, buttons) => els['#stage'].dispatch(type, { pointerType: 'mouse', pointerId: 1, button, buttons, clientX: 100, clientY: 100 })
  const sent = () => lastSent.filter((m) => m.t === 'mb').map((m) => `${m.b}${m.d ? '+' : '-'}`).join(' ')
  ev('pointerdown', 0, 1)
  lastConnectOn.ctl({ t: 'state', picture: false })
  ev('pointerup', 0, 0)
  assert.equal(sent(), '0+ 0-')
  ev('pointerdown', 2, 2); ev('pointerup', 2, 0)
  assert.equal(sent(), '0+ 0-')
  lastConnectOn.ctl({ t: 'state', picture: true })
  ev('pointerdown', 2, 2); ev('pointerup', 2, 0)
  assert.equal(sent(), '0+ 0- 2+ 2-')
  barDo('close')
})
