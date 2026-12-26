// Unit tests for src/files.ts: chunked transfer round-trip and overflow protection.
import test from 'node:test'
import assert from 'node:assert/strict'
import { download, drained, makeTransfer, openSink } from '../src/files.ts'
import { makeTunnel } from '../src/tunnel.ts'

function mockPair() {
  const mk = () => ({ readyState: 'open', bufferedAmount: 0, bufferedAmountLowThreshold: 0, binaryType: 'arraybuffer', onmessage: null, send: () => {}, addEventListener: () => {} })
  const a = mk(), b = mk()
  a.send = (d) => queueMicrotask(() => b.onmessage?.({ data: d }))
  b.send = (d) => queueMicrotask(() => a.onmessage?.({ data: d }))
  return [a, b]
}

test('makeTransfer sends multi-chunk files intact', async () => {
  const [txCh, rxCh] = mockPair()
  const payload = new Uint8Array(40_000)
  for (let i = 0; i < payload.length; i++) payload[i] = i & 255
  let closedOk = null
  const chunks = []
  const done = new Promise((res) => {
    makeTransfer(rxCh, async () => ({
      write: async (c) => chunks.push(new Uint8Array(c)),
      close: async (ok) => { closedOk = ok; res() },
    }), () => {})
  })
  const tx = makeTransfer(txCh, async () => ({ write: async () => {}, close: async () => {} }), () => {})
  await tx.send('data.bin', payload.length, async (o, n) => payload.slice(o, o + n).buffer)
  await done
  assert.equal(closedOk, true)
  const out = Buffer.concat(chunks)
  assert.deepEqual(out, Buffer.from(payload))
})

test('makeTransfer aborts sink if receiver gets more bytes than header size', async () => {
  const [txCh, rxCh] = mockPair()
  let closedOk = null
  const done = new Promise((res) => {
    makeTransfer(rxCh, async () => ({
      write: async () => {},
      close: async (ok) => { closedOk = ok; res() },
    }), () => {})
  })
  txCh.send(JSON.stringify({ name: 'bad.bin', size: 4 }))
  txCh.send(new Uint8Array(10).buffer)
  await done
  assert.equal(closedOk, false)
})

test('makeTransfer discards a half-received file when the channel closes', async () => {
  const [txCh, rxCh] = mockPair()
  let onClose, closedOk = null
  rxCh.addEventListener = (type, fn) => { if (type === 'close') onClose = fn }
  const done = new Promise((res) => {
    makeTransfer(rxCh, async () => ({ write: async () => {}, close: async (ok) => { closedOk = ok; res() } }), () => {})
  })
  txCh.send(JSON.stringify({ name: 'half.bin', size: 100 }))
  txCh.send(new Uint8Array(10).buffer)
  await new Promise((r) => setTimeout(r, 10))
  onClose()
  await done
  assert.equal(closedOk, false)
})

test('drained does not wait on a channel that is already closed', async () => {
  const ch = { readyState: 'closed', bufferedAmount: 64 << 20, addEventListener() {}, removeEventListener() {} }
  assert.equal(await Promise.race([drained(ch).then(() => 'done'), new Promise((r) => setTimeout(r, 200, 'stuck'))]), 'done')
})

test('a broken header is not blamed on the previous file', async () => {
  const [txCh, rxCh] = mockPair()
  const name = await new Promise((res) => {
    makeTransfer(rxCh, async () => ({ write: async () => {}, close: async () => {} }), () => {}, res)
    txCh.send(JSON.stringify({ name: 'ok.mkv', size: 1 }))
    txCh.send(new Uint8Array(1).buffer)
    txCh.send('{not json')
  })
  assert.equal(name, '')
})

test('openSink and download stream through zpAndroid when present', async () => {
  const saved = new Map()
  let next = 1
  globalThis.zpAndroid = {
    saveOpen: (name, mime) => { const id = next++; saved.set(id, { name, mime, chunks: [], ok: null }); return id },
    saveWrite: (id, b64) => { saved.get(id).chunks.push(Buffer.from(b64, 'base64')); return true },
    saveClose: (id, ok) => { saved.get(id).ok = ok; return true },
  }
  try {
    const sink = await openSink('photo.png')
    await sink.write(new Uint8Array([1, 2, 3]).buffer)
    await sink.close(true)
    assert.equal(saved.get(1).name, 'photo.png')
    assert.equal(saved.get(1).ok, true)
    assert.deepEqual(Buffer.concat(saved.get(1).chunks), Buffer.from([1, 2, 3]))

    const big = new Uint8Array(70_000)
    big.fill(7)
    await download(new Blob([big], { type: 'video/webm;codecs=vp9,opus' }), 'shot.webm')
    assert.equal(saved.get(2).name, 'shot.webm')
    assert.equal(saved.get(2).mime, 'video/webm') // parameters stripped for MediaStore
    assert.equal(saved.get(2).ok, true)
    assert.deepEqual(Buffer.concat(saved.get(2).chunks), Buffer.from(big))
  } finally {
    delete globalThis.zpAndroid
  }
})

