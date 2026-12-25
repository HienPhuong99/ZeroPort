// src/host.ts run for real (bundled) against a fake bridge, fake WebRTC and fake signaling: no network, no screen.
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'vite'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn, what) => { for (let i = 0; i < 200; i++) { if (fn()) return; await sleep(10) } throw new Error(`timed out: ${what}`) }

// ---- fakes ----
const FP = (n) => `a=fingerprint:sha-256 ${Array(32).fill(n).join(':')}\r\n`
const copies = []
class Track {
  constructor(kind) { this.kind = kind; this.readyState = 'live' }
  stop() { this.readyState = 'ended' }
  clone() { const t = new Track(this.kind); copies.push(t); return t }
}
const streams = []
const live = () => streams.filter((s) => s.getTracks().some((t) => t.readyState === 'live')).length
const grabbed = () => {
  const v = new Track('video'), a = new Track('audio')
  const s = { getTracks: () => [v, a], getVideoTracks: () => [v], getAudioTracks: () => [a] }
  streams.push(s)
  return s
}
const channel = (label) => ({
  label, readyState: 'open', bufferedAmount: 0, sent: [], ls: {},
  send(m) { this.sent.push(m) },
  addEventListener(t, f) { (this.ls[t] ??= []).push(f) }, removeEventListener() {},
})
const pcs = []
class PC {
  constructor(cfg) {
    for (const s of cfg?.iceServers ?? []) if (/^turns?:/.test(s.urls) && !s.credential) throw new Error('InvalidAccessError: TURN needs a credential')
    Object.assign(this, { connectionState: 'connected', ch: {}, ice: [], remoteDescription: null })
  }
  createDataChannel(l) { return (this.ch[l] = channel(l)) }
  addTransceiver() {
    let enc = { encodings: [{}] }
    const sender = { track: null, replaceTrack: async (t) => { sender.track = t }, getParameters: () => ({ ...structuredClone(enc), codecs: sender.codecs }), setParameters: async (p) => { enc = p }, now: () => enc.encodings[0] }
    ;(this.senders ??= []).push(sender)
    return { sender }
  }
  async createOffer() { return { type: 'offer', sdp: FP('AA') } }
  async setLocalDescription(d) { this.localDescription = d; pcs.push(this) }
  async setRemoteDescription(d) { this.remoteDescription = d }
  async addIceCandidate(c) { if (!this.remoteDescription) throw new Error('InvalidStateError'); this.ice.push(c) }
  close() { this.connectionState = 'closed' }
}

let cfg = null, grabMs = 30, picked = []
const done = [], opened = []
const zp = new Proxy({
  platform: 'win32',
  cfgGet: async () => cfg, cfgSet: async (c) => { cfg = structuredClone(c) },
  hostname: async () => 'test-host', lanAddrs: async () => [], macs: async () => [], updateCheck: async () => null,
  displays: async () => ({ display: '1', displays: [] }), selectDisplay: async () => {}, clipRead: async () => '',
  privacy: async (on) => ({ privacy: on, blocked: false }), annotate: async () => {},
  filePick: async () => picked, fileRead: async (_id, _o, n) => new Uint8Array(n), fileDone: async (id) => { done.push(id) },
  fileOpen: async (name) => { opened.push(name); return 1 }, fileWrite: async () => { throw new Error('ENOSPC: no space left on device') }, fileClose: async () => {},
}, { get: (o, k) => o[k] ?? (() => {}) })
let toHost = () => {}, cast = () => {}
zp.onCast = (f) => { cast = f }
Object.assign(globalThis, {
  window: { zp }, zp, RTCPeerConnection: PC,
  __signal: { link: () => ({ send() {}, onMsg: (f) => { toHost = f } }), supa: { rpc() {} } },
})
Object.defineProperty(globalThis, 'navigator', { value: { mediaDevices: { getDisplayMedia: async () => { await sleep(grabMs); return grabbed() } } }, configurable: true })

const out = await build({
  configFile: false, logLevel: 'silent',
  plugins: [{
    name: 'fakes', enforce: 'pre',
    resolveId: (id) => (id === './signal' ? '\0signal' : /entry$/.test(id) ? '\0entry' : null),
    load: (id) => (id === '\0signal' ? 'export const { link, supa } = globalThis.__signal' : id === '\0entry' ? `export * from '/src/host.ts'; export * from '/src/proto.ts'` : null),
  }],
  build: { write: false, minify: false, target: 'es2022', lib: { entry: 'entry', formats: ['es'], fileName: 'h' } },
})
const code = [out].flat()[0].output[0].code
const h = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
await h.startHost(() => {})

