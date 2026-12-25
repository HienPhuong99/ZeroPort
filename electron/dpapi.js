// Direct Windows DPAPI encryption via koffi, bypassing Chromium safeStorage's lazily flushed `Local State` key.
import koffi from 'koffi'

const CRYPTPROTECT_UI_FORBIDDEN = 0x1
let bindings

function init() {
  if (bindings) return bindings
  const crypt32 = koffi.load('crypt32.dll')
  const kernel32 = koffi.load('kernel32.dll')
  // Anonymous struct avoids duplicate-name collisions when electron/main.js is imported repeatedly in tests.
  const DATA_BLOB = koffi.struct({ cbData: 'uint32', pbData: 'void*' })
  const protectFn = crypt32.func('CryptProtectData', 'bool', [
    koffi.pointer(DATA_BLOB), 'void*', 'void*', 'void*', 'void*', 'uint32', koffi.out(koffi.pointer(DATA_BLOB)),
  ])
  const unprotectFn = crypt32.func('CryptUnprotectData', 'bool', [
    koffi.pointer(DATA_BLOB), 'void*', 'void*', 'void*', 'void*', 'uint32', koffi.out(koffi.pointer(DATA_BLOB)),
  ])
  const localFree = kernel32.func('LocalFree', 'void*', ['void*'])
  bindings = { protectFn, unprotectFn, localFree }
  return bindings
}

export function protect(str) {
  const { protectFn, localFree } = init()
  const pt = Buffer.from(String(str), 'utf8')
  const out = {}
  if (!protectFn({ cbData: pt.length, pbData: pt.length ? pt : Buffer.alloc(1) }, null, null, null, null, CRYPTPROTECT_UI_FORBIDDEN, out)) {
    throw new Error('CryptProtectData failed')
  }
  try {
    return Buffer.from(koffi.decode(out.pbData, 'uint8', out.cbData))
  } finally {
    if (out.pbData) localFree(out.pbData)
  }
}

export function unprotect(buf) {
  const { unprotectFn, localFree } = init()
  const b = Buffer.from(buf)
  if (!b.length) throw new Error('empty ciphertext')
  const out = {}
  if (!unprotectFn({ cbData: b.length, pbData: b }, null, null, null, null, CRYPTPROTECT_UI_FORBIDDEN, out)) {
    throw new Error('CryptUnprotectData failed')
  }
  try {
    return Buffer.from(koffi.decode(out.pbData, 'uint8', out.cbData)).toString('utf8')
  } finally {
    if (out.pbData) localFree(out.pbData)
  }
}
