// Round 12 tests for src/files.ts: final progress after sink.close(), closed/buffered header checks.
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeTransfer } from '../src/files.ts'

function mockPair() {
  const mk = () => {
    const ls = {}
    return {
      readyState: 'open', bufferedAmount: 0, bufferedAmountLowThreshold: 0, binaryType: 'arraybuffer', onmessage: null,
      send: () => {},
      addEventListener(t, f) { (ls[t] ??= []).push(f) },
      removeEventListener(t, f) { const l = ls[t]; if (!l) return; const i = l.indexOf(f); if (i >= 0) l.splice(i, 1) },
      emit(t) { for (const f of [...(ls[t] ?? [])]) f() },
    }
  }
  const a = mk(), b = mk()
  a.send = (d) => queueMicrotask(() => b.onmessage?.({ data: d }))
  b.send = (d) => queueMicrotask(() => a.onmessage?.({ data: d }))
  return [a, b]
}

test('final down progress is only emitted after sink.close() succeeds (multi-byte and 0-byte)', async () => {
  const [txCh, rxCh] = mockPair()
  const events = []
  const failures = []
  let failClose = true
  let onOkDone
  const okDone = new Promise((r) => { onOkDone = r })

  makeTransfer(
    rxCh,
    async (name) => ({
      write: async () => {},
      close: async (ok) => {
        if (ok && failClose) throw new Error('flush failed')
        if (ok && name === 'good.bin') onOkDone()
      },
    }),
    (dir, name, done, size) => events.push({ dir, name, done, size }),
    (name, err) => failures.push([name, err?.message]),
  )

  // Multi-byte file whose close(true) rejects
  txCh.send(JSON.stringify({ name: 'bad.bin', size: 4 }))
  txCh.send(new Uint8Array([1, 2, 3, 4]).buffer)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(events.some((e) => e.name === 'bad.bin' && e.done === 4 && e.size === 4), false, 'must not report completion when close rejects')
  assert.ok(failures.some(([n]) => n === 'bad.bin'))

  // 0-byte file whose close(true) rejects
  txCh.send(JSON.stringify({ name: 'empty-bad.bin', size: 0 }))
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(events.some((e) => e.name === 'empty-bad.bin' && e.done === 0 && e.size === 0), false, 'must not report completion for failed 0-byte close')
  assert.ok(failures.some(([n]) => n === 'empty-bad.bin'))

  // Subsequent good file succeeds and emits final progress
  failClose = false
  txCh.send(JSON.stringify({ name: 'good.bin', size: 2 }))
  txCh.send(new Uint8Array([9, 8]).buffer)
  await okDone
  await new Promise((r) => setTimeout(r, 10))
  assert.ok(events.some((e) => e.name === 'good.bin' && e.done === 2 && e.size === 2))
})

test('send() rejects immediately on a closed channel for 0-byte and non-empty files', async () => {
  const [txCh] = mockPair()
  let sentCount = 0
  txCh.readyState = 'closed'
  txCh.send = () => { sentCount++ }
  const tx = makeTransfer(txCh, async () => ({ write: async () => {}, close: async () => {} }), () => {})

  await assert.rejects(tx.send('empty.txt', 0, async () => new ArrayBuffer(0)), /channel closed/)
  await assert.rejects(tx.send('big.bin', 10, async () => new ArrayBuffer(10)), /channel closed/)
  assert.equal(sentCount, 0)
})

test('send() waits for bufferedamountlow before sending body chunks after header', async () => {
  const [txCh] = mockPair()
  const sent = []
  txCh.bufferedAmount = 16 << 20
  txCh.send = (d) => sent.push(d)
  const tx = makeTransfer(txCh, async () => ({ write: async () => {}, close: async () => {} }), () => {})

  const p = tx.send('queued.bin', 3, async () => new Uint8Array([1, 2, 3]).buffer)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(sent.length, 1, 'header is sent immediately to start transfer')
  assert.deepEqual(JSON.parse(sent[0]), { name: 'queued.bin', size: 3 })

  txCh.bufferedAmount = 0
  txCh.emit('bufferedamountlow')
  await p
  assert.equal(sent.length, 2)
})
