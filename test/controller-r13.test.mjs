// Round 13 tests for src/controller.ts: ctl.onclose immediate reconnect, missing SDP fingerprint, closed ctl during authMac.
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'vite'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const FP = (n) => `a=fingerprint:sha-256 ${Array(32).fill(n).join(':')}\r\n`

let msgHandler = () => {}
const sentEnvs = []
const pcs = []

class FakeChannel {
  constructor(label) {
    this.label = label
    this.readyState = 'open'
    this.sent = []
    this.onmessage = null
    this.onclose = null
  }
  send(d) {
    if (this.readyState !== 'open') throw new Error('channel not open')
    this.sent.push(JSON.parse(d))
  }
}

class FakePC {
  constructor() {
    this.connectionState = 'connected'
    this.remoteDescription = null
    this.localDescription = null
    this.closed = false
    this.channels = {}
    this.onicecandidate = null
    this.ontrack = null
    this.ondatachannel = null
    this.onconnectionstatechange = null
    pcs.push(this)
  }
  getTransceivers() { return [] }
  async setRemoteDescription(d) { this.remoteDescription = d }
  async createAnswer() { return { type: 'answer', sdp: FP('bb') } }
  async setLocalDescription(d) { this.localDescription = d }
  async addIceCandidate() {}
  close() { this.closed = true; this.connectionState = 'closed' }
  openChannel(label) {
    const ch = new FakeChannel(label)
    this.channels[label] = ch
    this.ondatachannel?.({ channel: ch })
    return ch
  }
}

globalThis.__zpCtrlR13Signal = {
  link: () => ({
    lan() {},
    onPresence: () => () => {},
    send: async (env) => { sentEnvs.push(env) },
    onMsg: (fn) => {
      msgHandler = fn
      return () => { if (msgHandler === fn) msgHandler = () => {} }
    },
  }),
}
globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }
globalThis.addEventListener = () => {}
globalThis.removeEventListener = () => {}
globalThis.MediaStream = class { constructor() { this.tracks = [] } addTrack(t) { this.tracks.push(t) } }
globalThis.RTCPeerConnection = FakePC
globalThis.RTCRtpReceiver = { getCapabilities: () => null }
globalThis.location = { origin: 'http://localhost', pathname: '/', search: '', hash: '' }

const out = await build({
  configFile: false, logLevel: 'silent',
  plugins: [{
    name: 'mock-signal-r13', enforce: 'pre',
    resolveId: (id) => (id === './signal' ? '\0signal' : null),
    load: (id) => (id === '\0signal' ? 'export const { link } = globalThis.__zpCtrlR13Signal;' : null),
  }],
  build: { write: false, lib: { entry: 'src/controller.ts', formats: ['es'] } },
})
const { connect } = await import('data:text/javascript;base64,' + Buffer.from(out[0].output[0].code).toString('base64'))
const proto = await import('../src/proto.ts')

const makeHost = async () => ({
  hostId: 'h1', devId: 'd1', name: 'Host', added: 0,
  keys: await proto.deriveKeys(proto.b64(proto.rand(32)), 'h1'),
})

async function completeAuth(host, pc, sid, { otp = false } = {}) {
  const ctl = pc.openChannel('ctl')
  const nh = proto.rand(32)
  ctl.onmessage({ data: JSON.stringify({ t: 'chal', nh: proto.b64(nh) }) })
  await sleep(20)
  const authMsg = ctl.sent.find((m) => m.t === 'auth')
  assert.ok(authMsg, 'controller must send auth')
  const nc = proto.unb64(authMsg.nc)
  const mac = await proto.authMac(host.keys.auth, 'h2c', nc, nh, proto.fingerprint(FP('aa')), proto.fingerprint(FP('bb')), sid)
  ctl.onmessage({ data: JSON.stringify({ t: 'ok', mac, ...(otp ? { otp: 1 } : {}) }) })
  await sleep(20)
  return ctl
}

