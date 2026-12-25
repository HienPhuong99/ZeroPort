// Flow control in src/tunnel.ts: a sender waits for a slow reader, but never for a peer that does not send ACKs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeTunnel } from '../src/tunnel.ts'

const MB = 1 << 20, tick = () => new Promise((r) => setTimeout(r, 20))
function pair(onData) {
  const mk = () => ({ readyState: 'open', bufferedAmount: 0, onmessage: null })
  const a = mk(), b = mk(), to = (ch) => (d) => ch.onmessage?.({ data: d.slice().buffer })
  a.send = to(b); b.send = to(a)
  return { a, tx: makeTunnel(a, { onData() {}, onClose() {} }), rx: makeTunnel(b, { onData, onClose() {} }) }
}
const state = (p) => { const s = { done: false }; void p.then(() => (s.done = true)); return s }

test('data() waits while the far program is not reading, and other connections keep going', async () => {
  const held = []
  let slow = true
  const { tx } = pair((id) => (id === 1 && slow ? new Promise((r) => held.push(r)) : undefined))
  await tx.data(2, new Uint8Array(MB)) // the peer has sent an ACK once
  await tick()
  const s = state(tx.data(1, new Uint8Array(20 * MB)))
  await tick()
  assert.equal(s.done, false)
  await tx.data(2, new Uint8Array(20 * MB)) // not blocked by connection 1
  slow = false
  held.splice(0).forEach((r) => r())
  await tick()
  assert.equal(s.done, true)
})

test('ACKs come in lumps, not one per frame', async () => {
  const { a, tx } = pair(() => {})
  let acks = 0
  const deliver = a.onmessage
  a.onmessage = (e) => { acks++; deliver(e) }
  await tx.data(1, new Uint8Array(4 * MB)) // 256 DATA frames
  await tick()
  assert.equal(acks, 8)
})

test('a failed write still counts as taken, so the sender is not stuck', async () => {
  const { tx } = pair(() => Promise.reject(new Error('gone')))
  for (let i = 0; i < 5; i++) await tx.data(1, new Uint8Array(10 * MB))
})

test('a peer up to v0.2.5 sends no ACK: data() does not wait for one', async () => {
  const { a, tx } = pair(() => {})
  a.send = () => {}
  for (let i = 0; i < 5; i++) await tx.data(1, new Uint8Array(10 * MB))
})