test('a file that cannot be read to its end is dropped and reported, and the next one still arrives', async () => {
  for (const read of [async (o, n) => new Uint8Array(o ? 5 : n), async (o, n) => { if (o) throw new Error('gone'); return new Uint8Array(n) }]) {
    const [txCh, rxCh] = mockPair()
    const closed = [], failed = []
    let done
    const both = new Promise((res) => { done = res })
    makeTransfer(rxCh, async (name) => ({ write: async () => {}, close: async (ok) => { closed.push([name, ok]); if (closed.length === 2) done() } }), () => {}, (name) => failed.push(name))
    const tx = makeTransfer(txCh, async () => {}, () => {})
    await assert.rejects(tx.send('cut.bin', 40_000, read))
    await new Promise((r) => setTimeout(r, 10))
    assert.deepEqual(closed, [['cut.bin', false]], 'dropped right away, not when the next file comes')
    await tx.send('next.bin', 3, async (o, n) => new Uint8Array(n))
    await both
    assert.deepEqual(closed[1], ['next.bin', true])
    assert.deepEqual(failed, ['cut.bin'])
  }
})

test('files and tunnels keep little queued on the channel: a burst overruns a new connection', async () => {
  const slow = () => { // sends 16 KB per turn, like a real channel reporting what is still queued
    const ls = new Set(), ch = { readyState: 'open', bufferedAmount: 0, bufferedAmountLowThreshold: 0, most: 0, sent: 0, removeEventListener: (_t, f) => ls.delete(f), addEventListener: (t, f) => { if (t === 'bufferedamountlow') ls.add(f) } }
    ch.send = (d) => { ch.bufferedAmount += d.byteLength ?? d.length; ch.sent += d.byteLength ?? 0; ch.most = Math.max(ch.most, ch.bufferedAmount) }
    const t = setInterval(() => { const was = ch.bufferedAmount; ch.bufferedAmount = Math.max(0, was - 16384); if (was > ch.bufferedAmountLowThreshold && ch.bufferedAmount <= ch.bufferedAmountLowThreshold) [...ls].forEach((f) => f()) }, 0)
    return Object.assign(ch, { stop: () => clearInterval(t) })
  }
  const a = slow(), b = slow(), size = 1 << 20
  await makeTransfer(a, async () => {}, () => {}).send('x', size, async (_o, n) => new ArrayBuffer(n))
  await makeTunnel(b, { onData() {}, onClose() {} }).data(1, new Uint8Array(size))
  a.stop(); b.stop()
  assert.equal(a.sent, size)
  assert.ok(b.sent >= size)
  assert.ok(a.most <= 100_000 && b.most <= 100_000, `queued ${a.most} and ${b.most} bytes`)
})

test('a file is read in large blocks and still sent in small messages', async () => {
  const [txCh, rxCh] = mockPair(), payload = Buffer.alloc(2_500_000, 'ZeroPort thử '), chunks = [], reads = []
  const done = new Promise((res) => makeTransfer(rxCh, async () => ({ write: async (c) => { chunks.push(Buffer.from(c)) }, close: async (ok) => res(ok) }), () => {}))
  await makeTransfer(txCh, async () => {}, () => {}).send('big.bin', payload.length, async (o, n) => { reads.push(n); return new Uint8Array(payload.subarray(o, o + n)) })
  assert.equal(await done, true)
  assert.ok(Buffer.concat(chunks).equals(payload))
  assert.ok(chunks.every((c) => c.length <= 16384))
  assert.ok(reads.length <= 4 && Math.max(...reads) <= 1 << 20, String(reads)) // the desktop app refuses more than 1 MB at once
})

test('a transfer is busy from the first byte to the last, in both directions, also when it fails', async () => {
  const [txCh, rxCh] = mockPair()
  let saved
  const done = new Promise((res) => (saved = res)), sink = { write: async () => {}, close: async () => saved() }
  const rx = makeTransfer(rxCh, async () => sink, () => { if (rx.busy()) seen = true }), tx = makeTransfer(txCh, async () => sink, () => {})
  let seen = false
  assert.deepEqual([tx.busy(), rx.busy()], [false, false])
  const sent = tx.send('a.bin', 40_000, async (o, n) => new Uint8Array(n))
  assert.equal(tx.busy(), true)
  await sent
  await done
  await new Promise((r) => setImmediate(r))
  assert.deepEqual([seen, tx.busy(), rx.busy()], [true, false, false])
  await assert.rejects(tx.send('b.bin', 10, async () => { throw new Error('gone') }))
  assert.equal(tx.busy(), false)
})

test('stop() ends the file being sent and the queued ones, drops the arriving one, and the next file arrives whole', async () => {
  const [aCh, bCh] = mockPair(), saved = [], failed = []
  const sink = (log) => async (name) => { let n = 0; return { write: async (c) => { n += c.byteLength }, close: async (ok) => log.push([name, ok, ok ? n : 0]) } }
  const a = makeTransfer(aCh, sink([]), () => {}), b = makeTransfer(bCh, sink(saved), () => {}, (name, e) => failed.push([name, e.message]))
  const settle = () => new Promise((r) => setTimeout(r, 30))
  let reads = 0
  const read = async (o, n) => { if (++reads === 2) a.stop(); return new Uint8Array(n) }
  const sends = [a.send('big', 5e6, read), a.send('queued', 10, read)]
  for (const s of sends) await assert.rejects(s, { stopped: true })
  await settle()
  assert.deepEqual([saved, failed, a.busy()], [[['big', false, 0]], [['big', 'bên gửi dừng giữa chừng']], false])

  let go
  const slow = a.send('late', 40_000, async (o, n) => { if (o) await new Promise((r) => { go = r }); return new Uint8Array(n) })
  await settle()
  b.stop(true) // the receiver's user; an older sender goes on
  await settle()
  assert.deepEqual([saved.at(-1), b.busy()], [['late', false, 0], false])
  go(); await slow
  await a.send('next', 40_000, async (o, n) => new Uint8Array(n))
  await settle()
  assert.deepEqual(saved.at(-1), ['next', true, 40_000])
  assert.equal(saved.length, 3)
})
