// Signaling: Supabase Realtime (one shared channel per host id) and, on the same network, the host's own LAN server
// (electron/lan.js) so two devices can meet with no Internet. Messages are sealed envelopes (proto.ts) on both paths;
// the publishable key is public by design and nothing here is trusted.
import { createClient } from '@supabase/supabase-js'
import type { Envelope } from './proto'

export const supa = createClient('https://reeurnccjlaqalgdsnzw.supabase.co', 'sb_publishable_0UBIWzlFlan-seCdzjGbuA_RQktJBck', {
  auth: { persistSession: false, autoRefreshToken: false },
})

export interface Link {
  send(env: Envelope): void
  onMsg(fn: (env: Envelope) => void): () => void
  /** Host presence as seen on this channel or on its LAN server. */
  online: boolean
  onPresence(fn: (online: boolean) => void): () => void
  /** Controller: also talk to the host's LAN server at these "ip:port" addresses (as device `devId`). */
  lan(devId: string, addrs?: string[]): void
}

const links = new Map<string, Link>()
const closers = new Map<string, () => void>()
const zp = (globalThis as any).zp
/** An https page (the GitHub Pages controller) may not call http:// — except inside the Android app, which allows it. */
const lanAllowed = location.protocol !== 'https:' || !!(globalThis as any).Capacitor?.isNativePlatform?.()

/** Closes a controller's signaling channel and LAN streams (e.g. when the paired host is removed). */
export function unlink(hostId: string) { closers.get(hostId)?.() }

/** `announce` is set only by the host itself: it publishes presence so controllers see it online. */
export function link(hostId: string, announce?: { name: string }): Link {
  let l = links.get(hostId)
  if (l) {
    if (announce) closers.delete(hostId)
    return l
  }
  const msgFns = new Set<(e: Envelope) => void>(), presFns = new Set<(o: boolean) => void>()
  const ch = supa.channel(`zp-${hostId}`, { config: { broadcast: { self: false }, presence: { key: 'host' } } })
  let supaOn = false, lanKey = ''
  const sources: EventSource[] = []
  // The same envelope can arrive on both paths; its random IV identifies it.
  const seen = new Set<string>()
  const deliver = (env: Envelope) => {
    if (!env || typeof env.iv !== 'string' || seen.has(env.iv)) return
    seen.add(env.iv)
    if (seen.size > 500) seen.delete(seen.values().next().value!)
    msgFns.forEach((fn) => fn(env))
  }
  const presence = () => {
    const on = supaOn || sources.some((s) => s.readyState === EventSource.OPEN)
    if (on === l!.online) return
    l!.online = on
    presFns.forEach((fn) => fn(on))
  }
  const post = (s: EventSource, env: Envelope) => void fetch(s.url.replace(/\?.*/, ''), { method: 'POST', body: JSON.stringify(env), headers: { 'content-type': 'text/plain' } }).catch(() => {})
  const asked = new Set<EventSource>() // streams that brought nothing since the last hello
  const listen = (i: number, url: string, hello?: Envelope) => {
    const s = (sources[i] = new EventSource(url))
    s.onopen = () => {
      asked.delete(s)
      const was = l!.online
      presence()
      if (hello && was) { asked.add(s); post(s, hello) } // else: coming online makes the controller say a new one
      hello = undefined
    }
    s.onerror = () => {
      hello = undefined
      presence()
      // The browser reconnects after a lost connection, but gives up for good on any other answer: a Wi-Fi login
      // page, another device that got this address meanwhile, or a host with too many streams.
      if (s.readyState === EventSource.CLOSED) setTimeout(() => { if (sources[i] === s) listen(i, url) }, 10_000)
    }
    s.onmessage = (e) => { asked.delete(s); try { deliver(JSON.parse(e.data)) } catch {} }
  }
  l = {
    online: false,
    send(env) {
      void ch.send({ type: 'broadcast', event: 'm', payload: env })
      if (announce) zp?.lanSend(env)
      sources.forEach((s, i) => {
        // After a network change a phone can hold a dead stream that still says OPEN: the hello gets out, the answer
        // never comes in. One begun while the phone slept waits ever longer to connect. Nothing since the last hello:
        // listen anew first.
        if (env.t === 'hello' && asked.delete(s)) { s.close(); return listen(i, s.url, env) }
        if (env.t === 'hello') asked.add(s)
        if (s.readyState === EventSource.OPEN) post(s, env)
      })
    },
    onMsg: (fn) => (msgFns.add(fn), () => msgFns.delete(fn)),
    onPresence: (fn) => (presFns.add(fn), fn(l!.online), () => presFns.delete(fn)),
    lan(devId, addrs = []) {
      const list = lanAllowed ? addrs.slice(0, 8) : []
      const key = [devId, ...list].join() // pairing again with the same host keeps its addresses but changes the id
      if (key === lanKey) return
      lanKey = key
      sources.splice(0).forEach((s) => s.close())
      asked.clear()
      list.forEach((a, i) => listen(i, `http://${a}/m?d=${encodeURIComponent(devId)}`))
      presence()
    },
  }
  ch.on('broadcast', { event: 'm' }, ({ payload }) => deliver(payload as Envelope))
  ch.on('presence', { event: 'sync' }, () => { supaOn = !!ch.presenceState().host?.length; presence() })
  ch.subscribe((status) => { if (status === 'SUBSCRIBED' && announce) void ch.track(announce) })
  if (announce) zp?.onLan(deliver)
  else closers.set(hostId, () => {
    lanKey = ''
    sources.splice(0).forEach((s) => s.close())
    msgFns.clear()
    presFns.clear()
    links.delete(hostId)
    closers.delete(hostId)
    void supa.removeChannel?.(ch)
  })
  links.set(hostId, l)
  return l
}

