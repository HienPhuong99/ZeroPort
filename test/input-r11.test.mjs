// Round 11 tests for electron/input.js with mocked koffi (NEVER loads real user32.dll or CoreGraphics).
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

const macEvents = []
const winMouseCalls = []
const winKeyCalls = []
let winMetrics = { 76: 0, 77: 0, 78: 1920, 79: 1080 }

globalThis.__zpMockKoffi = {
  struct: () => ({}),
  sizeof: () => 40,
  pointer: (x) => x,
  load: (lib) => {
    if (lib === 'user32.dll') {
      return {
        func: (name) => {
          if (name === 'SendInput') {
            return (_n, list) => {
              for (const item of list) {
                if (item.type === 0) winMouseCalls.push(item.mi)
                else winKeyCalls.push(item.ki)
              }
            }
          }
          if (name === 'GetSystemMetrics') return (idx) => winMetrics[idx] ?? 0
          return () => 0
        },
      }
    }
    return {
      func: (sig) => {
        if (sig.includes('CGEventCreateMouseEvent')) return (_src, type, pos, button) => ({ kind: 'mouse', type, pos, button, flags: 0, clickState: 0 })
        if (sig.includes('CGEventCreateKeyboardEvent')) return (_src, vk, down) => ({ kind: 'key', vk, down, flags: 0, uni: '' })
        if (sig.includes('CGEventCreateScrollWheelEvent2')) return (_src, _u, _c, y, x) => ({ kind: 'scroll', x, y })
        if (sig.includes('CGEventKeyboardSetUnicodeString')) return (ev, len, buf) => { ev.uni = String.fromCharCode(...buf.subarray(0, len)) }
        if (sig.includes('CGEventSetFlags')) return (ev, flags) => { ev.flags = flags }
        if (sig.includes('CGEventSetIntegerValueField')) return (ev, field, val) => { if (field === 1) ev.clickState = val }
        if (sig.includes('CGEventPost') || sig.includes('CFRelease')) return () => {}
        return () => null
      },
    }
  },
}

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'koffi') return { url: 'data:text/javascript,export default globalThis.__zpMockKoffi', shortCircuit: true }
    return next(specifier, context)
  },
})

const { createMacInjector, inject } = await import('../electron/input.js')

