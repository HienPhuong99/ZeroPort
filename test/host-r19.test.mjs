// Round 19 tests for src/host.ts: answer setRemoteDescription error cleanup, hostStats getStats isolation,
// and watchClipboard startup/cancel/rejection/viewer-clip races.
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'vite'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn, what) => { for (let i = 0; i < 200; i++) { if (fn()) return; await sleep(10) } throw new Error(`timed out: ${what}`) }
const defer = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej }); return { promise, resolve, reject } }

const FP = (n) => `a=fingerprint:sha-256 ${Array(32).fill(n).join(':')}\r\n`
class Track {
  constructor(kind) { this.kind = kind; this.readyState = 'live' }
  stop() { this.readyState = 'ended' }
  clone() { return new Track(this.kind) }
}
const grabbed = () => {
  const v = new Track('video'), a = new Track('audio')
  return { getTracks: () => [v, a], getVideoTracks: () => [v], getAudioTracks: () => [a] }
}
const channel = (label) => ({
  label, readyState: 'open', bufferedAmount: 0, sent: [],
  send(m) { this.sent.push(m) },
  addEventListener() {}, removeEventListener() {},
})

let nextSetRemoteDesc = null
let nextGetStats = null
let pcs = []
class PC {
  constructor() {
    Object.assign(this, { connectionState: 'connected', ch: {}, remoteDescription: null, localDescription: null, closed: false, statsImpl: nextGetStats })
    pcs.push(this)
  }
  createDataChannel(l) { return (this.ch[l] = channel(l)) }
  addTransceiver() {
    let enc = { encodings: [{}] }
    const sender = { track: null, replaceTrack: async (t) => { sender.track = t }, getParameters: () => ({ ...structuredClone(enc) }), setParameters: async (p) => { enc = p } }
    return { sender }
  }
  async createOffer() { return { type: 'offer', sdp: FP('AA') } }
  async setLocalDescription(d) { this.localDescription = d }
  async setRemoteDescription(d) {
    if (nextSetRemoteDesc) return nextSetRemoteDesc(d, this)
    this.remoteDescription = d
  }
  async addIceCandidate() {}
  async getStats() {
    if (this.statsImpl) return this.statsImpl()
    return new Map([
      ['v1', { type: 'outbound-rtp', kind: 'video', framesSent: 42, framesEncoded: 42, frameWidth: 1280, frameHeight: 720, bytesSent: 9000, codecId: 'c1' }],
      ['c1', { mimeType: 'video/H264' }],
    ])
  }
  close() { this.closed = true; this.connectionState = 'closed' }
}

let cfg = null
let toHost = () => {}
const toCtl = []
let clipReadImpl = async () => ''
let clipTick = null
const origSetInterval = globalThis.setInterval
const origClearInterval = globalThis.clearInterval
const clipTimerId = 999001

globalThis.setInterval = (fn, ms, ...args) => {
  if (ms === 1000) { clipTick = fn; return clipTimerId }
  return origSetInterval(fn, ms, ...args)
}
globalThis.clearInterval = (id) => {
  if (id === clipTimerId) { clipTick = null; return }
  return origClearInterval(id)
}

const zp = new Proxy({
  platform: 'win32',
  cfgGet: async () => cfg,
  cfgSet: async (c) => { cfg = structuredClone(c) },
  hostname: async () => 'test-host',
  lanAddrs: async () => [],
  macs: async () => [],
  updateCheck: async () => null,
  displays: async () => ({ display: '1', displays: [] }),
  selectDisplay: async () => {},
  clipRead: () => clipReadImpl(),
  clipWrite: () => {},
  privacy: async (on) => ({ privacy: on, blocked: false }),
  annotate: async () => {},
}, { get: (o, k) => o[k] ?? (() => {}) })

Object.assign(globalThis, {
  window: { zp }, zp, RTCPeerConnection: PC,
  __signalR19: {
    link: () => ({
      send: (e) => { toCtl.push(e) },
      onMsg: (f) => { toHost = f },
    }),
    supa: { rpc() {} },
  },
})
Object.defineProperty(globalThis, 'navigator', {
  value: { mediaDevices: { getDisplayMedia: async () => grabbed() } },
  configurable: true,
})

const out = await build({
  configFile: false, logLevel: 'silent',
  plugins: [{
    name: 'fakes-r19', enforce: 'pre',
    resolveId: (id) => (id === './signal' ? '\0signal' : /entry$/.test(id) ? '\0entry' : null),
    load: (id) => (id === '\0signal' ? 'export const { link, supa } = globalThis.__signalR19' : id === '\0entry' ? `export * from '/src/host.ts'; export * from '/src/proto.ts'` : null),
  }],
  build: { write: false, minify: false, target: 'es2022', lib: { entry: 'entry', formats: ['es'], fileName: 'h' } },
})
const h = await import('data:text/javascript;base64,' + Buffer.from([out].flat()[0].output[0].code).toString('base64'))
await h.startHost(() => {})

