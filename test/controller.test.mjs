// src/controller.ts run bundled against in-memory signaling & WebRTC mocks (no network, no Supabase).
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'vite'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const FP = (n) => `a=fingerprint:sha-256 ${Array(32).fill(n).join(':')}\r\n`

// Deterministic fake signal + DOM + RTCPeerConnection installed before module import.
let msgHandler = () => {}
const sentEnvs = []
const docListeners = new Map()
const winListeners = new Map()
const pcs = []
const timers = []
let nextTimerId = 1

const fakeOrigSetTimeout = globalThis.setTimeout
const fakeOrigClearTimeout = globalThis.clearTimeout

function installTimers() {
  timers.length = 0
  globalThis.setTimeout = (fn, ms = 0, ...args) => {
    const entry = { id: nextTimerId++, fn, ms, args, cleared: false }
    if (ms >= 1000) {
      timers.push(entry)
      return entry.id
    }
    return fakeOrigSetTimeout(fn, ms, ...args)
  }
  globalThis.clearTimeout = (id) => {
    const t = timers.find((x) => x.id === id)
    if (t) t.cleared = true
    else fakeOrigClearTimeout(id)
  }
}

function restoreTimers() {
  globalThis.setTimeout = fakeOrigSetTimeout
  globalThis.clearTimeout = fakeOrigClearTimeout
}

class FakeChannel {
  constructor(label) {
    this.label = label
    this.readyState = 'open'
    this.sent = []
    this.onmessage = null
  }
  send(d) { this.sent.push(JSON.parse(d)) }
}

let answerDeferred = null
class FakePC {
  constructor() {
    this.connectionState = 'new'
    this.remoteDescription = null
    this.localDescription = null
    this.closed = false
    this.addedIce = []
    this.channels = {}
    this.onicecandidate = null
    this.ontrack = null
    this.ondatachannel = null
    this.onconnectionstatechange = null
    pcs.push(this)
  }
  getTransceivers() { return [] }
  async setRemoteDescription(d) { this.remoteDescription = d }
  async createAnswer() {
    if (answerDeferred) {
      const p = answerDeferred.promise
      answerDeferred = null
      await p
    }
    return { type: 'answer', sdp: FP('bb') }
  }
  async setLocalDescription(d) { this.localDescription = d }
  async addIceCandidate(c) { this.addedIce.push(c) }
  close() { this.closed = true; this.connectionState = 'closed' }
  openChannel(label) {
    const ch = new FakeChannel(label)
    this.channels[label] = ch
    this.ondatachannel?.({ channel: ch })
    return ch
  }
}

let presence = () => {}
globalThis.__zpCtrlSignal = {
  link: () => ({
    lan() {},
    online: false,
    onPresence: (fn) => { presence = fn; fn(false); return () => { presence = () => {} } },
    send: async (env) => { sentEnvs.push(env) },
    onMsg: (fn) => {
      msgHandler = fn
      return () => { if (msgHandler === fn) msgHandler = () => {} }
    },
  }),
}

globalThis.document = {
  visibilityState: 'visible',
  addEventListener: (t, fn) => docListeners.set(t, fn),
  removeEventListener: (t) => docListeners.delete(t),
}
globalThis.addEventListener = (t, fn) => winListeners.set(t, fn)
globalThis.removeEventListener = (t) => winListeners.delete(t)
globalThis.MediaStream = class { constructor() { this.tracks = [] } addTrack(t) { this.tracks.push(t) } }
globalThis.RTCPeerConnection = FakePC
globalThis.RTCRtpReceiver = { getCapabilities: () => null }

