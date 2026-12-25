// Round 14 tests for electron/atomic.js (rename retries & .tmp cleanup) and electron/update.js check().
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import os from 'node:os'
import { writeAtomic } from '../electron/atomic.js'

test('writeAtomic retries transient EPERM/EBUSY on rename and leaves no .tmp file', async () => {
  const dir = await mkdtemp(join(os.tmpdir(), 'zp-atomic-r14-'))
  const file = join(dir, 'host.bin')
  try {
    let attempts = 0
    const { rename } = await import('node:fs/promises')
    await writeAtomic(file, () => 'hello-ok', {
      rename: async (a, b) => {
        attempts++
        if (attempts === 1) throw Object.assign(new Error('perm'), { code: 'EPERM' })
        if (attempts === 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
        return rename(a, b)
      },
    })
    assert.equal(attempts, 3)
    assert.equal(await readFile(file, 'utf8'), 'hello-ok')
    assert.deepEqual(await readdir(dir), ['host.bin'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('writeAtomic unlinks orphaned .tmp on permanent rename failure and allows subsequent saves', async () => {
  const dir = await mkdtemp(join(os.tmpdir(), 'zp-atomic-r14-err-'))
  const file = join(dir, 'host.bin')
  try {
    await assert.rejects(
      writeAtomic(file, () => 'bad', {
        rename: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) },
      }),
      /denied/,
    )
    assert.deepEqual(await readdir(dir), [], 'orphaned .tmp must be deleted')
    await writeAtomic(file, () => 'recovered')
    assert.equal(await readFile(file, 'utf8'), 'recovered')
    assert.deepEqual(await readdir(dir), ['host.bin'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('update.check requires valid 64-hex SHA-256 and HTTPS URL before setting auto: true', async () => {
  const prevFetch = globalThis.fetch
  const winPackaged = process.platform === 'win32'
  const mockRelease = (url, digest) => {
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        tag_name: 'v9.9.9',
        assets: [{ name: 'ZeroPort.Setup.9.9.9.exe', browser_download_url: url, digest }],
      }),
    })
  }
  try {
    const u1 = await import('../electron/update.js?case=nodigest')
    mockRelease('https://example.invalid/setup.exe', undefined)
    assert.equal((await u1.check('0.2.5', true)).auto, false)

    const u2 = await import('../electron/update.js?case=http')
    mockRelease('http://example.invalid/setup.exe', 'sha256:' + 'a'.repeat(64))
    assert.equal((await u2.check('0.2.5', true)).auto, false)

    const u3 = await import('../electron/update.js?case=valid')
    mockRelease('https://example.invalid/setup.exe', 'sha256:' + 'a'.repeat(64))
    assert.equal((await u3.check('0.2.5', true)).auto, winPackaged)
  } finally {
    globalThis.fetch = prevFetch
  }
})