test('ctl.onclose reconnects immediately only when authed or awaiting OTP reply (not during idle 2FA prompt)', async () => {
  sentEnvs.length = 0
  pcs.length = 0
  const host = await makeHost()
  const states = []
  const r = connect(host, { state: (s) => states.push(s), stream() {}, ctl() {}, file() {} })
  try {
    // Case 1: in 2FA prompt BEFORE submitting any code (v0.2.5 second-window case) -> must NOT re-dial immediately
    await sleep(20)
    const hello1 = await proto.open(host.keys.sig, host.hostId, sentEnvs[0])
    msgHandler(await proto.seal(host.keys.sig, host.hostId, host.devId, 'c', 'offer', { sid: hello1.sid, sdp: FP('aa'), ice: [] }))
    await sleep(20)
    const ctl1 = await completeAuth(host, pcs[0], hello1.sid, { otp: true })
    assert.equal(states.at(-1), 'otp')
    const hellosBeforeIdleClose = sentEnvs.filter((e) => e.t === 'hello').length
    ctl1.readyState = 'closed'
    ctl1.onclose()
    await sleep(25)
    assert.equal(sentEnvs.filter((e) => e.t === 'hello').length, hellosBeforeIdleClose, 'idle 2FA prompt close must NOT immediately re-dial')

    // Case 2: after submitting a 2FA code (5x wrong code host close) -> MUST reconnect immediately
    ctl1.readyState = 'open'
    r.otp('000000')
    ctl1.readyState = 'closed'
    ctl1.onclose()
    await sleep(25)
    assert.equal(states.at(-1), 'offline')
    const hellosAfterOtp = sentEnvs.filter((e) => e.t === 'hello')
    assert.equal(hellosAfterOtp.length, hellosBeforeIdleClose + 1, 'must immediately re-dial when awaiting OTP reply')
    const hello2 = await proto.open(host.keys.sig, host.hostId, hellosAfterOtp.at(-1))
    assert.notEqual(hello2.sid, hello1.sid)

    // Case 3: fully authenticated session closed by host -> MUST reconnect immediately
    msgHandler(await proto.seal(host.keys.sig, host.hostId, host.devId, 'c', 'offer', { sid: hello2.sid, sdp: FP('aa'), ice: [] }))
    await sleep(20)
    const ctl2 = await completeAuth(host, pcs[1], hello2.sid, { otp: false })
    assert.equal(states.at(-1), 'connected')
    const hellosBeforeAuthedClose = sentEnvs.filter((e) => e.t === 'hello').length
    ctl2.readyState = 'closed'
    ctl2.onclose()
    await sleep(25)
    const hellosAfterAuthed = sentEnvs.filter((e) => e.t === 'hello')
    assert.equal(hellosAfterAuthed.length, hellosBeforeAuthedClose + 1, 'must immediately re-dial when authed session closes')

    // Case 4: after local close(), late ctl.onclose() must NOT re-dial
    const hello3 = await proto.open(host.keys.sig, host.hostId, hellosAfterAuthed.at(-1))
    msgHandler(await proto.seal(host.keys.sig, host.hostId, host.devId, 'c', 'offer', { sid: hello3.sid, sdp: FP('aa'), ice: [] }))
    await sleep(20)
    const ctl3 = await completeAuth(host, pcs[2], hello3.sid, { otp: false })
    const afterCloseHellos = sentEnvs.filter((e) => e.t === 'hello').length
    r.close()
    ctl3.readyState = 'closed'
    ctl3.onclose()
    await sleep(20)
    assert.equal(sentEnvs.filter((e) => e.t === 'hello').length, afterCloseHellos)
    assert.equal(states.at(-1), 'closed')
  } finally {
    r.close()
  }
})

