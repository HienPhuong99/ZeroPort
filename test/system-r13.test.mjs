// Round 13 tests for electron/system.js: hardened parseTasklistCsv(), wake() safety, termClose() nonexistent id.
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

registerHooks({
  resolve: (s, c, next) => (s === 'electron' ? { url: 'data:text/javascript,export const BrowserWindow = null, screen = null', shortCircuit: true } : next(s, c)),
})

const sys = await import('../electron/system.js')

test('parseTasklistCsv handles valid rows, skips info/malformed lines, and turns N/A memory into 0 MB', () => {
  const sample = [
    'INFO: No tasks are running which match the specified criteria.',
    '"System Idle Process","0","Services","0","8 K"',
    '"node.exe","1234","Console","1","102,400 K"',
    '"odd.exe","5678","Console","1","N/A"',
    '"badpid.exe","abc","Console","1","10 K"',
    '"short.exe","99"',
    'unquoted line',
    '',
  ].join('\r\n')

  assert.deepEqual(sys.parseTasklistCsv(sample), [
    { name: 'System Idle Process', pid: 0, mb: 0 },
    { name: 'node.exe', pid: 1234, mb: 100 },
    { name: 'odd.exe', pid: 5678, mb: 0 },
  ])
})

test('wake() rejects invalid MACs, handles valid MAC cleanly, and termClose() ignores unknown id', async () => {
  assert.equal(await sys.wake(['not-a-mac', '']), 0)
  assert.equal(await sys.wake(['00:11:22:33:44:55']), 1)
  assert.doesNotThrow(() => sys.termClose('nonexistent-session'))
})