test('macOS injector tracks left/right modifiers, chorded mouse drag, per-button clickState, and clamps bs', () => {
  macEvents.length = 0
  const mac = createMacInjector({ post: (ev) => macEvents.push(ev) })
  const rect = { x: 0, y: 0, width: 1000, height: 500 }

  // 1. ShiftLeft + ShiftRight -> release ShiftLeft -> Shift flag MUST remain set until ShiftRight releases
  mac({ t: 'k', c: 'ShiftLeft', d: 1 }, rect)
  mac({ t: 'k', c: 'ShiftRight', d: 1 }, rect)
  mac({ t: 'k', c: 'ShiftLeft', d: 0 }, rect)
  mac({ t: 'k', c: 'KeyA', d: 1 }, rect)
  assert.ok((macEvents.at(-1).flags & 0x20000) !== 0, 'Shift flag must stay on while ShiftRight is held')
  mac({ t: 'k', c: 'ShiftRight', d: 0 }, rect)
  mac({ t: 'k', c: 'KeyA', d: 1 }, rect)
  assert.equal(macEvents.at(-1).flags & 0x20000, 0, 'Shift flag must clear when both Shifts are released')

  // 2. Mouse chording: Left down -> Right down -> Right up -> mr MUST drag Left (type 6, button 0)
  macEvents.length = 0
  mac({ t: 'mb', b: 0, d: 1 }, rect)
  mac({ t: 'mb', b: 2, d: 1 }, rect)
  mac({ t: 'mb', b: 2, d: 0 }, rect)
  mac({ t: 'mr', dx: 5, dy: 5 }, rect)
  assert.equal(macEvents.at(-1).type, 6, 'Left drag must continue after releasing chorded Right button')
  assert.equal(macEvents.at(-1).button, 0)
  mac({ t: 'mb', b: 0, d: 0 }, rect)
  mac({ t: 'mr', dx: 5, dy: 5 }, rect)
  assert.equal(macEvents.at(-1).type, 5, 'Plain move after all buttons released')

  // 3. clickState: switching buttons (L -> R -> L within 400ms) resets to 1, while releasing a held double-click keeps 2
  macEvents.length = 0
  const mac2 = createMacInjector({ post: (ev) => macEvents.push(ev) })
  mac2({ t: 'mb', b: 0, d: 1 }, rect)
  mac2({ t: 'mb', b: 0, d: 0 }, rect)
  mac2({ t: 'mb', b: 2, d: 1 }, rect)
  mac2({ t: 'mb', b: 2, d: 0 }, rect)
  mac2({ t: 'mb', b: 0, d: 1 }, rect)
  assert.equal(macEvents[2].clickState, 1, 'Right click starts at 1')
  assert.equal(macEvents[4].clickState, 1, 'Left after Right within 400ms must reset to 1 (not double-click)')
  mac2({ t: 'mb', b: 0, d: 0 }, rect)

  // Held double-click Left -> chord Right press/release -> Left release still reports clickState 2
  macEvents.length = 0
  const mac3 = createMacInjector({ post: (ev) => macEvents.push(ev) })
  mac3({ t: 'mb', b: 0, d: 1 }, rect)
  mac3({ t: 'mb', b: 0, d: 0 }, rect)
  mac3({ t: 'mb', b: 0, d: 1 }, rect) // double-click held
  mac3({ t: 'mb', b: 2, d: 1 }, rect)
  mac3({ t: 'mb', b: 2, d: 0 }, rect)
  mac3({ t: 'mb', b: 0, d: 0 }, rect)
  assert.equal(macEvents[2].clickState, 2, 'second Left press is double-click')
  assert.equal(macEvents[3].clickState, 1, 'chorded Right press starts at 1')
  assert.equal(macEvents[5].clickState, 2, 'releasing still-held Left double-click keeps clickState 2')

  // 4. bs clamping on tx
  macEvents.length = 0
  mac({ t: 'tx', bs: -5, s: '' }, rect)
  assert.equal(macEvents.length, 0)
  mac({ t: 'tx', bs: 9999, s: '' }, rect)
  assert.equal(macEvents.length, 512, '256 backspaces * (down+up) = 512 events')
})

test('Windows injector guards non-finite mr/mw, 1x1 virtual desktop mm, and clamps bs', { skip: process.platform !== 'win32' }, () => {
  const rect = { x: 0, y: 0, width: 1000, height: 500 }

  winMouseCalls.length = 0
  inject({ t: 'mr', dx: NaN, dy: Infinity }, rect)
  assert.equal(winMouseCalls.length, 1)
  assert.equal(winMouseCalls[0].dx, 0)
  assert.equal(winMouseCalls[0].dy, 0)

  winMouseCalls.length = 0
  inject({ t: 'mw', dx: -Infinity, dy: NaN }, rect)
  assert.equal(winMouseCalls.length, 0)

  winMetrics = { 76: 0, 77: 0, 78: 1, 79: 1 }
  winMouseCalls.length = 0
  inject({ t: 'mm', x: 0.5, y: 0.5 }, rect)
  assert.equal(winMouseCalls.length, 1)
  assert.ok(Number.isFinite(winMouseCalls[0].dx) && Number.isFinite(winMouseCalls[0].dy))

  winKeyCalls.length = 0
  inject({ t: 'tx', bs: -5, s: '' }, rect)
  assert.equal(winKeyCalls.length, 0)
  inject({ t: 'tx', bs: 9999, s: '' }, rect)
  assert.equal(winKeyCalls.length, 512, '256 backspaces * (down+up) = 512 events')
})