test('missing SHA-256 fingerprint in offer SDP during chal closes cleanly instead of hanging', async () => {
  sentEnvs.length = 0
  pcs.length = 0
  const host = await makeHost()
  const states = []
  const r = connect(host, { state: (s) => states.push(s), stream() {}, ctl() {}, file() {} })
  try {
    await sleep(20)
    const hello = await proto.open(host.keys.sig, host.hostId, sentEnvs[0])
    msgHandler(await proto.seal(host.keys.sig, host.hostId, host.devId, 'c', 'offer', { sid: hello.sid, sdp: 'v=0\r\n', ice: [] }))
    await sleep(20)
    const ctl = pcs[0].openChannel('ctl')
    ctl.onmessage({ data: JSON.stringify({ t: 'chal', nh: proto.b64(proto.rand(32)) }) })
    await sleep(20)
    assert.equal(states.at(-1), 'closed')
    assert.equal(pcs[0].closed, true)
  } finally {
    r.close()
  }
})

test('ctl closing while authMac is awaiting does not throw', async () => {
  sentEnvs.length = 0
  pcs.length = 0
  const host = await makeHost()
  const states = []
  const r = connect(host, { state: (s) => states.push(s), stream() {}, ctl() {}, file() {} })
  try {
    await sleep(20)
    const hello = await proto.open(host.keys.sig, host.hostId, sentEnvs[0])
    msgHandler(await proto.seal(host.keys.sig, host.hostId, host.devId, 'c', 'offer', { sid: hello.sid, sdp: FP('aa'), ice: [] }))
    await sleep(20)
    const ctl = pcs[0].openChannel('ctl')
    ctl.onmessage({ data: JSON.stringify({ t: 'chal', nh: proto.b64(proto.rand(32)) }) })
    ctl.readyState = 'closed' // closes while authMac promise is in flight
    await sleep(30)
    assert.equal(ctl.sent.length, 0, 'must not send auth on closed channel')
  } finally {
    r.close()
  }
})

test('a 2FA prompt whose session has ended asks again at once and says why', async () => {
  const last = (t) => sentEnvs.filter((e) => e.t === t).at(-1)
  sentEnvs.length = 0
  pcs.length = 0
  const host = await makeHost()
  const states = []
  const r = connect(host, { state: (...s) => states.push(s), stream() {}, ctl() {}, file() {} })
  const prompt = async () => {
    await sleep(20)
    const { sid } = await proto.open(host.keys.sig, host.hostId, last('hello'))
    msgHandler(await proto.seal(host.keys.sig, host.hostId, host.devId, 'c', 'offer', { sid, sdp: FP('aa'), ice: [] }))
    await sleep(20)
    return completeAuth(host, pcs.at(-1), sid, { otp: true })
  }
  try {
    let ctl = await prompt()
    assert.deepEqual(states.at(-1), ['otp', undefined])
    ctl.readyState = 'closed'
    ctl.onclose() // the prompt was left open too long: nothing happens until the user sends a code
    assert.equal(states.at(-1)[0], 'otp')
    r.otp('123456')
    assert.equal(states.at(-1)[0], 'offline', 'a code sent on a dead session must not be dropped silently')
    ctl = await prompt()
    assert.match(states.at(-1)[1], /đóng lượt nhập trước/)
    r.otp('000000')
    ctl.readyState = 'closed'
    ctl.onclose() // fifth wrong code
    await prompt()
    assert.match(states.at(-1)[1], /đóng lượt nhập trước/)
  } finally {
    r.close()
  }
})

test('a browser without WebRTC is told so, instead of trying for ever', async () => {
  sentEnvs.length = 0
  const states = [], PC = globalThis.RTCPeerConnection
  let r
  delete globalThis.RTCPeerConnection
  try {
    r = connect(await makeHost(), { state: (...s) => states.push(s), stream() {}, ctl() {}, file() {} })
    await sleep(20)
    assert.equal(states.length, 1)
    assert.equal(states[0][0], 'rejected')
    assert.match(states[0][1], /WebRTC/)
    assert.equal(sentEnvs.filter((e) => e.t === 'hello').length, 0)
  } finally { r?.close(); globalThis.RTCPeerConnection = PC }
})
