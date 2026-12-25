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

test('ctl.onclose reconnects immediately with a new sid, and does not re-dial after local close()', async () => {
  sentEnvs.length = 0
  pcs.length = 0
  const host = await makeHost()
  const states = []
  const r = connect(host, { state: (s) => states.push(s), stream() {}, ctl() {}, file() {} })
  await sleep(20)
  const hello1 = await proto.open(host.keys.sig, host.hostId, sentEnvs[0])
  msgHandler(await proto.seal(host.keys.sig, host.hostId, host.devId, 'c', 'offer', { sid: hello1.sid, sdp: FP('aa'), ice: [] }))
  await sleep(20)
  const ctl1 = pcs[0].openChannel('ctl')
  const beforeHellos = sentEnvs.filter((e) => e.t === 'hello').length

  // Host closes ctl channel (e.g. 5 wrong 2FA codes / revoked device)
  ctl1.readyState = 'closed'
  ctl1.onclose()
  await sleep(20)
  assert.equal(states.at(-1), 'offline')
  const hellos = sentEnvs.filter((e) => e.t === 'hello')
  assert.equal(hellos.length, beforeHellos + 1, 'must immediately re-dial a fresh hello')
  const hello2 = await proto.open(host.keys.sig, host.hostId, hellos.at(-1))
  assert.notEqual(hello2.sid, hello1.sid)

  // Open ctl2, close locally, then fire late ctl2.onclose() -> must NOT re-dial
  msgHandler(await proto.seal(host.keys.sig, host.hostId, host.devId, 'c', 'offer', { sid: hello2.sid, sdp: FP('aa'), ice: [] }))
  await sleep(20)
  const ctl2 = pcs[1].openChannel('ctl')
  const afterCloseHellos = sentEnvs.filter((e) => e.t === 'hello').length
  r.close()
  ctl2.readyState = 'closed'
  ctl2.onclose()
  await sleep(20)
  assert.equal(sentEnvs.filter((e) => e.t === 'hello').length, afterCloseHellos)
  assert.equal(states.at(-1), 'closed')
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
