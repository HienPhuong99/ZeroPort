// src/store.ts against a minimal in-memory IndexedDB: saving one field must not bring the rest of an old copy back.
import test from 'node:test'
import assert from 'node:assert/strict'

const rows = new Map()
const req = (run) => { const r = {}; setTimeout(() => { r.result = run(); r.onsuccess?.() }); return r }
const store = {
  getAll: () => req(() => [...rows.values()].map((v) => ({ ...v }))),
  get: (k) => req(() => rows.has(k) ? { ...rows.get(k) } : undefined),
  put: (v) => req(() => void rows.set(v.hostId, { ...v })),
  delete: (k) => req(() => void rows.delete(k)),
}
globalThis.indexedDB = { open: () => req(() => ({ transaction: () => ({ objectStore: () => store }) })) }
const { listHosts, removeHost, saveHost } = await import('../src/store.ts')

test('an open session saving one field keeps a rename and a new pairing made meanwhile', async () => {
  await saveHost({ hostId: 'h', devId: 'old', name: 'PC', keys: 'old keys', added: 1 })
  const session = (await listHosts())[0] // what a session window holds
  await saveHost({ ...session, name: 'Văn phòng', devId: 'new', keys: 'new keys' })
  await saveHost({ ...session, lan: ['10.0.0.5:47800'] }, 'lan')
  assert.deepEqual(await listHosts(), [{ hostId: 'h', devId: 'new', name: 'Văn phòng', keys: 'new keys', added: 1, lan: ['10.0.0.5:47800'] }])
})

test('an open session does not bring back a machine that was removed', async () => {
  const session = (await listHosts())[0]
  await removeHost('h')
  await saveHost({ ...session, macs: ['aa:bb'] }, 'macs')
  assert.deepEqual(await listHosts(), [])
})