const p = h.parsePairing((await h.newPairing('dev')).code)
const keys = await h.deriveKeys(p.secret, p.hostId)
const sendToHost = async (sid, t, body) => toHost(await h.seal(keys.sig, p.hostId, p.devId, 'h', t, { sid, ...body }))

async function authSession() {
  const idx = pcs.length
  const sid = h.b64(h.rand(16))
  await sendToHost(sid, 'hello', { ts: Date.now() })
  await until(() => pcs.length > idx && pcs[idx].localDescription, 'offer ready')
  const pc = pcs[idx], ctl = pc.ch.ctl
  await sendToHost(sid, 'answer', { sdp: FP('BB') })
  await until(() => pc.remoteDescription, 'answer set')
  ctl.onopen()
  await until(() => ctl.sent.length === 1, 'chal')
  const nh = h.unb64(JSON.parse(ctl.sent[0]).nh)
  const nc = h.rand(32)
  const mac = await h.authMac(keys.auth, 'c2h', nh, nc, h.fingerprint(pc.localDescription.sdp), h.fingerprint(pc.remoteDescription.sdp), sid)
  ctl.onmessage({ data: JSON.stringify({ t: 'auth', nc: h.b64(nc), mac }) })
  await until(() => ctl.sent.some((m) => JSON.parse(m).t === 'state'), 'state emitted')
  return { sid, pc, ctl }
}

test('onSignal answer closes session immediately when setRemoteDescription rejects', async () => {
  pcs = []
  nextSetRemoteDesc = async () => { throw new Error('invalid answer SDP') }
  try {
    const sid = h.b64(h.rand(16))
    await sendToHost(sid, 'hello', { ts: Date.now() })
    await until(() => pcs.length === 1 && pcs[0].localDescription, 'offer ready')
    await sendToHost(sid, 'answer', { sdp: 'not-a-valid-sdp' })
    await until(() => pcs[0].closed, 'pc closed immediately on invalid answer')
    assert.equal(pcs[0].closed, true)
  } finally {
    nextSetRemoteDesc = null
  }
})

test('hostStats isolates a rejecting pc.getStats() and still reports healthy sessions', async () => {
  pcs = []
  nextGetStats = null
  const s1 = await authSession()
  nextGetStats = () => Promise.reject(new Error('pc stats failed'))
  const s2 = await authSession()
  nextGetStats = null

  const rows = await h.hostStats()
  assert.equal(rows.length, 2)
  assert.equal(rows[0].sent, 42)
  assert.equal(rows[0].w, 1280)
  assert.equal(rows[0].h, 720)
  assert.equal(rows[1].dev, 'dev')
  assert.equal(rows[1].authed, true)
  assert.equal('sent' in rows[1], false)

  await sendToHost(s1.sid, 'bye', {})
  await sendToHost(s2.sid, 'bye', {})
  await until(() => s1.pc.closed && s2.pc.closed, 'sessions closed')
})

test('watchClipboard cancels cleanly if viewer leaves during initial clipRead and ignores poll rejections', async () => {
  pcs = []
  clipTick = null
  const initD = defer()
  clipReadImpl = () => initD.promise

  const s1 = await authSession()
  await sendToHost(s1.sid, 'bye', {})
  await until(() => s1.pc.closed, 's1 closed')
  initD.resolve('secret-host-text')
  await sleep(30)
  assert.equal(clipTick, null, 'clip timer must not start after viewer disconnected')

  clipReadImpl = async () => 'init-text'
  const s2 = await authSession()
  await until(() => typeof clipTick === 'function', 'clip timer started')

  const sentBefore = s2.ctl.sent.length
  clipReadImpl = () => Promise.reject(new Error('clipboard locked'))
  await clipTick()
  assert.equal(s2.ctl.sent.length, sentBefore, 'no clip sent on rejected read')

  await sendToHost(s2.sid, 'bye', {})
  await until(() => s2.pc.closed, 's2 closed')
  assert.equal(clipTick, null, 'clip timer cleared after last viewer left')
})