globalThis.location = { origin: 'http://localhost', pathname: '/', search: '', hash: '' }
const out = await build({
  configFile: false,
  logLevel: 'silent',
  plugins: [{
    name: 'mock-signal',
    enforce: 'pre',
    resolveId: (id) => (id === './signal' ? '\0signal' : null),
    load: (id) => (id === '\0signal' ? 'export const { link } = globalThis.__zpCtrlSignal;' : null),
  }],
  build: {
    write: false,
    lib: { entry: 'src/controller.ts', formats: ['es'] },
  },
})
const { connect } = await import('data:text/javascript;base64,' + Buffer.from(out[0].output[0].code).toString('base64'))
const proto = await import('../src/proto.ts')

const makeHost = async () => ({
  hostId: 'h1',
  devId: 'd1',
  name: 'Host',
  added: 0,
  keys: await proto.deriveKeys(proto.b64(proto.rand(32)), 'h1'),
})

test('stale answer and late ICE candidates after dial() never leak into the new session sid', async () => {
  sentEnvs.length = 0
  pcs.length = 0
  installTimers()
  try {
    const host = await makeHost()
    const states = []
    const r = connect(host, {
      state: (s) => states.push(s),
      stream() {},
      ctl() {},
      file() {},
    })

    await sleep(20)
    assert.equal(sentEnvs.length, 1)
    const hello1 = await proto.open(host.keys.sig, host.hostId, sentEnvs[0])
    const sid1 = hello1.sid

    // Pause createAnswer for session 1.
    let releaseAnswer
    answerDeferred = { promise: new Promise((res) => { releaseAnswer = res }) }
    const offer1 = await proto.seal(host.keys.sig, host.hostId, host.devId, 'c', 'offer', {
      sid: sid1,
      sdp: FP('aa'),
      ice: [],
    })
    msgHandler(offer1)
    await sleep(20)
    const pc1 = pcs[0]
    assert.ok(pc1)

    // Retry fires -> starts session 2 with sid2 while session 1's createAnswer is still suspended.
    const retryTimer = timers.find((t) => !t.cleared && t.ms >= 4000)
    assert.ok(retryTimer)
    retryTimer.fn()
    await sleep(20)
    assert.equal(states.at(-1), 'offline') // retry must NOT immediately overwrite 'offline' with 'connecting'
    const hello2 = await proto.open(host.keys.sig, host.hostId, sentEnvs.at(-1))
    assert.notEqual(hello2.sid, sid1)

    // Resolve old session 1 createAnswer and fire late ICE candidate on pc1.
    const beforeCount = sentEnvs.length
    releaseAnswer()
    await sleep(20)
    pc1.onicecandidate?.({ candidate: { toJSON: () => ({ candidate: 'stale' }) } })
    await sleep(20)

    assert.equal(pc1.closed, true)
    assert.equal(sentEnvs.length, beforeCount, 'stale session must not send answer or ICE for new sid')
    r.close()
  } finally {
    restoreTimers()
  }
})

test('malformed chal base64 closes the session cleanly instead of hanging', async () => {
  sentEnvs.length = 0
  pcs.length = 0
  installTimers()
  try {
    const host = await makeHost()
    const states = []
    connect(host, {
      state: (s) => states.push(s),
      stream() {},
      ctl() {},
      file() {},
    })
    await sleep(20)
    const helloEnv = sentEnvs.find((e) => e.t === 'hello')
    assert.ok(helloEnv)
    const hello = await proto.open(host.keys.sig, host.hostId, helloEnv)
    assert.ok(hello)
    msgHandler(await proto.seal(host.keys.sig, host.hostId, host.devId, 'c', 'offer', {
      sid: hello.sid,
      sdp: FP('aa'),
      ice: [],
    }))
    await sleep(20)
    const ctl = pcs[0].openChannel('ctl')
    ctl.onmessage({ data: JSON.stringify({ t: 'chal', nh: '%%%NOT-BASE64%%%' }) })
    await sleep(20)
    assert.equal(states.at(-1), 'closed')
    assert.equal(pcs[0].closed, true)
  } finally {
    restoreTimers()
  }
})

