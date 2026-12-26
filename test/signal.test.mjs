// src/signal.ts bundled with a fake Supabase client and fake EventSource: which LAN streams it opens.
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'vite'

const open = []
globalThis.EventSource = class {
  static OPEN = 1
  static CLOSED = 2
  constructor(url) { this.url = url; this.readyState = 1; open.push(this) }
  close() { this.readyState = 2; open.splice(open.indexOf(this), 1) }
}
globalThis.location = { protocol: 'file:' }
const ch = { on: () => ch, subscribe: () => ch, presenceState: () => ({}), send() {}, track() {} }
globalThis.__supa = { createClient: () => ({ channel: () => ch }) }
const out = await build({
  configFile: false, logLevel: 'silent',
  plugins: [{
    name: 'fake-supabase', enforce: 'pre',
    resolveId: (id) => (id === '@supabase/supabase-js' ? '\0supa' : null),
    load: (id) => (id === '\0supa' ? 'export const { createClient } = globalThis.__supa' : null),
  }],
  build: { write: false, lib: { entry: 'src/signal.ts', formats: ['es'] } },
})
const { link } = await import('data:text/javascript;base64,' + Buffer.from([out].flat()[0].output[0].code).toString('base64'))

test('pairing again with the same host listens for the new device id', () => {
  const l = link('host')
  l.lan('AAAAAAAAAAA', ['10.0.0.2:47800'])
  l.lan('AAAAAAAAAAA', ['10.0.0.2:47800']) // unchanged: keeps the stream
  assert.deepEqual(open.map((s) => s.url), ['http://10.0.0.2:47800/m?d=AAAAAAAAAAA'])
  l.lan('BBBBBBBBBBB', ['10.0.0.2:47800']) // revoked and paired again: same address, new id
  assert.deepEqual(open.map((s) => s.url), ['http://10.0.0.2:47800/m?d=BBBBBBBBBBB'])
})

test('a stream the browser gave up on is opened again, unless it was replaced', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const l = link('host2'), mine = () => open.filter((s) => s.url.includes('10.0.0.3'))
  const giveUp = (s) => { s.close(); s.onerror() } // what a 404 does
  l.lan('AAAAAAAAAAA', ['10.0.0.3:47800'])
  assert.equal(l.online, true)
  giveUp(mine()[0])
  assert.deepEqual([l.online, mine().length], [false, 0])
  t.mock.timers.tick(10_000)
  mine()[0].onopen()
  assert.deepEqual([l.online, mine().length], [true, 1])
  giveUp(mine()[0])
  l.lan('BBBBBBBBBBB', ['10.0.0.3:47800']) // paired again while waiting
  t.mock.timers.tick(10_000)
  assert.deepEqual(mine().map((s) => s.url), ['http://10.0.0.3:47800/m?d=BBBBBBBBBBB'])
})

test('a hello nobody answered opens the stream anew: after a network change it can be dead and still say OPEN', async () => {
  const posts = [], real = globalThis.fetch
  globalThis.fetch = async (url, o) => (posts.push(JSON.parse(o.body).iv), new Response())
  try {
    const l = link('host3'), mine = () => open.filter((s) => s.url.includes('10.0.0.4')), hello = (iv) => l.send({ v: 1, to: 'h', d: 'AAAAAAAAAAA', t: 'hello', iv, ct: '' })
    l.lan('AAAAAAAAAAA', ['10.0.0.4:47800'])
    const first = mine()[0]
    hello('1')
    first.onmessage({ data: JSON.stringify({ v: 1, to: 'c', d: 'AAAAAAAAAAA', t: 'offer', iv: 'a', ct: '' }) })
    hello('2') // the last one was answered: same stream
    assert.deepEqual([mine().length, mine()[0] === first, posts], [1, true, ['1', '2']])
    hello('3') // nothing came for '2'
    assert.deepEqual([mine().length, mine()[0] === first, posts], [1, false, ['1', '2']])
    mine()[0].onopen()
    mine()[0].onopen() // the browser reconnected later: the old hello is not said again
    assert.deepEqual([l.online, posts], [true, ['1', '2', '3']])
  } finally { globalThis.fetch = real }
})
