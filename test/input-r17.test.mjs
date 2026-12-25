// Round 17 tests: macOS scroll modifier flags (electron/input.js) and oversized POST handling (electron/lan.js).
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import * as lan from '../electron/lan.js'

const macEvents = []
globalThis.__zpMockKoffiR17 = {
  struct: () => ({}),
  sizeof: () => 40,
  pointer: (x) => x,
  load: () => ({
    func: (sig) => {
      if (sig.includes('CGEventCreateMouseEvent')) return (_src, type, pos, button) => ({ kind: 'mouse', type, pos, button, flags: 0 })
      if (sig.includes('CGEventCreateKeyboardEvent')) return (_src, vk, down) => ({ kind: 'key', vk, down, flags: 0 })
      if (sig.includes('CGEventCreateScrollWheelEvent2')) return (_src, _u, _c, y, x) => ({ kind: 'scroll', x, y, flags: 0 })
      if (sig.includes('CGEventSetFlags')) return (ev, flags) => { ev.flags = flags }
      return () => {}
    },
  }),
}

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'koffi') return { url: 'data:text/javascript,export default globalThis.__zpMockKoffiR17', shortCircuit: true }
    return next(specifier, context)
  },
})

const { createMacInjector } = await import('../electron/input.js')

test('macOS injector applies active modifier flags to scroll wheel events', () => {
  macEvents.length = 0
  const mac = createMacInjector({ post: (ev) => macEvents.push(ev) })
  const rect = { x: 0, y: 0, width: 1000, height: 500 }

  mac({ t: 'k', c: 'MetaLeft', d: 1 }, rect)
  mac({ t: 'k', c: 'ShiftLeft', d: 1 }, rect)
  mac({ t: 'mw', dx: 0, dy: 100 }, rect)
  assert.equal(macEvents.at(-1).kind, 'scroll')
  assert.equal(macEvents.at(-1).flags, 0x100000 | 0x20000)

  mac({ t: 'k', c: 'MetaLeft', d: 0 }, rect)
  mac({ t: 'k', c: 'ShiftLeft', d: 0 }, rect)
  mac({ t: 'mw', dx: 0, dy: -50 }, rect)
  assert.equal(macEvents.at(-1).kind, 'scroll')
  assert.equal(macEvents.at(-1).flags, 0)
})

test('lan.js ignores oversized POST /m without crashing and keeps serving valid envelopes', async () => {
  const seen = []
  const port = await lan.start((env) => seen.push(env), () => false)
  try {
    const big = JSON.stringify({ v: 1, to: 'h', d: 'AAAAAAAAAAA', t: 'hello', iv: 'x', ct: 'A'.repeat(70_000) })
    await fetch(`http://127.0.0.1:${port}/m`, { method: 'POST', body: big }).catch(() => {})
    assert.equal(seen.length, 0)

    const okEnv = { v: 1, to: 'h', d: 'AAAAAAAAAAA', t: 'hello', iv: 'iv1', ct: 'ct1' }
    const res = await fetch(`http://127.0.0.1:${port}/m`, { method: 'POST', body: JSON.stringify(okEnv) })
    assert.equal(res.status, 204)
    assert.deepEqual(seen, [okEnv])
  } finally {
    lan.stop()
  }
})