test('disconnected state triggers reconnect after grace timeout, cancelled if connected returns', async () => {
  sentEnvs.length = 0
  pcs.length = 0
  installTimers()
  try {
    const host = await makeHost()
    const states = []
    const r = connect(host, {
      state: (s) => states.push(s),
      stream() {},
      ctl() {},
      file() {},
    })
    await sleep(20)
    const hello = await proto.open(host.keys.sig, host.hostId, sentEnvs[0])
    msgHandler(await proto.seal(host.keys.sig, host.hostId, host.devId, 'c', 'offer', {
      sid: hello.sid,
      sdp: FP('aa'),
      ice: [],
    }))
    await sleep(20)
    const pc = pcs[0]

    // Transient disconnect cancelled by connected.
    pc.connectionState = 'disconnected'
    pc.onconnectionstatechange()
    const firstDisc = timers.find((t) => !t.cleared && t.ms === 15_000)
    assert.ok(firstDisc)
    pc.connectionState = 'connected'
    pc.onconnectionstatechange()
    assert.equal(firstDisc.cleared, true)

    // Persistent disconnect fires reconnect with 'offline'.
    pc.connectionState = 'disconnected'
    pc.onconnectionstatechange()
    const secondDisc = timers.filter((t) => !t.cleared && t.ms === 15_000).at(-1)
    assert.ok(secondDisc)
    const before = sentEnvs.length
    secondDisc.fn()
    await sleep(20)
    assert.equal(states.at(-1), 'offline')
    assert.ok(sentEnvs.length > before)
    r.close()
  } finally {
    restoreTimers()
  }
})

test('the host coming online while nobody answers: hello again at once, but never over a working connection', async () => {
  sentEnvs.length = 0
  pcs.length = 0
  installTimers()
  try {
    const host = await makeHost()
    const r = connect(host, { state() {}, stream() {}, ctl() {}, file() {} })
    const hellos = async () => { await sleep(20); return sentEnvs.filter((e) => e.t === 'hello').length }
    assert.equal(await hellos(), 1)
    presence(true)
    assert.equal(await hellos(), 2)
    presence(true) // no change
    assert.equal(await hellos(), 2)

    const { sid } = await proto.open(host.keys.sig, 'h1', sentEnvs.at(-1))
    await msgHandler(await proto.seal(host.keys.sig, 'h1', 'd1', 'c', 'offer', { sid, sdp: FP('aa'), ice: [] }))
    await sleep(20)
    assert.equal(pcs.length, 1)
    presence(false); presence(true) // signaling blinked, the connection itself is fine
    assert.equal(await hellos(), 2)
    pcs[0].connectionState = 'disconnected' // the host restarted
    presence(false); presence(true)
    assert.equal(await hellos(), 3)

    r.close()
    presence(false); presence(true)
    assert.equal(await hellos(), 3)
  } finally {
    restoreTimers()
  }
})

test('a wrong clock on either side: calls again at once with the host time, but does not spin when that is refused too', async () => {
  sentEnvs.length = 0; pcs.length = 0
  installTimers()
  try {
    const host = await makeHost()
    const r = connect(host, { state() {}, stream() {}, ctl() {}, file() {} })
    const last = async () => { await sleep(20); const h = sentEnvs.filter((e) => e.t === 'hello'); return { n: h.length, ...(await proto.open(host.keys.sig, 'h1', h.at(-1))) } }
    const bye = async (body) => msgHandler(await proto.seal(host.keys.sig, 'h1', 'd1', 'c', 'bye', body))
    const now = Date.now() + 7 * 3600_000 // the host's clock
    let h = await last()
    await bye({ sid: 'other', now })
    await bye({ sid: h.sid }) // no time in it
    assert.equal((await last()).n, 1)
    await bye({ sid: h.sid, now })
    h = await last()
    assert.equal(h.n, 2)
    assert.ok(Math.abs(h.ts - now) < 5000)
    await bye({ sid: h.sid, now })
    assert.equal((await last()).n, 2)
    r.close()
  } finally {
    restoreTimers()
  }
})
