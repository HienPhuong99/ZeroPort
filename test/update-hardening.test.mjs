// Hardening tests for electron/update.js (fake fetch only, never hits GitHub or runs an installer).
import test from 'node:test'
import assert from 'node:assert/strict'
import { latest, install, downloadWithIdleTimeout } from '../electron/update.js'

function mockRelease({ url = 'https://example.invalid/setup.exe', digest, onDownload, onApi }) {
  const calls = []
  globalThis.fetch = async (target, init) => {
    calls.push({ url: target, hasSignal: !!init?.signal })
    if (String(target).includes('api.github.com')) {
      if (onApi) return onApi(init)
      return {
        ok: true,
        json: async () => ({
          tag_name: 'v9.9.9',
          assets: [{ name: 'ZeroPort.Setup.9.9.9.exe', browser_download_url: url, digest }],
        }),
      }
    }
    if (onDownload) return onDownload(init)
    return { ok: true, arrayBuffer: async () => new TextEncoder().encode('fake').buffer }
  }
  return calls
}

test('latest passes an AbortSignal timeout to fetch', async () => {
  const calls = mockRelease({ digest: 'sha256:' + 'a'.repeat(64) })
  const info = await latest(true)
  assert.equal(info.latest, '9.9.9')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].hasSignal, true)
})

test('install rejects non-HTTPS download URLs without downloading', async () => {
  const calls = mockRelease({
    url: 'http://example.invalid/setup.exe',
    digest: 'sha256:' + 'b'.repeat(64),
  })
  await assert.rejects(install('0.2.5'), /URL bản cập nhật không hợp lệ/)
  assert.equal(calls.length, 1)
})

test('install normalizes uppercase SHA-256 digest and reaches hash check', async () => {
  const calls = mockRelease({
    digest: 'SHA256:' + 'A'.repeat(64),
  })
  await assert.rejects(install('0.2.5'), /SHA-256 không khớp/)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].hasSignal, true)
})

test('install prevents concurrent downloads and unlocks after failure', async () => {
  let releaseDownload
  const calls = mockRelease({
    digest: 'sha256:' + 'c'.repeat(64),
    onDownload: () => new Promise((res) => {
      releaseDownload = () => res({ ok: true, arrayBuffer: async () => new TextEncoder().encode('bad').buffer })
    }),
  })
  const first = install('0.2.5')
  for (let i = 0; i < 40 && !releaseDownload; i++) await new Promise((r) => setTimeout(r, 5))
  assert.ok(releaseDownload, 'first install should have started downloading')

  await assert.rejects(install('0.2.5'), /Đang tải và cài/)
  assert.equal(calls.length, 2, 'second concurrent call must not trigger extra fetch')

  releaseDownload()
  await assert.rejects(first, /SHA-256 không khớp/)

  // Lock must be released after failure so a retry can proceed.
  mockRelease({ digest: 'sha256:' + 'd'.repeat(64) })
  await assert.rejects(install('0.2.5'), /SHA-256 không khớp/)
})

test('downloadWithIdleTimeout completes a slow trickle stream longer than idleMs', async () => {
  const parts = ['part1-', 'part2-', 'part3-', 'part4']
  globalThis.fetch = async (_url, init) => {
    assert.ok(init?.signal)
    const body = new ReadableStream({
      async start(controller) {
        for (const p of parts) {
          await new Promise((r) => setTimeout(r, 45))
          controller.enqueue(new TextEncoder().encode(p))
        }
        controller.close()
      },
    })
    return { ok: true, body }
  }
  const buf = await downloadWithIdleTimeout('https://example.invalid/setup.exe', 100)
  assert.equal(buf.toString('utf8'), parts.join(''))
})

test('downloadWithIdleTimeout aborts a stalled stream after idleMs', async () => {
  globalThis.fetch = async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('first'))
        // stall forever afterwards
      },
    })
    return { ok: true, body }
  }
  const t0 = Date.now()
  await assert.rejects(
    downloadWithIdleTimeout('https://example.invalid/setup.exe', 60),
    (err) => err?.name === 'TimeoutError',
  )
  assert.ok(Date.now() - t0 < 500, 'should abort promptly after idle timeout')
})
