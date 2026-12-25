// Round 5 lifecycle/race tests for src/host.ts (bundled against fakes: no network, no screen).
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'vite'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn, what) => { for (let i = 0; i < 200; i++) { if (fn()) return; await sleep(10) } throw new Error(`timed out: ${what}`) }

const FP = (n) => `a=fingerprint:sha-256 ${Array(32).fill(n).join(':')}\r\n`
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
const channel = (label) => ({
  label, readyState: 'open', bufferedAmount: 0, sent: [], ls: {},
  send(m) { this.sent.push(m) },
  addEventListener(t, f) { (this.ls[t] ??= []).push(f) }, removeEventListener() {},
})
const pcs = []
class PC {
  constructor() {
    Object.assign(this, { connectionState: 'connected', ch: {}, ice: [], remoteDescription: null, setRemoteCount: 0 })
  }
  createDataChannel(l) { return (this.ch[l] = channel(l)) }
  addTransceiver() {
    let enc = { encodings: [{}] }
    const sender = {
      track: null,
      replaceTrack: async (t) => { if (replaceDelayMs) await sleep(replaceDelayMs); sender.track = t },
      getParameters: () => structuredClone(enc),
      setParameters: async (p) => { enc = p },
    }
    ;(this.senders ??= []).push(sender)
    return { sender }
  }
  async createOffer() { return { type: 'offer', sdp: FP('AA') } }
  async setLocalDescription(d) { this.localDescription = d; pcs.push(this) }
  async setRemoteDescription(d) { this.setRemoteCount++; this.remoteDescription = d }
  async addIceCandidate(c) { if (!this.remoteDescription) throw new Error('InvalidStateError'); this.ice.push(c) }
  close() { this.connectionState = 'closed' }
}

let cfg = null, grabMs = 20, replaceDelayMs = 0, cfgSetCalls = 0, macsDelayMs = 0
let toHost = () => {}, cast = () => {}
const zp = new Proxy({
  platform: 'win32',
  cfgGet: async () => cfg,
  cfgSet: async (c) => { cfgSetCalls++; cfg = structuredClone(c) },
  hostname: async () => 'test-host',
  lanAddrs: async () => [],
  macs: async () => { if (macsDelayMs) await sleep(macsDelayMs); return [] },
  updateCheck: async () => null,
  displays: async () => ({ display: '1', displays: [] }),
  selectDisplay: async () => {},
  clipRead: async () => '',
  privacy: async (on) => ({ privacy: on, blocked: false }),
  annotate: async () => {},
}, { get: (o, k) => o[k] ?? (() => {}) })
zp.onCast = (f) => { cast = f }

Object.assign(globalThis, {
  window: { zp }, zp, RTCPeerConnection: PC,
  __signal: { link: () => ({ send() {}, onMsg: (f) => { toHost = f } }), supa: { rpc() {} } },
})
Object.defineProperty(globalThis, 'navigator', {
  value: { mediaDevices: { getDisplayMedia: async () => { await sleep(grabMs); return grabbed() } } },
  configurable: true,
})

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

async function pair(name) {
  const p = h.parsePairing((await h.newPairing(name)).code)
  const keys = await h.deriveKeys(p.secret, p.hostId)
  const dial = async () => {
    const sid = h.b64(h.rand(16)), n = pcs.length
    const send = async (t, body) => toHost(await h.seal(keys.sig, p.hostId, p.devId, 'h', t, { sid, ...body }))
    await send('hello', { ts: Date.now() })
    await until(() => pcs.length > n, 'offer')
    const pc = pcs[n], ctl = pc.ch.ctl
    const say = (m) => ctl.onmessage({ data: JSON.stringify(m) })
    const got = (t) => ctl.sent.map((m) => JSON.parse(m)).filter((m) => m.t === t)
    const answer = async (sdp = FP('BB')) => { await send('answer', { sdp }) }
    const auth = async () => {
      await answer()
      await until(() => pc.remoteDescription, 'answer')
      ctl.onopen()
      const nh = h.unb64(got('chal')[0].nh), nc = h.rand(32), fp = (x) => h.fingerprint(FP(x))
      say({ t: 'auth', nc: h.b64(nc), mac: await h.authMac(keys.auth, 'c2h', nh, nc, fp('AA'), fp('BB'), sid) })
      await until(() => got('ok').length, 'ok')
    }
    return {
      pc, send, say, got, answer, auth,
      bye: async () => { await send('bye', {}); await until(() => pc.connectionState === 'closed', 'bye') },
    }
  }
  return { ...p, dial }
}

