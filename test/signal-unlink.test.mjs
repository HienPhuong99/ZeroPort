// Round 10 tests for unlink() in src/signal.ts (fake Supabase client & EventSource).
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'vite'

const open = []
const removed = []
let channelSeq = 0
globalThis.EventSource = class {
  static OPEN = 1
  constructor(url) { this.url = url; this.readyState = 1; open.push(this) }
  close() { this.readyState = 2; const i = open.indexOf(this); if (i >= 0) open.splice(i, 1) }
}
globalThis.location = { protocol: 'file:' }
globalThis.__supa = {
  createClient: () => ({
    channel: (name) => {
      const ch = { id: ++channelSeq, name, on: () => ch, subscribe: () => ch, presenceState: () => ({}), send() {}, track() {} }
      return ch
    },
    removeChannel: (ch) => { removed.push(ch); return Promise.resolve('ok') },
  }),
}

const out = await build({
  configFile: false, logLevel: 'silent',
  plugins: [{
    name: 'fake-supabase', enforce: 'pre',
    resolveId: (id) => (id === '@supabase/supabase-js' ? '\0supa' : null),
    load: (id) => (id === '\0supa' ? 'export const { createClient } = globalThis.__supa' : null),
  }],
  build: { write: false, lib: { entry: 'src/signal.ts', formats: ['es'] } },
})
const { link, unlink } = await import('data:text/javascript;base64,' + Buffer.from([out].flat()[0].output[0].code).toString('base64'))

test('unlink closes LAN EventSources, removes Supabase channel, and lets link() recreate cleanly', () => {
  const l1 = link('host-r10')
  l1.lan('AAAAAAAAAAA', ['10.0.0.5:47800', '10.0.0.6:47800'])
  assert.equal(open.length, 2)
  const firstId = channelSeq

  unlink('host-r10')
  assert.equal(open.length, 0, 'all LAN EventSources must be closed')
  assert.equal(removed.length, 1, 'supa.removeChannel must be called once')
  assert.equal(removed[0].id, firstId)

  // Recreating creates a new link and new channel.
  const l2 = link('host-r10')
  assert.notEqual(l2, l1)
  assert.equal(channelSeq, firstId + 1)
  unlink('host-r10')
})

test('unlink does not tear down a host link (announced)', () => {
  const before = removed.length
  const h = link('self-host', { name: 'PC' })
  unlink('self-host')
  assert.equal(removed.length, before)
  assert.equal(link('self-host'), h)
  // Even if called as controller then promoted to host via announce:
  const c = link('promoted-host')
  link('promoted-host', { name: 'PC' })
  unlink('promoted-host')
  assert.equal(removed.length, before)
  assert.equal(link('promoted-host'), c)
})