test('watchClipboard does not overwrite viewer clip arriving during initial clipRead', async () => {
  pcs = []
  clipTick = null
  const initD = defer()
  clipReadImpl = () => initD.promise

  const s1 = await authSession()
  s1.ctl.onmessage({ data: JSON.stringify({ t: 'clip', s: 'from-viewer' }) })
  await sleep(20)
  initD.resolve('stale-host-text')
  await until(() => typeof clipTick === 'function', 'clip timer started')

  const sentBefore = s1.ctl.sent.length
  clipReadImpl = async () => 'from-viewer'
  await clipTick()
  assert.equal(s1.ctl.sent.length, sentBefore, 'viewer clip must not be echoed back')

  await sendToHost(s1.sid, 'bye', {})
  await until(() => s1.pc.closed, 's1 closed')
})

test('clipboard poll: a read overtaken by a viewer clip is dropped, too long a text is announced once', async () => {
  pcs = []
  clipTick = null
  clipReadImpl = async () => 'init-text'
  const s1 = await authSession()
  await until(() => typeof clipTick === 'function', 'clip timer started')
  const got = (t) => s1.ctl.sent.map((x) => JSON.parse(x)).filter((m) => m.t === t).map((m) => m.s)

  const slow = defer()
  clipReadImpl = () => slow.promise
  const tick = clipTick()
  s1.ctl.onmessage({ data: JSON.stringify({ t: 'clip', s: 'from-viewer' }) })
  await sleep(20)
  slow.resolve('older-host-text')
  await tick
  assert.deepEqual(got('clip'), [])

  const notes = got('note').length
  clipReadImpl = async () => 'a'.repeat(70_000)
  await clipTick()
  await clipTick()
  assert.deepEqual(got('clip'), [])
  assert.equal(got('note').length, notes + 1)

  await sendToHost(s1.sid, 'bye', {})
  await until(() => s1.pc.closed, 's1 closed')
})

test.after(() => setTimeout(() => process.exit(), 50)) // host.ts keeps a 6-hourly timer

test('a hello from a wrong clock starts nothing but is told the host time, at most once a second', async () => {
  pcs = []
  toCtl.length = 0
  const sid = h.b64(h.rand(16))
  await sendToHost(sid, 'hello', { ts: Date.now() - 7 * 3600_000 })
  await until(() => toCtl.length === 1, 'reply')
  const env = toCtl[0], body = await h.open(keys.sig, p.hostId, env)
  assert.deepEqual([env.to, env.t, env.d, body.sid], ['c', 'bye', p.devId, sid])
  assert.ok(Math.abs(body.now - Date.now()) < 5000)
  for (let k = 0; k < 20; k++) await sendToHost(sid, 'hello', { ts: Date.now() + 600_000 })
  await sleep(50)
  assert.equal(toCtl.length, 1)
  assert.equal(pcs.length, 0)
})

test('a viewer is told whether this computer has sound to send', async () => {
  const media = navigator.mediaDevices, good = media.getDisplayMedia
  const told = async () => {
    const s = await authSession(), said = () => s.ctl.sent.map((x) => JSON.parse(x)).find((m) => typeof m.audio === 'boolean')?.audio
    await until(() => said() !== undefined, 'told about sound')
    await sendToHost(s.sid, 'bye', {})
    await until(() => s.pc.closed, 'closed')
    return said()
  }
  pcs = []
  assert.equal(await told(), true)
  try {
    media.getDisplayMedia = async (o) => { // no speakers: Electron fails the whole request
      if (o.audio) throw new Error('Could not start audio source')
      return { ...grabbed(), getAudioTracks: () => [] }
    }
    pcs = []
    assert.equal(await told(), false)
    media.getDisplayMedia = async () => { const c = grabbed(); c.getAudioTracks()[0].stop(); return c } // speakers unplugged
    pcs = []
    assert.equal(await told(), false)
  } finally { media.getDisplayMedia = good }
})

test('viewers are told when the capture dies and when it is back', async () => {
  const media = navigator.mediaDevices, good = media.getDisplayMedia, warn = console.warn
  console.warn = () => {}
  let cap
  try {
    media.getDisplayMedia = async () => (cap = grabbed())
    pcs = []
    const s = await authSession(), said = () => s.ctl.sent.map((x) => JSON.parse(x)).filter((m) => typeof m.picture === 'boolean').map((m) => m.picture)
    await until(() => said().length, 'first picture')
    media.getDisplayMedia = async () => { throw new Error('no screen') }
    cap.getVideoTracks()[0].stop(); cap.getVideoTracks()[0].onended()
    await until(() => said().at(-1) === false, 'told that it is gone')
    media.getDisplayMedia = async () => (cap = grabbed())
    for (let k = 0; k < 70 && !said().at(-1); k++) await sleep(100) // tried again every 5 s
    assert.deepEqual(said(), [true, false, true])
    await sendToHost(s.sid, 'bye', {})
    await until(() => s.pc.closed, 'closed')
  } finally { media.getDisplayMedia = good; console.warn = warn }
})
