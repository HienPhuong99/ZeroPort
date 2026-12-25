// Round 7 cast state-sync tests for src/host.ts (bundled against fakes: no network, no screen).
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'vite'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn, what) => { for (let i = 0; i < 200; i++) { if (fn()) return; await sleep(10) } throw new Error(`timed out: ${what}`) }

class Track {
  constructor(kind) { this.kind = kind; this.readyState = 'live' }
  stop() { this.readyState = 'ended' }
}
const streams = []
const live = () => streams.filter((s) => s.getTracks().some((t) => t.readyState === 'live')).length
const grabbed = () => {
  const v = new Track('video'), a = new Track('audio')
  const s = { getTracks: () => [v, a], getVideoTracks: () => [v], getAudioTracks: () => [a] }
  streams.push(s)
  return s
}

let cast = () => {}
let castStartImpl = async (id) => `TV-${id}`
let castStopImpl = async () => {}
let castStopCalls = 0
let changes = 0

const zp = new Proxy({
  platform: 'win32',
  cfgGet: async () => ({ hostId: 'h', name: 'test-host', devices: [] }),
  cfgSet: async () => {},
  hostname: async () => 'test-host',
  lanAddrs: async () => [],
  macs: async () => [],
  updateCheck: async () => null,
  displays: async () => ({ display: '1', displays: [] }),
  castStart: (id) => castStartImpl(id),
  castStop: () => { castStopCalls++; return castStopImpl() },
  castData: () => {},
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
await h.startHost(() => { changes++ })

function makeDom() {
  globalThis.document = {
    createElement(tag) {
      if (tag === 'video') return { muted: false, srcObject: null, videoWidth: 640, videoHeight: 360, play: async () => {} }
      return {
        width: 0, height: 0,
        getContext: () => ({ drawImage: () => {} }),
        captureStream: () => { const vt = new Track('video'); return { getVideoTracks: () => [vt] } },
      }
    },
  }
}

test('r.onerror firing mid-cast clears castInfo(), notifies onChange, calls zp.castStop(), and releases capture', async () => {
  makeDom()
  let instance = null
  globalThis.MediaRecorder = class {
    static isTypeSupported() { return true }
    constructor() { this.state = 'inactive'; instance = this }
    start() { this.state = 'recording' }
    stop() { this.state = 'inactive' }
  }
  castStartImpl = async (id) => `TV-${id}`
  castStopImpl = async () => {}
  castStopCalls = 0
  changes = 0

  await h.castTo('living')
  assert.deepEqual(h.castInfo(), { id: 'living', name: 'TV-living' })
  cast('begin', 1)
  await until(() => instance?.state === 'recording', 'recording started')
  const beforeChanges = changes
  instance.onerror(new Event('error'))
  await until(() => h.castInfo() === null && castStopCalls === 1, 'cast stopped on recorder error')
  assert.ok(changes > beforeChanges, 'onChange must fire when recorder error stops cast')
  assert.equal(live(), 0, 'capture must be released after recorder error')
})

test('castStop() clears state immediately even when zp.castStop() hangs, and does not clobber a newer castTo()', async () => {
  let resolveSlowStop
  castStopImpl = () => new Promise((r) => { resolveSlowStop = r })
  castStartImpl = async (id) => `TV-${id}`

  await h.castTo('tv1')
  assert.deepEqual(h.castInfo(), { id: 'tv1', name: 'TV-tv1' })
  const stopping = h.castStop()
  // Immediately cleared before zp.castStop() settles
  assert.equal(h.castInfo(), null)
  assert.equal(live(), 0)

  // Start a new cast while old zp.castStop() is still in flight
  await h.castTo('tv2')
  assert.deepEqual(h.castInfo(), { id: 'tv2', name: 'TV-tv2' })
  resolveSlowStop()
  await stopping
  assert.deepEqual(h.castInfo(), { id: 'tv2', name: 'TV-tv2' })
  assert.equal(live(), 1)

  castStopImpl = async () => {}
  await h.castStop()
  assert.equal(h.castInfo(), null)
  assert.equal(live(), 0)
})

test('castTo(tv2) failing while tv1 was active clears stale castInfo(), notifies onChange, and releases capture', async () => {
  castStartImpl = async (id) => {
    if (id === 'tv2') throw new Error('tv2 offline')
    return `TV-${id}`
  }
  await h.castTo('tv1')
  assert.deepEqual(h.castInfo(), { id: 'tv1', name: 'TV-tv1' })
  const beforeChanges = changes
  await assert.rejects(h.castTo('tv2'), /tv2 offline/)
  assert.equal(h.castInfo(), null, 'stale tv1 state must be cleared when switching fails')
  assert.ok(changes > beforeChanges, 'onChange must fire when clearing stale tv1')
  assert.equal(live(), 0, 'capture must be released when switching fails')
})

test('recapture() failing recast after user switches to tv2 does not stop tv2', async () => {
  const origWarn = console.warn
  console.warn = () => {}
  let startCount = 0, rejectRecast
  castStopImpl = async () => {}
  castStopCalls = 0
  castStartImpl = (id) => {
    startCount++
    if (startCount === 1) return Promise.resolve(`TV-${id}`)
    if (startCount === 2) return new Promise((_res, rej) => { rejectRecast = rej })
    // Real electron/cast.js behavior: newer castTo(tv2) supersedes pending recast(tv1).
    rejectRecast?.(new Error('Đã huỷ'))
    return Promise.resolve(`TV-${id}`)
  }
  try {
    await h.castTo('tv1')
    assert.deepEqual(h.castInfo(), { id: 'tv1', name: 'TV-tv1' })
    // Trigger recapture() via display track ending (1 s debounce in grabShared()).
    streams.at(-1).getVideoTracks()[0].onended()
    await until(() => startCount === 2 && typeof rejectRecast === 'function', 'recast started')
    await h.castTo('tv2')
    await sleep(40)
    assert.deepEqual(h.castInfo(), { id: 'tv2', name: 'TV-tv2' }, 'tv2 must remain active when superseded recast rejects')
    assert.equal(castStopCalls, 0, 'recapture catch must not call zp.castStop()')
    assert.equal(live(), 1, 'capture must remain live for tv2')
    await h.castStop()
    assert.equal(h.castInfo(), null)
    assert.equal(live(), 0)
  } finally {
    console.warn = origWarn
  }
})

test.after(() => setTimeout(() => process.exit(), 50))

test('a capture that died is tried again until the display is back, and not once nobody watches', async () => {
  const media = navigator.mediaDevices, good = media.getDisplayMedia, origWarn = console.warn
  console.warn = () => {}
  let tries = 0
  castStartImpl = async (id) => `TV-${id}`
  const lose = () => { const v = streams.at(-1).getVideoTracks()[0]; v.stop(); v.onended() }
  try {
    await h.castTo('tv1')
    const before = streams.length
    media.getDisplayMedia = async () => { tries++; throw new Error('no screen') }
    lose()
    await sleep(1500)
    assert.equal(tries, 2) // with and without sound
    media.getDisplayMedia = good
    for (let k = 0; k < 60 && streams.length === before; k++) await sleep(100)
    assert.equal(streams.at(-1).getVideoTracks()[0].readyState, 'live')

    lose()
    await h.castStop()
    const after = streams.length
    await sleep(1500)
    assert.equal(streams.length, after)
  } finally {
    media.getDisplayMedia = good
    console.warn = origWarn
  }
})
