// Hardening tests for electron/cast.js and electron/lan.js (offline/mock only, no real TV).
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import * as cast from '../electron/cast.js'
import * as lan from '../electron/lan.js'
import { fakeTv } from '../scripts/fake-tv.mjs'

function mockReqRes(method = 'GET', writableLength = 0) {
  const req = new EventEmitter()
  req.method = method
  const res = new EventEmitter()
  res.useChunkedEncodingByDefault = true
  res.writableLength = writableLength
  res.destroyed = false
  res.writableEnded = false
  res.ended = false
  res.destroyedCount = 0
  res.writeHead = () => {}
  res.write = () => true
  res.end = () => { res.ended = true; res.writableEnded = true }
  res.destroy = () => { res.destroyed = true; res.destroyedCount++; res.emit('close') }
  return { req, res }
}

test('cast.start refuses invalid LAN port, destroys stalled TV socket, and ends recorder once on res close', async () => {
  const tv = await fakeTv({ readMs: 500 })
  const rec = {
    begun: [],
    ended: [],
    begin(id) { this.begun.push(id) },
    end(id) { this.ended.push(id) },
  }
  try {
    const list = await cast.find()
    const me = list.find((t) => t.id === tv.loc)
    assert.ok(me, `fake TV not discovered (got ${JSON.stringify(list)})`)

    await assert.rejects(cast.start(me.id, 0, rec), /LAN chưa sẵn sàng/)
    assert.equal(cast.casting(), null)

    const name = await cast.start(me.id, 47800, rec)
    assert.equal(name, tv.name)
    const tokenPath = new URL(tv.uri()).pathname.slice(4) // strip "/tv/"

    // 1. Stalled response (>32 MiB queued) must be destroyed (not merely ended) and end recorder once.
    const stalled = mockReqRes('GET', (32 << 20) + 1)
    assert.equal(cast.serve(tokenPath, stalled.req, stalled.res), true)
    const rid1 = rec.begun.at(-1)
    cast.data(rid1, Buffer.from('chunk'))
    assert.equal(stalled.res.destroyedCount, 1)
    assert.equal(stalled.res.ended, false)
    assert.equal(rec.ended.filter((id) => id === rid1).length, 1)

    // 2. When res emits 'close' without req closing, recorder.end fires exactly once.
    const dropped = mockReqRes('GET', 0)
    assert.equal(cast.serve(tokenPath, dropped.req, dropped.res), true)
    const rid2 = rec.begun.at(-1)
    dropped.res.emit('close')
    dropped.req.emit('close')
    assert.equal(rec.ended.filter((id) => id === rid2).length, 1)

    await cast.stop()
  } finally {
    tv.close()
  }
})

test('lan.stop clears listening port and addrs, and fallback returns actual bound port', async () => {
  const blocker = net.createServer()
  let blocked = false
  try {
    blocked = await new Promise((res) => {
      blocker.once('error', () => res(false))
      blocker.listen(lan.PORT, () => res(true))
    })
    const port = await lan.start(() => {}, () => false)
    try {
      assert.ok(port > 0)
      assert.equal(lan.listening(), port)
      if (blocked) assert.notEqual(port, lan.PORT, 'must return the fallback ephemeral port, not the occupied one')
    } finally {
      lan.stop()
    }
    assert.equal(lan.listening(), 0)
    assert.deepEqual(lan.addrs(), [])
  } finally {
    if (blocked) await new Promise((r) => blocker.close(r))
  }
})
