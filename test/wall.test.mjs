// src/wall.ts run bundled against minimal DOM + controller mocks (no network, no Supabase).
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'vite'

const flush = () => new Promise((r) => setTimeout(r, 10))

let createdRemotes = []
let popstateListeners = []
let historyState = null
let syncConnect = false

const fakeVideos = []
function makeTile(i) {
  const video = { srcObject: null, play: async () => {} }
  fakeVideos[i] = video
  const stat = { textContent: '' }
  const dot = { className: '' }
  return {
    onclick: null,
    onkeydown: null,
    click() { this.onclick?.() },
    querySelector: (sel) => (sel === 'video' ? video : sel === '.wstat' ? stat : dot),
  }
}

let currentTiles = []
const fakeCloseBtn = { onclick: null }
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
globalThis.history = {
  get state() { return historyState },
  pushState: (s) => { historyState = s },
  replaceState: (s) => { historyState = s },
}
globalThis.addEventListener = (t, fn) => { if (t === 'popstate') popstateListeners.push(fn) }
globalThis.removeEventListener = (t, fn) => { if (t === 'popstate') popstateListeners = popstateListeners.filter((x) => x !== fn) }

globalThis.__zpWallCtrl = {
  connect: (_host, on) => {
    const rec = { closed: 0, sent: [], on }
    createdRemotes.push(rec)
    if (syncConnect) on.state('connected')
    return {
      send: (m) => rec.sent.push(m),
      move() {},
      otp() {},
      pc: () => null,
      close: () => { rec.closed++ },
    }
  },
}

globalThis.location = { origin: 'http://localhost', pathname: '/', search: '', hash: '' }
const out = await build({
  configFile: false,
  logLevel: 'silent',
  plugins: [{
    name: 'mock-controller',
    enforce: 'pre',
    resolveId: (id) => (id === './controller' ? '\0controller' : null),
    load: (id) => (id === '\0controller' ? 'export const { connect } = globalThis.__zpWallCtrl;' : null),
  }],
  build: {
    write: false,
    lib: { entry: 'src/wall.ts', formats: ['es'] },
  },
})
const { openWall } = await import('data:text/javascript;base64,' + Buffer.from(out[0].output[0].code).toString('base64'))

const hosts = [{ hostId: 'a', devId: '1', name: 'PC A' }, { hostId: 'b', devId: '2', name: 'PC B' }]

test('re-opening wall tears down previous remotes and popstate listener', async () => {
  createdRemotes = []
  popstateListeners = []
  syncConnect = false
  currentTiles = [makeTile(0), makeTile(1)]
  openWall(hosts, () => {}, () => {})
  const firstBatch = [...createdRemotes]
  assert.equal(firstBatch.length, 2)
  assert.equal(popstateListeners.length, 1)

  // Open wall again without closing first.
  currentTiles = [makeTile(0), makeTile(1)]
  openWall(hosts, () => {}, () => {})
  assert.ok(firstBatch.every((r) => r.closed === 1), 'previous remotes must be closed')
  assert.equal(popstateListeners.length, 1, 'old popstate listener must be removed')

  fakeCloseBtn.onclick()
  assert.equal(popstateListeners.length, 0)
  assert.equal(wallRoot.hidden, true)
})

test('synchronous connected callback does not throw TDZ ReferenceError and sends low-bitrate quality', async () => {
  createdRemotes = []
  popstateListeners = []
  syncConnect = true
  currentTiles = [makeTile(0), makeTile(1)]
  openWall(hosts, () => {}, () => {})
  await flush()
  for (const r of createdRemotes) {
    assert.deepEqual(r.sent, [{ t: 'quality', kbps: 1200, fps: 15, scale: 2, smooth: true }])
  }
  fakeCloseBtn.onclick()
})

test('teardown is idempotent and detaches tile video srcObject', async () => {
  createdRemotes = []
  popstateListeners = []
  syncConnect = false
  currentTiles = [makeTile(0), makeTile(1)]
  let closedCalls = 0
  openWall(hosts, () => {}, () => { closedCalls++ })
  createdRemotes[0].on.stream({ id: 'ms-1' })
  assert.deepEqual(fakeVideos[0].srcObject, { id: 'ms-1' })

  fakeCloseBtn.onclick()
  fakeCloseBtn.onclick() // second close must be a no-op on remotes
  assert.equal(fakeVideos[0].srcObject, null)
  assert.equal(createdRemotes[0].closed, 1)
  assert.ok(closedCalls >= 1)
})
