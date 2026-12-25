// macOS-only checks for CoreGraphics FFI bindings and system info.
// Never calls CGEventPost so no real mouse or keyboard events are injected.
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

const isMac = process.platform === 'darwin'

test('macOS CoreGraphics FFI builds valid CGEvents without posting them', { skip: !isMac }, async () => {
  const { default: koffi } = await import('koffi')
  const { createMacInjector } = await import('../electron/input.js')
  const cg = koffi.load('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices')
  const cf = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')

  const getType = cg.func('uint32 CGEventGetType(void* ev)')
  const getFlags = cg.func('uint64 CGEventGetFlags(void* ev)')
  const getInt = cg.func('int64 CGEventGetIntegerValueField(void* ev, uint32 field)')
  const getUni = cg.func('void CGEventKeyboardGetUnicodeString(void* ev, ulong maxLen, _Out_ ulong* actualLen, _Out_ uint16* str)')
  const release = cf.func('void CFRelease(void* cf)')
  let getLoc

  const events = []
  const readUni = (ev) => {
    const actual = [0]
    const buf = new Uint16Array(16)
    getUni(ev, buf.length, actual, buf)
    return String.fromCharCode(...buf.subarray(0, Number(actual[0])))
  }

  const inject = createMacInjector({
    post: (ev) => {
      try {
        const type = getType(ev)
        const rec = {
          type,
          loc: getLoc(ev),
          flags: Number(getFlags(ev)),
          clickState: Number(getInt(ev, 1)),
          button: Number(getInt(ev, 3)),
          keycode: Number(getInt(ev, 9)),
          scrollY: Number(getInt(ev, 96)),
          scrollX: Number(getInt(ev, 97)),
          uni: (type === 10 || type === 11) ? readUni(ev) : '',
        }
        events.push(rec)
      } finally {
        release(ev)
      }
    },
  })
  // CGPoint is registered by createMacInjector().
  getLoc = cg.func('CGPoint CGEventGetLocation(void* ev)')

  const rect = { x: 100, y: 50, width: 1001, height: 501 }
  inject({ t: 'mm', x: 0.5, y: 0.2 }, rect)
  inject({ t: 'mr', dx: 10, dy: -20 }, rect)
  inject({ t: 'mr', dx: NaN, dy: Infinity }, rect)

  // Left click twice (clickState becomes 2 on second press)
  inject({ t: 'mb', b: 0, d: true }, rect)
  inject({ t: 'mb', b: 0, d: false }, rect)
  inject({ t: 'mb', b: 0, d: true }, rect)
  inject({ t: 'mb', b: 0, d: false }, rect)

  // Middle button hold + drag (type 27, CGMouseButton center = 2)
  inject({ t: 'mb', b: 1, d: true }, rect)
  inject({ t: 'mr', dx: 5, dy: 5 }, rect)
  inject({ t: 'mb', b: 1, d: false }, rect)

  // Scroll wheel via non-variadic CGEventCreateScrollWheelEvent2
  inject({ t: 'mw', dx: -15, dy: 30 }, rect)

  // Modifier + key
  inject({ t: 'k', c: 'ShiftLeft', d: true }, rect)
  inject({ t: 'k', c: 'KeyA', d: true }, rect)
  inject({ t: 'k', c: 'KeyA', d: false }, rect)
  inject({ t: 'k', c: 'ShiftLeft', d: false }, rect)

  // Text: backspace, Vietnamese, emoji surrogate pair, newline
  inject({ t: 'tx', bs: 1, s: 'ế😀\n' }, rect)

  // mm & mr
  assert.equal(events[0].type, 5)
  assert.equal(Math.round(events[0].loc.x), 600)
  assert.equal(Math.round(events[0].loc.y), 150)
  assert.equal(Math.round(events[1].loc.x), 610)
  assert.equal(Math.round(events[1].loc.y), 130)
  assert.equal(Math.round(events[2].loc.x), 610)
  assert.equal(Math.round(events[2].loc.y), 130)

  // Left clicks
  assert.equal(events[3].type, 1)
  assert.equal(events[3].button, 0)
  assert.equal(events[3].clickState, 1)
  assert.equal(events[4].type, 2)
  assert.equal(events[5].type, 1)
  assert.equal(events[5].clickState, 2)
  assert.equal(events[6].type, 2)

  // Middle button drag
  assert.equal(events[7].type, 25)
  assert.equal(events[7].button, 2)
  assert.equal(events[8].type, 27)
  assert.equal(events[8].button, 2)
  assert.equal(events[9].type, 26)
  assert.equal(events[9].button, 2)

  // Scroll wheel
  assert.equal(events[10].type, 22)
  assert.equal(events[10].scrollY, -30)
  assert.equal(events[10].scrollX, 15)

  // ShiftLeft + KeyA (kCGEventFlagMaskShift = 0x20000, MACVK.KeyA = 0)
  assert.equal(events[12].type, 10)
  assert.equal(events[12].keycode, 0)
  assert.ok((events[12].flags & 0x20000) !== 0, `expected Shift flag, got 0x${events[12].flags.toString(16)}`)
  assert.equal(events[13].type, 11)
  assert.equal(events[13].keycode, 0)

  // tx events: bs (51 down/up), 'ế' (down/up), '😀' (down/up), Enter (36 down/up)
  const tx = events.slice(15)
  assert.equal(tx.length, 8)
  assert.equal(tx[0].keycode, 51)
  assert.equal(tx[1].keycode, 51)
  assert.equal(tx[2].uni, 'ế')
  assert.equal(tx[3].uni, 'ế')
  assert.equal(tx[4].uni, '😀')
  assert.equal(tx[5].uni, '😀')
  assert.equal(tx[6].keycode, 36)
  assert.equal(tx[7].keycode, 36)
})

test('sysInfo reports Darwin OS and real processes via ps', { skip: !isMac }, async () => {
  registerHooks({
    resolve: (s, c, next) => (s === 'electron' ? { url: 'data:text/javascript,export const BrowserWindow = null, screen = null', shortCircuit: true } : next(s, c)),
  })
  const sys = await import('../electron/system.js')
  const info = await sys.sysInfo()
  assert.ok(info.os.startsWith('Darwin'), `expected Darwin OS, got ${info.os}`)
  assert.ok(Array.isArray(info.procs) && info.procs.length > 0, 'expected non-empty process list')
  for (const p of info.procs) {
    assert.ok(Number.isInteger(p.pid) && p.pid > 4, `bad pid: ${p.pid}`)
    assert.ok(Number.isFinite(p.mb) && p.mb >= 0, `bad mb: ${p.mb}`)
    assert.ok(typeof p.name === 'string' && p.name.length > 0, `bad name: ${p.name}`)
  }
})
