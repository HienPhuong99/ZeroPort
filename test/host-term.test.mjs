// Remote shell output on a slow link and the TOTP prompt in src/host.ts (bundled against fakes: no network, no screen).
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'vite'
import { totp, unbase32 } from '../src/totp.ts'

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
let toHost = () => {}, shell = () => {}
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
zp.onTerm = (f) => { shell = f }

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
      sid, pc, send, say, got, answer, auth,
      bye: async () => { await send('bye', {}); await until(() => pc.connectionState === 'closed', 'bye') },
    }
  }
  return { ...p, dial }
}


test('a flood of shell output waits for the link and ends with the last lines, then the exit code', async () => {
  const s = await (await pair('phone')).dial()
  await s.auth()
  await until(() => s.got('state').length, 'admitted')
  const ctl = s.pc.ch.ctl
  ctl.bufferedAmount = 1 << 20 // the link is busy
  for (let i = 0; i < 100; i++) shell(s.sid, 'data', `${i} `.padEnd(60_000, 'x'))
  shell(s.sid, 'data', 'the end>')
  shell(s.sid, 'exit', 7)
  await sleep(20)
  assert.equal(s.got('term').length, 0, 'nothing piles up on a busy link')
  ctl.bufferedAmount = 0
  ctl.ls.bufferedamountlow.forEach((f) => f())
  await until(() => s.got('term').some((m) => 'exit' in m), 'exit code')
  const m = s.got('term'), text = m.map((x) => x.s ?? '').join('')
  assert.ok(text.endsWith('the end>'), 'the end of the output must arrive')
  assert.ok(text.length <= 100_000)
  assert.deepEqual(m.at(-1), { t: 'term', exit: 7 })
  await s.bye()
})

test('a TOTP code used a moment ago is refused with a reason, a wrong one without', async () => {
  const secret = 'JBSWY3DPEHPK3PXP', step = Math.floor(Date.now() / 30_000)
  h.hostCfg().totp = { secret, last: step + 1 }
  const s = await (await pair('phone 2')).dial()
  await s.auth()
  const now = await totp(unbase32(secret), step)
  s.say({ t: 'otp', code: now })
  await until(() => s.got('otp').length === 1, 'first answer')
  assert.match(s.got('otp')[0].msg, /đã được dùng/)
  s.say({ t: 'otp', code: now === '000000' ? '000001' : '000000' })
  await until(() => s.got('otp').length === 2, 'second answer')
  assert.deepEqual(s.got('otp')[1], { t: 'otp', bad: 1 })
  await s.bye()
})

test.after(() => setTimeout(() => process.exit(), 50))