/** Pairs a device and returns helpers that speak the controller's side of the protocol. */
async function pair(name) {
  const p = h.parsePairing((await h.newPairing(name)).code)
  const keys = await h.deriveKeys(p.secret, p.hostId)
  const dial = async (iceFirst = false) => {
    const sid = h.b64(h.rand(16)), n = pcs.length
    const send = async (t, body) => toHost(await h.seal(keys.sig, p.hostId, p.devId, 'h', t, { sid, ...body }))
    await send('hello', { ts: Date.now() })
    await until(() => pcs.length > n, 'offer')
    const pc = pcs[n], ctl = pc.ch.ctl
    if (iceFirst) { await send('ice', { c: { candidate: 'early' } }); await sleep(20) }
    await send('answer', { sdp: FP('BB') })
    await until(() => pc.remoteDescription, 'answer')
    ctl.onopen()
    const say = (m) => ctl.onmessage({ data: JSON.stringify(m) })
    const got = (t) => ctl.sent.map((m) => JSON.parse(m)).filter((m) => m.t === t)
    const auth = async () => {
      const nh = h.unb64(got('chal')[0].nh), nc = h.rand(32), fp = (x) => h.fingerprint(FP(x))
      say({ t: 'auth', nc: h.b64(nc), mac: await h.authMac(keys.auth, 'c2h', nh, nc, fp('AA'), fp('BB'), sid) })
      await until(() => got('ok').length, 'ok')
    }
    const connected = async () => { await auth(); await until(() => got('state').length, 'state') }
    return { pc, say, got, auth, connected, bye: async () => { await send('bye', {}); await until(() => pc.connectionState === 'closed', 'bye') }, enc: () => pc.senders[0].now() }
  }
  return { ...p, dial }
}
const a = await pair('phone'), b = await pair('laptop')

test('a candidate that overtakes the answer is kept', async () => {
  const s = await a.dial(true)
  await sleep(20)
  assert.deepEqual(s.pc.ice, [{ candidate: 'early' }])
  await s.bye()
})

test('screen capture stops when the last viewer leaves, whatever the timing', async () => {
  const [x, y] = [await a.dial(), await b.dial()]
  await Promise.all([x.connected(), y.connected()]) // two viewers arriving together
  assert.equal(live(), 1, 'one shared capture')
  await x.bye(); await y.bye()
  assert.equal(live(), 0, 'still capturing after both left')

  grabMs = 150
  const z = await a.dial()
  await z.auth(); await z.bye() // gone while the capture was still starting
  await sleep(250); grabMs = 30
  assert.equal(live(), 0, 'still capturing for a viewer that already left')
})

test('a dead capture (display unplugged) is replaced for the next viewer', async () => {
  const x = await a.dial(); await x.connected()
  const dead = x.pc.senders[0].track
  streams.at(-1).getTracks().forEach((t) => t.stop())
  const y = await b.dial(); await y.connected()
  assert.equal(y.pc.senders[0].track.readyState, 'live')
  dead.onended() // the browser reports it a moment later: the first viewer moves over too
  await until(() => x.pc.senders[0].track.readyState === 'live', 'first viewer recovered')
  await x.bye(); await y.bye()
  assert.equal(live(), 0)
})

test('a TV that hangs up while its recording is starting leaves nothing captured', async () => {
  globalThis.MediaRecorder = { isTypeSupported: () => true }
  globalThis.MediaStream = class {}
  globalThis.document = { createElement: () => ({ play: () => sleep(100) }) }
  cast('begin', 1)
  await until(() => live() === 1, 'capture')
  await sleep(20) // now waiting in play()
  cast('end', 1)
  await sleep(150)
  assert.equal(live(), 0)
})

test('switching displays keeps every viewer\'s quality', async () => {
  const x = await a.dial(), y = await b.dial()
  await x.connected(); await y.connected()
  x.say({ t: 'quality', kbps: 1200, fps: 15, scale: 2, smooth: true })
  await until(() => x.enc().maxBitrate === 1_200_000, 'quality')
  y.say({ t: 'display', id: '2' })
  await until(() => y.got('state').length > 1, 'display switched')
  assert.deepEqual([x.enc().maxBitrate, x.enc().maxFramerate, x.enc().scaleResolutionDownBy], [1_200_000, 15, 2])
  await x.bye(); await y.bye()
})

test('the content hint follows the codec, not the quality: only an AV1 viewer has its own track', async () => {
  const x = await a.dial(), y = await b.dial()
  y.pc.senders[0].codecs = [{ mimeType: 'video/AV1' }, { mimeType: 'video/H264' }]
  await x.connected(); await y.connected()
  const track = (v) => v.pc.senders[0].track, shared = track(x)
  assert.deepEqual([shared.contentHint, track(y).contentHint, track(y) === copies.at(-1)], ['motion', 'detail', true])
  x.say({ t: 'quality', kbps: 1200, smooth: true }); y.say({ t: 'quality', kbps: 1200, smooth: true })
  await until(() => x.enc().maxBitrate === 1_200_000 && y.enc().maxBitrate === 1_200_000, 'quality')
  assert.deepEqual([track(x), shared.contentHint, track(y).contentHint], [shared, 'motion', 'detail'])
  const n = copies.length
  y.say({ t: 'display', id: '1' })
  await until(() => copies.length === n + 1 && track(y) === copies.at(-1) && track(x) !== shared, 'copy of the new capture')
  await x.bye(); await y.bye()
  await until(() => copies.every((t) => t.readyState === 'ended'), 'copies stopped') // or the screen capture would go on
})

