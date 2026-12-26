// Round 18 tests for src/view.ts: touch drag release on blur/close, release held keys on openPanel,
// VK_PACKET surrogate-pair emojis, and pc.getStats() rejection / post-close guard.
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
    closest: () => null,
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
let sent = []
let pcImpl = () => null
let intervalFn = null
let remoteClosed = false
let closeCalledAt = -1

const sessionRoot = makeEl('div')
sessionRoot.querySelector = (sel) => {
  if (!els[sel]) {
    els[sel] = makeEl(sel === 'video' ? 'video' : sel === 'canvas' ? 'canvas' : 'div')
    if (sel === '#menu' || sel === '#note' || sel === '#stats') els[sel].hidden = true
  }
  return els[sel]
}

globalThis.window = { setTimeout, clearTimeout }
globalThis.setInterval = (fn) => { intervalFn = fn; return 1 }
globalThis.clearInterval = () => { intervalFn = null }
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

globalThis.__zpViewR18Mocks = {
  connect: () => ({
    send: (m) => sent.push(m),
    move() {},
    otp() {},
    pc: () => pcImpl(),
    close() { remoteClosed = true; closeCalledAt = sent.length },
  }),
  makeTransfer: () => ({ send: async () => {} }),
  openSink: async () => ({ write: async () => {}, close: async () => {} }),
  download: async (...a) => globalThis.onDownload?.(...a),
  makeTunnel: () => ({ open() {}, data: async () => {}, close() {} }),
  listHosts: async () => [],
  saveHost: async () => {},
  link: () => ({ lan() {} }),
  cleanAddrs: () => [],
  CLIP_MAX: 65536,
  I: { menu: '', keyboard: '', muted: '', sound: '', full: '', info: '' },
}

const mocks = {
  './controller': 'export const { connect } = globalThis.__zpViewR18Mocks;',
  './files': 'export const { download, makeTransfer, openSink } = globalThis.__zpViewR18Mocks;',
  './tunnel': 'export const { makeTunnel } = globalThis.__zpViewR18Mocks;',
  './store': 'export const { listHosts, saveHost } = globalThis.__zpViewR18Mocks;',
  './proto': 'export const { CLIP_MAX, cleanAddrs } = globalThis.__zpViewR18Mocks;',
  './signal': 'export const { link } = globalThis.__zpViewR18Mocks;',
  './icons': 'export const { I } = globalThis.__zpViewR18Mocks;',
}

globalThis.location = { origin: 'http://localhost', pathname: '/', search: '', hash: '' }
const out = await build({
  configFile: false, logLevel: 'silent',
  plugins: [{
    name: 'mock-view-r18-deps', enforce: 'pre',
    resolveId: (id) => (id in mocks ? '\0' + id : null),
    load: (id) => (id.startsWith('\0') ? mocks[id.slice(1)] : null),
  }],
  build: { write: false, lib: { entry: 'src/view.ts', formats: ['es'] } },
})
const viewUrl = 'data:text/javascript;base64,' + Buffer.from(out[0].output[0].code).toString('base64')
const { openSession } = await import(viewUrl)

const menuDo = (m) => { const b = { dataset: { m } }; els['#menu'].dispatch('click', { target: { closest: () => b } }) }
const barDo = (a) => { const b = { dataset: { a } }; els['#bar'].dispatch('click', { target: { closest: () => b } }) }
const winDispatch = (type, evt = {}) => {
  const list = [...(winListeners.get(type) ?? [])]
  for (const fn of list) fn({ preventDefault() {}, stopPropagation() {}, target: { closest: () => null }, ...evt })
}
const touchEvt = (pointerId, timeStamp, x = 100, y = 100) => ({
  pointerId, pointerType: 'touch', clientX: x, clientY: y, timeStamp,
})

function reset() {
  els = {}
  winListeners = new Map()
  sent = []
  pcImpl = () => null
  intervalFn = null
  remoteClosed = false
  closeCalledAt = -1
}

function startTouchDrag() {
  els['#stage'].dispatch('pointerdown', touchEvt(1, 1000))
  els['#stage'].dispatch('pointerup', touchEvt(1, 1050))
  sent.length = 0
  els['#stage'].dispatch('pointerdown', touchEvt(2, 1200))
  assert.deepEqual(sent.filter((m) => m.t === 'mb'), [{ t: 'mb', b: 0, d: 1, x: 0.1, y: 0.2 }])
}

test('touch double-tap-and-hold drag releases on blur without duplicate release', async () => {
  reset()
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})

  startTouchDrag()
  sent.length = 0

  winDispatch('blur')
  await flush(0)
  assert.deepEqual(sent.filter((m) => m.t === 'mb'), [{ t: 'mb', b: 0, d: 0 }])

  sent.length = 0
  winDispatch('blur')
  els['#stage'].dispatch('pointerup', touchEvt(2, 1400))
  await flush(0)
  assert.deepEqual(sent.filter((m) => m.t === 'mb'), [])

  barDo('close')
})

