// Round 11 tests for src/tunnel.ts: unblock data() waiting on WINDOW when channel closes or close(id) runs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeTunnel } from '../src/tunnel.ts'

const MB = 1 << 20
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms))
const state = (p) => { const s = { done: false }; void p.then(() => (s.done = true)); return s }

function pair(onData, onClose = () => {}) {
  const mk = () => {
    const ls = {}
    return {
      readyState: 'open', bufferedAmount: 0, onmessage: null,
      addEventListener(t, f) { (ls[t] ??= []).push(f) },
      removeEventListener() {},
      emit(t) { for (const f of ls[t] ?? []) f() },
    }
  }
  const a = mk(), b = mk(), to = (ch) => (d) => ch.onmessage?.({ data: d.slice().buffer })
  a.send = to(b); b.send = to(a)
  return { a, b, tx: makeTunnel(a, { onData() {}, onClose() {} }), rx: makeTunnel(b, { onData, onClose }) }
}

test('data() paused on WINDOW resolves immediately when the channel closes', async () => {
  const held = []
  const { a, tx } = pair(() => new Promise((r) => held.push(r)))
  // Prime acked=true using a resolved write on conn 2:
  const { a: a2, tx: tx2 } = pair((id) => (id === 1 ? new Promise((r) => held.push(r)) : undefined))
  await tx2.data(2, new Uint8Array(MB))
  await tick()
  const blocked = state(tx2.data(1, new Uint8Array(20 * MB)))
  await tick()
  assert.equal(blocked.done, false, 'must wait while WINDOW is full')

  a2.readyState = 'closed'
  a2.emit('close')
  await tick()
  assert.equal(blocked.done, true, 'must unblock when channel closes')
  held.splice(0).forEach((r) => r())

  // Sending on an already-closed channel returns without hanging
  a.readyState = 'closed'
  await tx.data(9, new Uint8Array(MB))
})

test('close(id) unblocks data() paused on WINDOW for that connection while another keeps working', async () => {
  const held = []
  const closedIds = []
  const { tx } = pair(
    (id) => (id === 1 ? new Promise((r) => held.push(r)) : undefined),
    (id) => closedIds.push(id),
  )
  await tx.data(2, new Uint8Array(MB))
  await tick()
  const blocked = state(tx.data(1, new Uint8Array(20 * MB)))
  await tick()
  assert.equal(blocked.done, false)

  await tx.close(1)
  await tick()
  assert.equal(blocked.done, true, 'close(id) must unblock waiting data(id)')
  assert.ok(closedIds.includes(1), 'peer must receive T_CLOSE')

  // Another connection keeps working cleanly
  await tx.data(2, new Uint8Array(MB))
  held.splice(0).forEach((r) => r())
})
