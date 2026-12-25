// Round 10 test for src/host.ts: recapture() isolates per-viewer attachMedia() failures.
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'vite'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn, what) => { for (let i = 0; i < 200; i++) { if (fn()) return; await sleep(10) } throw new Error(`timed out: ${what}`) }

const FP = (n) => `a=fingerprint:sha-256 ${Array(32).fill(n).join(':')}\r\n`
class Track {
  constructor(kind, streamId) { this.kind = kind; this.streamId = streamId; this.readyState = 'live' }
  stop() { this.readyState = 'ended' }
}
let nextStreamId = 1
const streams = []
const grabbed = () => {
  const sid = nextStreamId++
  const v = new Track('video', sid), a = new Track('audio', sid)
  const s = { id: sid, getTracks: () => [v, a], getVideoTracks: () => [v], getAudioTracks: () => [a] }
  streams.push(s)
  return s
}
const channel = (label) => ({
  label, readyState: 'open', bufferedAmount: 0, sent: [], ls: {},
  send(m) { this.sent.push(m) },
  addEventListener(t, f) { (this.ls[t] ??= []).push(f) }, removeEventListener() {},
})

let failViewerIndex = -1
const pcs = []
class PC {
  constructor() {
    this.idx = pcs.length
    Object.assign(this, { connectionState: 'connected', ch: {}, ice: [], remoteDescription: null, senders: [] })
  }
  createDataChannel(l) { return (this.ch[l] = channel(l)) }
  addTransceiver() {
    let enc = { encodings: [{}] }
    const pcIdx = this.idx
    const sender = {
      track: null,
      replaceTrack: async (t) => {
        if (pcIdx === failViewerIndex) throw new Error('viewer1 replaceTrack failed')
        sender.track = t
      },
      getParameters: () => structuredClone(enc),
      setParameters: async (p) => { enc = p },
    }
    this.senders.push(sender)
    return { sender }
  }
  async createOffer() { return { type: 'offer', sdp: FP('AA') } }
  async setLocalDescription(d) { this.localDescription = d; pcs.push(this) }
  async setRemoteDescription(d) { this.remoteDescription = d }
  async addIceCandidate(c) { this.ice.push(c) }
  close() { this.connectionState = 'closed' }
}

let cfg = null
let toHost = () => {}
let castStarts = []
const zp = new Proxy({
  platform: 'win32',
  cfgGet: async () => cfg,
  cfgSet: async (c) => { cfg = structuredClone(c) },
  hostname: async () => 'test-host',
  lanAddrs: async () => [],
  macs: async () => [],
  updateCheck: async () => null,
  displays: async () => ({ display: '2', displays: [] }),
  selectDisplay: async () => {},
  clipRead: async () => '',
  castStart: async (id) => { castStarts.push(id); return `TV-${id}` },
  castStop: async () => {},
}, { get: (o, k) => o[k] ?? (() => {}) })

Object.assign(globalThis, {
  window: { zp }, zp, RTCPeerConnection: PC,
  __signal: { link: () => ({ send() {}, onMsg: (f) => { toHost = f } }), supa: { rpc() {} } },
})
Object.defineProperty(globalThis, 'navigator', {
  value: { mediaDevices: { getDisplayMedia: async () => grabbed() } },
  configurable: true,
})

const out = await build({
  configFile: false, logLevel: 'silent',
  plugins: [{
    name: 'fakes-r10', enforce: 'pre',
    resolveId: (id) => (id === './signal' ? '\0signal' : /entry$/.test(id) ? '\0entry' : null),
    load: (id) => (id === '\0signal' ? 'export const { link, supa } = globalThis.__signal' : id === '\0entry' ? `export * from '/src/host.ts'; export * from '/src/proto.ts'` : null),
  }],
  build: { write: false, minify: false, target: 'es2022', lib: { entry: 'entry', formats: ['es'], fileName: 'h' } },
})
const code = [out].flat()[0].output[0].code
const h = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
await h.startHost(() => {})

async function pairAndAuth(name) {
  const p = h.parsePairing((await h.newPairing(name)).code)
  const keys = await h.deriveKeys(p.secret, p.hostId)
  const sid = h.b64(h.rand(16)), n = pcs.length
  const send = async (t, body) => toHost(await h.seal(keys.sig, p.hostId, p.devId, 'h', t, { sid, ...body }))
  await send('hello', { ts: Date.now() })
  await until(() => pcs.length > n, 'offer')
  const pc = pcs[n], ctl = pc.ch.ctl
  const say = (m) => ctl.onmessage({ data: JSON.stringify(m) })
  const got = (t) => ctl.sent.map((m) => JSON.parse(m)).filter((m) => m.t === t)
  await send('answer', { sdp: FP('BB') })
  await until(() => pc.remoteDescription, 'answer')
  ctl.onopen()
  const nh = h.unb64(got('chal')[0].nh), nc = h.rand(32), fp = (x) => h.fingerprint(FP(x))
  say({ t: 'auth', nc: h.b64(nc), mac: await h.authMac(keys.auth, 'c2h', nh, nc, fp('AA'), fp('BB'), sid) })
  await until(() => got('state').length > 0, 'admitted')
  return { pc, say, got, bye: async () => { await send('bye', {}); await until(() => pc.connectionState === 'closed', 'bye') } }
}

test('recapture() isolates one viewer failing attachMedia(), stops old capture, and recasts TV', async () => {
  const origWarn = console.warn
  console.warn = () => {}
  try {
    const v1 = await pairAndAuth('viewer-1')
    const v2 = await pairAndAuth('viewer-2')
    await h.castTo('living-tv')
    assert.equal(castStarts.length, 1)
    assert.equal(streams.length, 1)
    const oldStream = streams[0]
    assert.equal(v2.pc.senders[0].track.streamId, oldStream.id)

    // Make viewer 1 fail on display switch
    failViewerIndex = v1.pc.idx
    v2.say({ t: 'display', id: '2' })
    await until(() => streams.length === 2 && castStarts.length === 2, 'recaptured and recast TV')

    const newStream = streams[1]
    assert.equal(v2.pc.senders[0].track.streamId, newStream.id, 'viewer 2 must switch to new display track')
    assert.ok(oldStream.getTracks().every((t) => t.readyState === 'ended'), 'old capture tracks must be stopped')
    assert.deepEqual(castStarts, ['living-tv', 'living-tv'], 'TV must be recast after display switch')

    failViewerIndex = -1
    await h.castStop()
    await v1.bye()
    await v2.bye()
  } finally {
    console.warn = origWarn
  }
})

test.after(() => setTimeout(() => process.exit(), 50))
