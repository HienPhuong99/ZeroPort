// Backpressure and write-after-end safety tests for TCP forwarding in electron/system.js (loopback only).
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import net from 'node:net'

registerHooks({
  resolve: (s, c, next) => (s === 'electron' ? { url: 'data:text/javascript,export const BrowserWindow = null, screen = null', shortCircuit: true } : next(s, c)),
})
const sys = await import('../electron/system.js')

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

async function freePort() {
  const srv = net.createServer()
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const port = srv.address().port
  await new Promise((r) => srv.close(r))
  return port
}

test('tcpHostSend destroys stalled loopback consumer past TCP_MAX_BUF and ignores late writes', async () => {
  const serverSockets = []
  const srv = net.createServer((sock) => {
    serverSockets.push(sock)
    sock.pause() // stall reading so outbound write buffer backs up
    sock.on('error', () => {})
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const port = srv.address().port
  let closed = false
  try {
    sys.tcpHostOpen('s-host', 1, port, (kind, id) => {
      if (kind === 'close' && id === 1) closed = true
    })
    for (let i = 0; i < 40 && !serverSockets.length; i++) await wait(10)
    assert.equal(serverSockets.length, 1)

    const chunk = Buffer.alloc(1 << 20, 0x41) // 1 MiB
    let sent = 0
    for (; sent < 40 && !closed; sent++) {
      sys.tcpHostSend('s-host', 1, chunk)
      await wait(5)
    }
    assert.equal(closed, true, 'stalled host tunnel socket should have been destroyed')
    assert.ok(sent <= 28, `expected drop shortly after ${sys.TCP_MAX_BUF} bytes, sent ${sent} MiB`)

    // Late writes/drop after close must not throw.
    assert.doesNotThrow(() => sys.tcpHostSend('s-host', 1, Buffer.from('late')))
    assert.doesNotThrow(() => sys.tcpHostDrop('s-host', 1))
  } finally {
    sys.tcpCloseAll('s-host')
    serverSockets.forEach((s) => s.destroy())
    await new Promise((r) => srv.close(r))
  }
})

test('tcpCtlSend destroys stalled loopback consumer past TCP_MAX_BUF', async () => {
  const localPort = await freePort()
  const events = []
  let openId = 0
  let closed = false
  const cli = { sock: null }
  try {
    await sys.tcpListen('s-ctl', localPort, 9090, (kind, id) => {
      events.push([kind, id])
      if (kind === 'open') openId = id
      if (kind === 'close' && id === openId) closed = true
    })
    cli.sock = net.createConnection({ host: '127.0.0.1', port: localPort })
    cli.sock.pause()
    cli.sock.on('error', () => {})
    for (let i = 0; i < 40 && !openId; i++) await wait(10)
    assert.ok(openId > 0)

    const chunk = Buffer.alloc(1 << 20, 0x42)
    let sent = 0
    for (; sent < 40 && !closed; sent++) {
      sys.tcpCtlSend('s-ctl', openId, chunk)
      await wait(5)
    }
    assert.equal(closed, true, 'stalled controller tunnel socket should have been destroyed')
    assert.ok(sent <= 28, `expected drop shortly after ${sys.TCP_MAX_BUF} bytes, sent ${sent} MiB`)

    assert.doesNotThrow(() => sys.tcpCtlSend('s-ctl', openId, Buffer.from('late')))
    assert.doesNotThrow(() => sys.tcpCtlDrop('s-ctl', openId))
  } finally {
    cli.sock?.destroy()
    sys.tcpCloseAll('s-ctl')
  }
})
