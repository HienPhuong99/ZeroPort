// Remote shell (electron/system.js) and atomic config writes (electron/atomic.js), with a stub for `electron`.
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

registerHooks({
  resolve: (s, c, next) => (s === 'electron' ? { url: 'data:text/javascript,export const BrowserWindow = null, screen = null', shortCircuit: true } : next(s, c)),
})
const sys = await import('../electron/system.js')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('a character split between two reads of the shell is not garbled', async () => {
  let out = ''
  sys.termOpen('t', (kind, data) => { if (kind === 'data') out += data })
  // "ế" is e1 ba bf; written in two halves with a pause so they reach us as two chunks
  const js = `process.stdout.write(Buffer.from('5be1','hex'));setTimeout(()=>process.stdout.write(Buffer.from('babf5d','hex')),300)`
  sys.termWrite('t', `node -e "${js}"\n`)
  for (let i = 0; i < 100 && !/\[(ế|\ufffd)/.test(out); i++) await sleep(50)
  await sleep(100)
  sys.termClose('t')
  assert.ok(out.includes('[ế]'), JSON.stringify(out))
})

test('typing into a shell that just exited does not throw in the main process', async () => {
  const errors = [], on = (e) => errors.push(e)
  process.on('uncaughtException', on)
  sys.termOpen('t', () => {})
  sys.termWrite('t', 'exit\n')
  for (let i = 0; i < 300; i++) { sys.termWrite('t', 'echo late\n'); await sleep(2) }
  process.off('uncaughtException', on)
  sys.termClose('t')
  assert.deepEqual(errors.map((e) => e.message), [])
})

test('overlapping saves never leave a broken or missing file', async () => {
  const { writeAtomic } = await import('../electron/atomic.js')
  const dir = await mkdtemp(join(tmpdir(), 'zp-')), file = join(dir, 'host.bin')
  try {
    for (let i = 0; i < 40; i++) {
      const long = 'L'.repeat(400_000) + i, short = 'S'.repeat(1000) + i
      await Promise.all([writeAtomic(file, () => long), writeAtomic(file, () => short)])
      assert.equal(await readFile(file, 'utf8'), short, 'the last save wins, whole')
    }
    await assert.rejects(writeAtomic(file, () => { throw new Error('encrypt failed') }))
    await writeAtomic(file, () => 'ok') // one failure does not block the next save
    assert.equal(await readFile(file, 'utf8'), 'ok')
  } finally { await rm(dir, { recursive: true }) }
})

test('accented letters typed at the cmd prompt arrive intact, and programs still read plain UTF-8', { skip: process.platform !== 'win32' }, async () => {
  let out = ''
  const until = async (re) => { for (let i = 0; i < 500; i++) { if (re.test(out)) return; await sleep(20) } assert.fail(`no ${re} in ${JSON.stringify(out)}`) }
  sys.termOpen('t', (kind, data) => { if (kind === 'data') out += data })
  try {
    await until(/>$/)
    sys.termWrite('t', 'for %i in (“Tài” liệu) do @echo [%i] đường 5₫\r\n')
    await until(/\[“Tài”\] đường 5₫\r\n\[liệu\] đường 5₫\r\n[^]*>$/)
    sys.termWrite('t', `node -e "console.log('ready');process.stdin.once('data',(d)=>{console.log('got '+d);process.exit()})"\r\n`)
    await until(/ready\r?\n$/)
    sys.termWrite('t', 'tiếng\r\n')
    await until(/got tiếng/)
  } finally { sys.termClose('t') }
})
