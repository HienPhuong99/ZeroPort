// Round 17 tests for src/host.ts: createOffer failure/bye cleanup and persisting totp.last before admit() awaits.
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

let nextOffer = null
let pcs = []
class PC {
  constructor() {
    Object.assign(this, { connectionState: 'connected', ch: {}, remoteDescription: null, localDescription: null, closed: false })
    pcs.push(this)
  }
  createDataChannel(l) { return (this.ch[l] = channel(l)) }
  addTransceiver() {
    let enc = { encodings: [{}] }
    const sender = { track: null, replaceTrack: async (t) => { sender.track = t }, getParameters: () => ({ ...structuredClone(enc) }), setParameters: async (p) => { enc = p } }
    return { sender }
  }
  async createOffer() { return nextOffer ? nextOffer() : { type: 'offer', sdp: FP('AA') } }
  async setLocalDescription(d) { this.localDescription = d }
  async setRemoteDescription(d) { this.remoteDescription = d }
  async addIceCandidate() {}
  close() { this.closed = true; this.connectionState = 'closed' }
}

let cfg = null
const savedSnapshots = []
const sentOffers = []
let toHost = () => {}
let grabImpl = async () => grabbed()

const zp = new Proxy({
  platform: 'win32',
  cfgGet: async () => cfg,
  cfgSet: async (c) => { cfg = structuredClone(c); savedSnapshots.push(structuredClone(c)) },
  hostname: async () => 'test-host',
  lanAddrs: async () => [],
  macs: async () => [],
  updateCheck: async () => null,
  displays: async () => ({ display: '1', displays: [] }),
  selectDisplay: async () => {},
  clipRead: async () => '',
  privacy: async (on) => ({ privacy: on, blocked: false }),
  annotate: async () => {},
}, { get: (o, k) => o[k] ?? (() => {}) })

Object.assign(globalThis, {
  window: { zp }, zp, RTCPeerConnection: PC,
  __signal: {
    link: () => ({
      send: (env) => { if (env.t === 'offer') sentOffers.push(env) },
      onMsg: (f) => { toHost = f },
    }),
    supa: { rpc() {} },
  },
})
Object.defineProperty(globalThis, 'navigator', {
  value: { mediaDevices: { getDisplayMedia: () => grabImpl() } },
  configurable: true,
})

const out = await build({
  configFile: false, logLevel: 'silent',
  plugins: [{
    name: 'fakes-r17', enforce: 'pre',
    resolveId: (id) => (id === './signal' ? '\0signal' : /entry$/.test(id) ? '\0entry' : null),
    load: (id) => (id === '\0signal' ? 'export const { link, supa } = globalThis.__signal' : id === '\0entry' ? `export * from '/src/host.ts'; export * from '/src/proto.ts'; export * from '/src/totp.ts'` : null),
  }],
  build: { write: false, minify: false, target: 'es2022', lib: { entry: 'entry', formats: ['es'], fileName: 'h' } },
})
const h = await import('data:text/javascript;base64,' + Buffer.from([out].flat()[0].output[0].code).toString('base64'))
await h.startHost(() => {})

const p = h.parsePairing((await h.newPairing('dev')).code)
const keys = await h.deriveKeys(p.secret, p.hostId)
const sendToHost = async (sid, t, body) => toHost(await h.seal(keys.sig, p.hostId, p.devId, 'h', t, { sid, ...body }))

test('startSession closes PC and sends no offer when createOffer() rejects', async () => {
  const origErr = console.error
  console.error = () => {}
  pcs = []
  sentOffers.length = 0
  nextOffer = async () => { throw new Error('offer boom') }
  try {
    await sendToHost(h.b64(h.rand(16)), 'hello', { ts: Date.now() })
    await until(() => pcs.length === 1 && pcs[0].closed, 'pc closed on createOffer error')
    await sleep(30)
    assert.equal(sentOffers.length, 0)
  } finally {
    nextOffer = null
    console.error = origErr
  }
})

test('startSession does not send stale offer if bye arrives while createOffer() is pending', async () => {
  pcs = []
  sentOffers.length = 0
  const offerD = defer()
  nextOffer = () => offerD.promise
  try {
    const sid = h.b64(h.rand(16))
    await sendToHost(sid, 'hello', { ts: Date.now() })
    await until(() => pcs.length === 1, 'pc created')
    await sendToHost(sid, 'bye', {})
    await until(() => pcs[0].closed, 'pc closed on bye')
    offerD.resolve({ type: 'offer', sdp: FP('AA') })
    await sleep(40)
    assert.equal(sentOffers.length, 0)
  } finally {
    nextOffer = null
  }
})

test('checkOtp persists cfg.totp.last even if viewer disconnects mid-admit()', async () => {
  pcs = []
  savedSnapshots.length = 0
  const { secret } = h.totpBegin()
  const nowStep = h.stepAt(Date.now())
  const initCode = await h.totp(h.unbase32(secret), nowStep - 1)
  assert.equal(await h.totpEnable(secret, initCode), true)
  const initialLast = h.hostCfg().totp.last
  savedSnapshots.length = 0

  const grabD = defer()
  grabImpl = () => grabD.promise
  try {
    const sid = h.b64(h.rand(16))
    await sendToHost(sid, 'hello', { ts: Date.now() })
    await until(() => pcs.length === 1 && pcs[0].localDescription, 'offer ready')
    const pc = pcs[0], ctl = pc.ch.ctl
    await sendToHost(sid, 'answer', { sdp: FP('BB') })
    await until(() => pc.remoteDescription, 'answer set')
    ctl.onopen()
    await until(() => ctl.sent.length === 1, 'chal')
    const nh = h.unb64(JSON.parse(ctl.sent[0]).nh)
    const nc = h.rand(32)
    const mac = await h.authMac(keys.auth, 'c2h', nh, nc, h.fingerprint(pc.localDescription.sdp), h.fingerprint(pc.remoteDescription.sdp), sid)
    ctl.onmessage({ data: JSON.stringify({ t: 'auth', nc: h.b64(nc), mac }) })
    await until(() => ctl.sent.some((m) => JSON.parse(m).t === 'ok'), 'ok otp prompt')

    const nextCode = await h.totp(h.unbase32(secret), nowStep)
    ctl.onmessage({ data: JSON.stringify({ t: 'otp', code: nextCode }) })
    await until(() => ctl.sent.some((m) => JSON.parse(m).t === 'otp' && JSON.parse(m).ok === 1), 'otp ok')
    await sendToHost(sid, 'bye', {})
    await until(() => pc.closed, 'bye during admit')
    grabD.resolve(grabbed())
    await sleep(40)

    assert.ok(savedSnapshots.some((s) => s.totp && s.totp.last > initialLast), 'cfg.totp.last must be persisted before admit() awaits capture')
  } finally {
    grabImpl = async () => grabbed()
  }
})

test.after(() => setTimeout(() => process.exit(), 50)) // host.ts keeps a 6-hourly timer
