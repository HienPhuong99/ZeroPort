// Controller side: hosts this device is paired with. Keys are non-extractable CryptoKeys in IndexedDB.
import type { Keys } from './proto'

/**
 * `macs`: the host's network adapters as it last reported them, for Wake-on-LAN through another host.
 * `lan`: its LAN signaling addresses ("ip:port"), so it can be reached with no Internet.
 */
export interface HostEntry { hostId: string; devId: string; name: string; keys: Keys; added: number; macs?: string[]; lan?: string[]; /** AV1 instead of H.264 (historic name). */ prefer444?: boolean }

const db = new Promise<IDBDatabase>((res, rej) => {
  const r = indexedDB.open('zeroport', 1)
  r.onupgradeneeded = () => r.result.createObjectStore('hosts', { keyPath: 'hostId' })
  r.onsuccess = () => res(r.result)
  r.onerror = () => rej(r.error)
})

const done = <T>(req: IDBRequest<T>) => new Promise<T>((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error) })
const store = async (mode: IDBTransactionMode) => (await db).transaction('hosts', mode).objectStore('hosts')

export const listHosts = async (): Promise<HostEntry[]> => done((await store('readonly')).getAll())
/**
 * With `only`, just those fields are written, and nothing if the host was removed: a session or a list row holds a copy
 * that may be older than a rename or a new pairing.
 */
export async function saveHost(h: HostEntry, ...only: (keyof HostEntry)[]) {
  const s = await store('readwrite')
  if (only.length) {
    const cur = await done<HostEntry | undefined>(s.get(h.hostId))
    if (!cur) return
    h = { ...cur, ...Object.fromEntries(only.map((k) => [k, h[k]])) }
  }
  await done(s.put(h))
}
export const removeHost = async (hostId: string) => done((await store('readwrite')).delete(hostId))
