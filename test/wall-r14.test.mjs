// Round 14 tests for src/wall.ts: locked state indicator & Space/Enter preventDefault.
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'vite'

let createdRemotes = []
let currentTiles = []
const fakeCloseBtn = { onclick: null }

function makeTile() {
  const video = { srcObject: null, play: async () => {} }
  const stat = { textContent: '' }
  const dot = { className: '' }
  return {
    video, stat, dot,
    onclick: null,
    onkeydown: null,
    click() { this.onclick?.() },
    querySelector: (sel) => (sel === 'video' ? video : sel === '.wstat' ? stat : dot),
  }
}

const wallRoot = {
  hidden: true,
  innerHTML: '',
  querySelector: (sel) => {
    if (sel === '#wall-close') return fakeCloseBtn
    const m = sel.match(/\.wtile\[data-i="(\d+)"\]/)
    if (m) return currentTiles[+m[1]]
    return null
  },
}

globalThis.document = { getElementById: (id) => (id === 'wall' ? wallRoot : null) }
globalThis.history = { state: null, pushState(s) { this.state = s }, replaceState(s) { this.state = s } }
globalThis.addEventListener = () => {}
globalThis.removeEventListener = () => {}
globalThis.__zpWallR14Ctrl = {
  connect: (_host, on) => {
    const rec = { on, close() {} }
    createdRemotes.push(rec)
    return { send() {}, move() {}, otp() {}, pc: () => null, close() {} }
  },
}
globalThis.location = { origin: 'http://localhost', pathname: '/', search: '', hash: '' }

const out = await build({
  configFile: false, logLevel: 'silent',
  plugins: [{
    name: 'mock-controller-r14', enforce: 'pre',
    resolveId: (id) => (id === './controller' ? '\0controller' : null),
    load: (id) => (id === '\0controller' ? 'export const { connect } = globalThis.__zpWallR14Ctrl;' : null),
  }],
  build: { write: false, lib: { entry: 'src/wall.ts', formats: ['es'] } },
})
const { openWall } = await import('data:text/javascript;base64,' + Buffer.from(out[0].output[0].code).toString('base64'))

test('wall tile reflects host locked state and restores online state when unlocked', () => {
  createdRemotes = []
  currentTiles = [makeTile()]
  openWall([{ hostId: 'a', devId: '1', name: 'PC A' }], () => {}, () => {})

  createdRemotes[0].on.state('connected')
  assert.equal(currentTiles[0].stat.textContent, 'Trực tuyến')
  assert.equal(currentTiles[0].dot.className, 'dot on')

  createdRemotes[0].on.ctl({ t: 'state', locked: true })
  assert.equal(currentTiles[0].stat.textContent, 'Màn hình khoá')
  assert.equal(currentTiles[0].dot.className, 'dot ')

  createdRemotes[0].on.ctl({ t: 'state', locked: false })
  assert.equal(currentTiles[0].stat.textContent, 'Trực tuyến')
  assert.equal(currentTiles[0].dot.className, 'dot on')

  // Disconnect resets locked state so reconnect does not look locked prematurely
  createdRemotes[0].on.ctl({ t: 'state', locked: true })
  createdRemotes[0].on.state('offline')
  assert.equal(currentTiles[0].stat.textContent, 'Ngoại tuyến')

  fakeCloseBtn.onclick()
})

test('pressing Space on a wall tile prevents default scroll and triggers onPick', () => {
  createdRemotes = []
  currentTiles = [makeTile()]
  let picked = null
  let prevented = false
  const host = { hostId: 'a', devId: '1', name: 'PC A' }
  openWall([host], (h) => { picked = h }, () => {})

  currentTiles[0].onkeydown({ key: ' ', preventDefault: () => { prevented = true } })
  assert.equal(prevented, true, 'Space key must call preventDefault()')
  assert.equal(picked, host)
})

test('a connected tile without a picture says so instead of showing online', () => {
  createdRemotes = []
  currentTiles = [makeTile()]
  const { video, stat, dot } = currentTiles[0]
  video.videoWidth = 0
  openWall([{ hostId: 'a', devId: '1', name: 'PC A' }], () => {}, () => {})
  createdRemotes[0].on.state('connected')
  assert.equal(stat.textContent, 'Chưa có hình')
  assert.equal(dot.className, 'dot wait')

  video.videoWidth = 960
  video.onresize()
  assert.equal(stat.textContent, 'Trực tuyến')
  assert.equal(dot.className, 'dot on')
  fakeCloseBtn.onclick()
})

test('a tile whose host lost its picture says so', () => {
  createdRemotes = []
  currentTiles = [makeTile()]
  currentTiles[0].video.videoWidth = 960
  openWall([{ hostId: 'a', devId: '1', name: 'PC A' }], () => {}, () => {})
  createdRemotes[0].on.state('connected')
  createdRemotes[0].on.ctl({ t: 'state', picture: false })
  assert.equal(currentTiles[0].stat.textContent, 'Chưa có hình')
  createdRemotes[0].on.ctl({ t: 'state', picture: true })
  assert.equal(currentTiles[0].stat.textContent, 'Trực tuyến')
  fakeCloseBtn.onclick()
})
