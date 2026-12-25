// Round 16 tests for electron/system.js: annotate() loadURL race/clear sequencing and tcpListen post-listen error handler.
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import realNet from 'node:net'

const defer = () => {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const wins = []
const servers = []

globalThis.__zpSysR16Mock = {
  net: {
    ...realNet,
    createServer: (...args) => {
      const srv = realNet.createServer(...args)
      servers.push(srv)
      return srv
    },
  },
  electron: {
    screen: { getAllDisplays: () => [] },
    BrowserWindow: class {
      constructor() {
        this.destroyed = false
        this.shown = false
        this.bounds = null
        this.execLog = []
        this.load = defer()
        this.webContents = {
          executeJavaScript: async (code) => { this.execLog.push(code) },
        }
        wins.push(this)
      }
      setIgnoreMouseEvents() {}
      setAlwaysOnTop() {}
      setVisibleOnAllWorkspaces() {}
      loadURL() { return this.load.promise }
      showInactive() { this.shown = true }
      setBounds(b) { this.bounds = b }
      isDestroyed() { return this.destroyed }
      destroy() { this.destroyed = true }
    },
  },
}

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'electron') {
      return { url: 'data:text/javascript,const e=globalThis.__zpSysR16Mock.electron;export const {BrowserWindow,screen}=e', shortCircuit: true }
    }
    if (specifier === 'node:net') {
      return { url: 'data:text/javascript,export default globalThis.__zpSysR16Mock.net', shortCircuit: true }
    }
    return next(specifier, context)
  },
})

const sys = await import('../electron/system.js')
const bounds = { x: 0, y: 0, width: 800, height: 600 }
const stroke = { pts: [[0.1, 0.1], [0.5, 0.5]], color: '#ef4444' }

test('annotate() closing mid-loadURL does not reject or show destroyed/replaced window', async () => {
  wins.length = 0
  try {
    const p1 = sys.annotate(stroke, bounds)
    assert.equal(wins.length, 1)
    const w1 = wins[0]

    // Close while loadURL is still pending, then open a new window before w1's loadURL settles
    await sys.annotate({ close: true }, bounds)
    assert.equal(w1.destroyed, true)

    const p2 = sys.annotate(stroke, bounds)
    assert.equal(wins.length, 2)
    const w2 = wins[1]

    w1.load.reject(new Error('ERR_ABORTED'))
    w2.load.resolve()
    await Promise.all([p1, p2])

    assert.equal(w1.shown, false)
    assert.equal(w2.shown, true)
    assert.equal(w2.execLog.length, 1)
    assert.match(w2.execLog[0], /^window\.draw\(/)
  } finally {
    await sys.annotate({ close: true }, bounds)
  }
})

test('annotate({ clear: true }) waits for pending loadURL before calling window.clr', async () => {
  wins.length = 0
  try {
    const pDraw = sys.annotate(stroke, bounds)
    const w = wins[0]
    let clearFinished = false
    const pClear = sys.annotate({ clear: true }, bounds).then(() => { clearFinished = true })

    await new Promise((r) => setTimeout(r, 15))
    assert.equal(clearFinished, false)
    assert.equal(w.execLog.length, 0)

    w.load.resolve()
    await Promise.all([pDraw, pClear])
    assert.equal(clearFinished, true)
    assert.ok(w.execLog.some((c) => c === 'window.clr?.()'))
  } finally {
    await sys.annotate({ close: true }, bounds)
  }
})

test('tcpListen attaches a post-listen error listener so server errors do not throw uncaught', async () => {
  servers.length = 0
  // Pick an ephemeral free port first
  const probe = realNet.createServer()
  await new Promise((r) => probe.listen(0, '127.0.0.1', r))
  const port = probe.address().port
  await new Promise((r) => probe.close(r))

  const sid = 'r16-test'
  try {
    await sys.tcpListen(sid, port, 22, () => {})
    assert.equal(servers.length, 1)
    assert.ok(servers[0].listenerCount('error') >= 1, 'server must have an error listener after listen')
    assert.doesNotThrow(() => servers[0].emit('error', new Error('EMFILE')))
  } finally {
    sys.tcpCloseAll(sid)
  }
})