test('touch double-tap-and-hold drag releases on close before remote.close()', () => {
  reset()
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})

  startTouchDrag()
  sent.length = 0

  barDo('close')
  assert.equal(remoteClosed, true)
  const releases = sent.slice(0, closeCalledAt).filter((m) => m.t === 'mb')
  assert.deepEqual(releases, [{ t: 'mb', b: 0, d: 0 }])
})

test('opening a modal panel releases held keys', async () => {
  reset()
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})

  winDispatch('keydown', { code: 'ShiftLeft', key: 'Shift', keyCode: 16 })
  await flush(0)
  assert.deepEqual(sent, [{ t: 'k', c: 'ShiftLeft', d: 1 }])

  sent.length = 0
  menuDo('power')
  await flush(0)
  assert.equal(els['#panel'].open, true)
  assert.deepEqual(sent, [{ t: 'k', c: 'ShiftLeft', d: 0 }])

  barDo('close')
})

test('VK_PACKET surrogate-pair emoji forwards as tx, skips #kb target and multi-char named keys', async () => {
  reset()
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})

  winDispatch('keydown', { keyCode: 231, code: '', key: '😀' })
  winDispatch('keydown', { keyCode: 231, code: '', key: '😀', target: els['#kb'] })
  winDispatch('keydown', { keyCode: 231, code: '', key: 'Process' })
  await flush(0)
  assert.deepEqual(sent, [{ t: 'tx', s: '😀' }])

  barDo('close')
})

test('pc.getStats() rejection is handled and post-close resolution does not update #stats', async () => {
  reset()
  openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})

  barDo('stats')
  assert.equal(els['#stats'].hidden, false)
  assert.equal(typeof intervalFn, 'function')

  pcImpl = () => ({ getStats: () => Promise.reject(new Error('pc closed')) })
  await intervalFn()
  assert.equal(els['#stats'].textContent, '')

  const statsDeferred = defer()
  pcImpl = () => ({ getStats: () => statsDeferred.promise })
  const pending = intervalFn()
  barDo('close')

  const report = new Map([
    ['v1', { type: 'inbound-rtp', kind: 'video', timestamp: 1000, bytesReceived: 2048, frameWidth: 1920, frameHeight: 1080, framesPerSecond: 60, codecId: 'c1' }],
    ['c1', { mimeType: 'video/H264' }],
  ])
  statsDeferred.resolve(report)
  await pending
  assert.equal(els['#stats'].textContent, '')
})

test('the Android app reads the clipboard through its own bridge, the browser one refuses', async () => {
  reset()
  Object.defineProperty(globalThis.navigator, 'clipboard', { configurable: true, value: { readText: async () => { throw new Error('NotAllowedError') } } })
  let clip = 'từ điện thoại'
  window.zpAndroid = { clipRead: () => clip }
  try {
    openSession({ hostId: 'h1', devId: 'd1', name: 'Host', lan: [], macs: [] }, () => {})
    menuDo('clipUp')
    await flush()
    assert.deepEqual(sent.filter((m) => m.t === 'clip'), [{ t: 'clip', s: 'từ điện thoại' }])
    clip = undefined // not the focused app: a Java null
    menuDo('clipUp')
    await flush()
    assert.match(els['#note'].textContent, /không cho đọc clipboard/)
    barDo('close')
  } finally {
    delete window.zpAndroid
    delete globalThis.navigator.clipboard
  }
})

test('a recording is named after what is in it: Matroska for H.264', async () => {
  reset()
  const before = globalThis.MediaRecorder, names = []
  let r
  globalThis.onDownload = (_blob, name) => { names.push(name.split('.').pop()) }
  globalThis.MediaRecorder = class { constructor() { r = this } start() {} stop() {} }
  try {
    openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})
    els.video.srcObject = {}
    for (const type of ['video/x-matroska;codecs=avc1,opus', 'video/webm;codecs=vp8', 'video/mp4']) {
      menuDo('rec')
      r.mimeType = type; r.onstop()
    }
    await flush()
    assert.deepEqual(names, ['mkv', 'webm', 'mp4'])
    barDo('close')
  } finally { globalThis.MediaRecorder = before; delete globalThis.onDownload }
})

