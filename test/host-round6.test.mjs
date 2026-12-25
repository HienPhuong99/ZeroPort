// Round 6 resource-cleanup tests for record() in src/host.ts (bundled against fakes: no network, no screen).
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'vite'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn, what) => { for (let i = 0; i < 200; i++) { if (fn()) return; await sleep(10) } throw new Error(`timed out: ${what}`) }

class Track {
  constructor(kind) { this.kind = kind; this.readyState = 'live'; this.stopped = 0 }
  stop() { this.readyState = 'ended'; this.stopped++ }
}
const streams = []
const live = () => streams.filter((s) => s.getTracks().some((t) => t.readyState === 'live')).length
const grabbed = () => {
  const v = new Track('video'), a = new Track('audio')
  const s = { getTracks: () => [v, a], getVideoTracks: () => [v], getAudioTracks: () => [a] }
  streams.push(s)
  return s
}

const castChunks = []
let cast = () => {}
const zp = new Proxy({
  platform: 'win32',
  cfgGet: async () => ({ hostId: 'h', name: 'test-host', devices: [] }),
  cfgSet: async () => {},
  hostname: async () => 'test-host',
  lanAddrs: async () => [],
  macs: async () => [],
  updateCheck: async () => null,
  displays: async () => ({ display: '1', displays: [] }),
  castStop: async () => {},
  castData: (_id, bytes) => { castChunks.push(bytes) },
}, { get: (o, k) => o[k] ?? (() => {}) })
zp.onCast = (f) => { cast = f }

Object.assign(globalThis, {
  window: { zp }, zp,
  MediaStream: class {},
  __signal: { link: () => ({ send() {}, onMsg: () => {} }), supa: { rpc() {} } },
})
Object.defineProperty(globalThis, 'navigator', {
  value: { mediaDevices: { getDisplayMedia: async () => grabbed() } },
  configurable: true,
})

const out = await build({
  configFile: false, logLevel: 'silent',
  plugins: [{
    name: 'fakes', enforce: 'pre',
    resolveId: (id) => (id === './signal' ? '\0signal' : /entry$/.test(id) ? '\0entry' : null),
    load: (id) => (id === '\0signal' ? 'export const { link, supa } = globalThis.__signal' : id === '\0entry' ? `export * from '/src/host.ts'` : null),
  }],
  build: { write: false, minify: false, target: 'es2022', lib: { entry: 'entry', formats: ['es'], fileName: 'h' } },
})
const code = [out].flat()[0].output[0].code
const h = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
await h.startHost(() => {})

function makeDom() {
  let draws = 0, vt = null, vid = null
  globalThis.document = {
    createElement(tag) {
      if (tag === 'video') {
        vid = { muted: false, srcObject: null, videoWidth: 640, videoHeight: 360, play: async () => {} }
        return vid
      }
      return {
        width: 0, height: 0,
        getContext: () => ({ drawImage: () => { draws++ } }),
        captureStream: () => { vt = new Track('video'); return { getVideoTracks: () => [vt] } },
      }
    },
  }
  return { draws: () => draws, vt: () => vt, vid: () => vid }
}

test('new MediaRecorder() throwing cleans up paint interval, canvas track, video.srcObject, and capture', async () => {
  const origErr = console.error
  console.error = () => {}
  const dom = makeDom()
  globalThis.MediaRecorder = class {
    static isTypeSupported() { return true }
    constructor() { throw new Error('recorder init failed') }
  }
  try {
    cast('begin', 1)
    await until(() => dom.vt() !== null, 'canvas track created')
    await sleep(40)
    assert.equal(dom.vt().readyState, 'ended')
    assert.equal(dom.vid().srcObject, null)
    assert.equal(live(), 0)
    const drawsAfterFail = dom.draws()
    await sleep(120)
    assert.equal(dom.draws(), drawsAfterFail, 'paint interval must stop after MediaRecorder constructor throws')
  } finally {
    console.error = origErr
  }
})

test('r.start() throwing cleans up everything and leaves no stale rec for castStop()', async () => {
  const origErr = console.error
  console.error = () => {}
  const dom = makeDom()
  let stopCalls = 0
  globalThis.MediaRecorder = class {
    static isTypeSupported() { return true }
    constructor() { this.state = 'recording' }
    start() { throw new Error('start failed') }
    stop() { stopCalls++; throw new Error('stale rec stop called') }
  }
  try {
    cast('begin', 2)
    await until(() => dom.vt() !== null, 'canvas track created')
    await sleep(40)
    assert.equal(dom.vt().readyState, 'ended')
    assert.equal(dom.vid().srcObject, null)
    assert.equal(live(), 0)
    const drawsAfterFail = dom.draws()
    await sleep(120)
    assert.equal(dom.draws(), drawsAfterFail, 'paint interval must stop after r.start() throws')
    await h.castStop()
    assert.equal(stopCalls, 0, 'stale rec must not be registered when r.start() throws')
  } finally {
    console.error = origErr
  }
})

test('r.onerror stops recording cleanly and chunk arrayBuffer() error does not stall queue', async () => {
  const dom = makeDom()
  let instance = null
  const unhandled = []
  const onUnhandled = (e) => unhandled.push(e)
  process.on('unhandledRejection', onUnhandled)
  castChunks.length = 0
  globalThis.MediaRecorder = class {
    static isTypeSupported() { return true }
    constructor() { this.state = 'inactive'; instance = this }
    start() { this.state = 'recording' }
    stop() { this.state = 'inactive' }
  }
  try {
    cast('begin', 3)
    await until(() => instance?.state === 'recording', 'recording started')
    // First chunk fails arrayBuffer(), second chunk must still be delivered with no unhandled rejection
    instance.ondataavailable({ data: { size: 4, arrayBuffer: () => Promise.reject(new Error('corrupt chunk')) } })
    instance.ondataavailable({ data: { size: 3, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer } })
    await until(() => castChunks.length === 1, 'second chunk delivered')
    assert.deepEqual([...castChunks[0]], [1, 2, 3])
    assert.equal(unhandled.length, 0)

    instance.onerror(new Event('error'))
    await sleep(30)
    assert.equal(instance.state, 'inactive')
    assert.equal(dom.vt().readyState, 'ended')
    assert.equal(dom.vid().srcObject, null)
    assert.equal(live(), 0)
    const drawsAfterErr = dom.draws()
    await sleep(120)
    assert.equal(dom.draws(), drawsAfterErr, 'paint interval must stop after r.onerror')
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test.after(() => setTimeout(() => process.exit(), 50))