test('text copied by one viewer also reaches the others, not back to its sender', async () => {
  const x = await a.dial(), y = await b.dial()
  await x.connected(); await y.connected()
  x.say({ t: 'clip', s: 'from x' })
  await until(() => y.got('clip').length, 'clip at y')
  assert.deepEqual([y.got('clip')[0].s, x.got('clip').length], ['from x', 0])
  await x.bye(); await y.bye()
})

test('files picked for a viewer that leaves are closed again', async () => {
  picked = [{ id: 7, name: 'a.bin', size: 1 << 20 }, { id: 8, name: 'b.bin', size: 10 }]
  const x = await a.dial(); await x.connected()
  const file = x.pc.ch.file
  file.bufferedAmount = 64 << 20 // network stalled
  x.say({ t: 'pull' })
  await until(() => file.sent.length, 'transfer started')
  await sleep(30)
  await x.bye()
  file.readyState = 'closed'; file.bufferedAmount = 0
  for (const f of file.ls.close ?? []) f()
  await sleep(50)
  assert.deepEqual(done.sort(), [7, 8])
})

test('a picked file that cannot be read is reported and the others are sent', async () => {
  picked = [{ name: 'locked.bin', error: 'in use' }, { id: 9, name: 'fine.txt', size: 0 }]
  done.length = 0
  const x = await a.dial(); await x.connected()
  x.say({ t: 'pull' })
  await until(() => x.got('note').length, 'note')
  assert.match(x.got('note')[0].s, /locked\.bin.*in use/)
  assert.deepEqual(x.pc.ch.file.sent.map((m) => JSON.parse(m).name), ['fine.txt'])
  await until(() => done.length, 'closed')
  assert.deepEqual(done, [9])
  await x.bye()
})

test('a press that arrives late happens where it was made, not where the pointer is by now', async () => {
  const log = [], x = await a.dial(); await x.connected()
  zp.input = (m) => log.push(m.t === 'mm' ? `@${m.x},${m.y}` : `${m.t}${m.d}`)
  x.pc.ch.mv.onmessage({ data: JSON.stringify({ t: 'mm', x: 0.9, y: 0.9 }) }) // overtook the press
  x.say({ t: 'mb', b: 0, d: 1, x: 0.1, y: 0.2 }); x.say({ t: 'mb', b: 0, d: 0 }) // the second as older viewers send it
  await until(() => log.length >= 4, 'input')
  delete zp.input
  assert.deepEqual(log, ['@0.9,0.9', '@0.1,0.2', 'mb1', 'mb0'])
  await x.bye()
})

test('the viewer is told when a file could not be saved', async () => {
  const x = await a.dial(); await x.connected()
  const file = x.pc.ch.file
  file.onmessage({ data: JSON.stringify({ name: 'phim.mkv', size: 9 }) })
  file.onmessage({ data: new ArrayBuffer(9) })
  await until(() => opened.length, 'file opened')
  await sleep(30)
  assert.match(x.got('note').map((n) => n.s).join(), /phim\.mkv.*ENOSPC/)
  await x.bye()
})

test('ICE settings WebRTC would refuse are rejected, not saved', async () => {
  await assert.rejects(h.updateSettings('x', '[{"urls":"turn:turn.example.com"}]', false))
  assert.equal(h.hostCfg().iceServers, undefined)
})

test('a second window of a device leaves the 2FA prompt of the first one open', async () => {
  h.hostCfg().totp = { secret: 'JBSWY3DPEHPK3PXP', last: 0 }
  const open = (s) => s.pc.connectionState !== 'closed'
  const idle = await a.dial() // never answers the challenge: still replaced by the next call
  const w = []
  for (let i = 0; i < 5; i++) { w.push(await a.dial()); await w[i].auth() }
  assert.equal(open(idle), false)
  assert.deepEqual(w.map(open), [false, true, true, true, true], 'the newest 3 prompts, plus the one just opened')
  for (const s of w.filter(open)) await s.bye()
  delete h.hostCfg().totp
})

test('turning on TOTP does not wave through a device that never entered a code', async () => {
  const x = await a.dial(); await x.connected()
  h.hostCfg().totp = { secret: 'JBSWY3DPEHPK3PXP', last: 0 } // what totpEnable stores
  await x.bye()
  const y = await a.dial(); await y.auth()
  assert.equal(y.got('ok')[0].otp, 1)
  await y.bye()
})

test.after(() => setTimeout(() => process.exit(), 50)) // host.ts keeps a 6-hourly timer

test('a revoked device stays revoked although the settings file was held when it was revoked', async () => {
  const p = await pair('lost phone'), set = zp.cfgSet, saved = () => cfg.devices.some((d) => d.devId === p.devId)
  assert.equal(saved(), true)
  zp.cfgSet = async () => { throw new Error('EPERM') }
  await h.revoke(p.devId)
  assert.deepEqual([saved(), h.saveFailed()], [true, true])
  zp.cfgSet = set
  await sleep(3200) // the next try
  assert.deepEqual([saved(), h.saveFailed()], [false, false])
})