test('a soft keyboard hidden by the Back button leaves the field, turning the phone does not', async () => {
  reset()
  let resize, blurs = 0
  const vv = globalThis.visualViewport = { width: 412, height: 818, addEventListener: (_t, fn) => { resize = fn } }
  const to = async (...sizes) => { for (const [w, h] of sizes) { vv.width = w; vv.height = h; resize() } await flush(320) }
  try {
    openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})
    const kb = els['#kb']
    kb.blur = () => { blurs++; document.activeElement = null }
    document.activeElement = kb
    await to([412, 523]); await to([412, 560]) // keyboard up, then its suggestions row gone
    await to([818, 165]); await to([412, 165], [412, 818], [412, 523]) // turned and back, in steps
    await to([818, 165]); await to([412, 165]); await to([412, 523]) // slow steps, as on the emulator
    assert.equal(blurs, 0)
    await to([412, 818])
    assert.equal(blurs, 1)
    await to([412, 523]); await to([412, 818]) // another field had the keyboard
    assert.equal(blurs, 1)
    barDo('close')
  } finally { document.activeElement = null; delete globalThis.visualViewport }
})

test('the Android app goes full screen by itself and is back to normal when the session closes', () => {
  reset()
  const asked = [], el = document.documentElement, before = el.requestFullscreen
  window.zpAndroid = { fullScreen: (on) => { asked.push(on) } }
  el.requestFullscreen = async () => { asked.push('browser') }
  try {
    openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})
    barDo('full'); barDo('full'); barDo('full'); barDo('close')
    assert.deepEqual(asked, [true, false, true, false])
    openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})
    barDo('close') // was not full screen: nothing to undo
    assert.equal(asked.length, 4)
  } finally { delete window.zpAndroid; el.requestFullscreen = before }
})

test('Android TV: OK reaches the host, Back goes to the toolbar and Down returns to the picture', async () => {
  reset()
  globalThis.zpAndroid = { tv: () => true }
  try {
    const { openSession } = await import(viewUrl + '#tv') // what kind of device it is, is asked once
    openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})
    const bar = els['#bar'], button = { focus() { document.activeElement = button }, blur() { document.activeElement = null }, closest: (s) => (s.includes('#bar') ? bar : null) }
    bar.contains = (e) => e === button
    bar.querySelector = () => button
    const press = async (key, code = key) => {
      for (const type of ['keydown', 'keyup']) winDispatch(type, { key, code, keyCode: 0, ...(document.activeElement ? { target: button } : {}) })
      await flush()
      return sent.splice(0).filter((m) => m.t === 'k').map((m) => m.c + (m.d ? '+' : '-')).join(' ')
    }
    assert.equal(await press('Enter', ''), 'Enter+ Enter-') // the OK button has no code
    winDispatch('popstate')
    assert.equal(document.activeElement, button)
    assert.equal(remoteClosed, false)
    assert.equal(await press('ArrowRight'), '')
    assert.equal(document.activeElement, button)
    assert.equal(await press('ArrowDown'), '')
    assert.equal(document.activeElement, null)
    assert.equal(await press('ArrowDown'), 'ArrowDown+ ArrowDown-')
    barDo('close')
  } finally { document.activeElement = null; delete globalThis.zpAndroid }
})

test('closing the tab asks first while a recording runs, and only then', () => {
  reset()
  const Rec = globalThis.MediaRecorder
  globalThis.MediaRecorder = class { state = 'recording'; start() {} stop() { this.state = 'inactive' } }
  try {
    openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})
    for (const e of Object.values(els)) e.srcObject = {}
    const asks = () => { let n = 0; winDispatch('beforeunload', { preventDefault: () => n++ }); return n }
    assert.equal(asks(), 0)
    menuDo('rec')
    assert.equal(asks(), 1)
    menuDo('rec')
    assert.equal(asks(), 0)
    barDo('close')
  } finally { globalThis.MediaRecorder = Rec }
})

test('Ctrl+V takes the text from the paste event: Firefox and Safari let a page read the clipboard in no other way', async () => {
  reset()
  let local = 'cũ'
  Object.defineProperty(globalThis.navigator, 'clipboard', { configurable: true, value: { readText: async () => local } })
  try {
    openSession({ hostId: 'h1', devId: 'd1', name: 'PC', keys: {}, added: 0 }, () => {})
    let stopped = 0
    const ev = { key: 'v', code: 'KeyV', keyCode: 86, ctrlKey: true, preventDefault: () => stopped++ }
    const seen = () => sent.splice(0).filter((m) => m.t === 'k' || m.t === 'clip').map((m) => m.s ?? m.c + (m.d ? '+' : '-'))
    await flush()
    seen()
    winDispatch('keydown', ev)
    assert.equal(stopped, 0) // stopping the key would stop the paste event
    winDispatch('paste', { clipboardData: { getData: () => 'chép từ trang khác' }, preventDefault: () => stopped++ })
    winDispatch('keyup', ev)
    await flush()
    assert.deepEqual(seen(), ['chép từ trang khác', 'KeyV+', 'KeyV-']) // the text gets there before the key
    local = 'đọc thẳng'
    winDispatch('keydown', ev) // no paste event came
    await new Promise((r) => setTimeout(r, 130))
    assert.deepEqual(seen(), ['đọc thẳng', 'KeyV+'])
    barDo('close')
  } finally { delete globalThis.navigator.clipboard }
})