const devA = await pair('phone')

test('record() releases capture and clears wantRec on unsupported codec or play() rejection', async () => {
  const origErr = console.error
  console.error = () => {}
  try {
    // Unsupported codec
    globalThis.MediaRecorder = { isTypeSupported: () => false }
    globalThis.MediaStream = class {}
    globalThis.document = { createElement: () => ({ play: async () => {} }) }
    cast('begin', 10)
    await until(() => streams.length > 0, 'capture started')
    await sleep(60)
    assert.equal(live(), 0, 'capture must stop when no TV codec is supported')

    // play() rejects
    const vids = []
    globalThis.MediaRecorder = { isTypeSupported: () => true }
    globalThis.document = { createElement: () => { const v = { srcObject: null, play: () => Promise.reject(new Error('play denied')) }; vids.push(v); return v } }
    cast('begin', 11)
    await sleep(60)
    assert.equal(live(), 0, 'capture must stop when video.play() rejects')
    assert.equal(vids[0].srcObject, null, 'video.srcObject must be cleared on play() error')
  } finally {
    console.error = origErr
  }
})

test('record() clears video.srcObject and releases capture if TV hangs up during play()', async () => {
  let vid
  globalThis.MediaRecorder = { isTypeSupported: () => true }
  globalThis.MediaStream = class {}
  globalThis.document = {
    createElement: () => {
      vid = { srcObject: null, play: () => sleep(80) }
      return vid
    },
  }
  cast('begin', 20)
  await until(() => !!vid && vid.srcObject !== null, 'video play started')
  cast('end', 20)
  await sleep(120)
  assert.equal(vid.srcObject, null)
  assert.equal(live(), 0)
})

test('admit() does not emit state or save config if session ends while attachMedia/macs is pending', async () => {
  replaceDelayMs = 80
  macsDelayMs = 80
  try {
    const s = await devA.dial()
    const beforeSave = cfgSetCalls
    await s.auth()
    await sleep(20)
    await s.bye()
    await sleep(220)
    assert.equal(s.got('state').length, 0, 'dead session must not receive state')
    assert.equal(live(), 0, 'capture must be released')
    // Only end() may save (if log updated); admit()'s post-await save must not run again on top of it
    assert.ok(cfgSetCalls - beforeSave <= 1, `unexpected extra cfgSet calls: ${cfgSetCalls - beforeSave}`)
  } finally {
    replaceDelayMs = 0
    macsDelayMs = 0
  }
})

test('totpDisable() during OTP prompt does not crash checkOtp() and duplicate/malformed answers are ignored', async () => {
  // Duplicate and malformed answers
  const d = await devA.dial()
  await d.send('answer', { sdp: 12345 })
  await sleep(20)
  assert.equal(d.pc.setRemoteCount, 0, 'non-string SDP answer must be ignored')
  await d.answer(FP('BB'))
  await until(() => d.pc.remoteDescription, 'first valid answer')
  await d.answer(FP('CC'))
  await sleep(20)
  assert.equal(d.pc.setRemoteCount, 1, 'duplicate answer must be ignored')
  await d.bye()

  // TOTP disabled while viewer is at OTP prompt
  h.hostCfg().totp = { secret: 'JBSWY3DPEHPK3PXP', last: 0 }
  const s = await devA.dial()
  await s.auth()
  assert.equal(s.got('ok')[0].otp, 1)
  await h.totpDisable()
  s.say({ t: 'otp', code: '000000' })
  await until(() => s.got('otp').length > 0 && s.got('state').length > 0, 'admitted cleanly after TOTP disabled')
  assert.equal(s.got('otp')[0].ok, 1)
  await s.bye()
})

test.after(() => setTimeout(() => process.exit(), 50))
