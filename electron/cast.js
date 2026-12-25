// Cast this screen to a smart TV over DLNA/UPnP (docs/PLAN.md §8): find renderers with SSDP, then tell one to play
// http://<lan-ip>:<port>/tv/<token>.mp4, a live H.264 fMP4 the renderer process records from the screen capture.
// The token is 128 random bits per cast and dies with it; nothing else on the LAN server serves video.
import dgram from 'node:dgram'
import os from 'node:os'
import { randomBytes } from 'node:crypto'

const TIMEOUT = 5000
/** Renderers seen by the last search, by id; a viewer can only pick one of these (never an arbitrary URL). */
let found = new Map()
let cur = null // { id, name, control, token, url, res?, rid }
let rid = 0

const tag = (xml, name) => new RegExp(`<(?:\\w+:)?${name}>([^<]*)</(?:\\w+:)?${name}>`, 'i').exec(xml)?.[1]?.trim() ?? ''
const unxml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
const xml = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const get = (url) => fetch(url, { signal: AbortSignal.timeout(TIMEOUT) })

/** Parses a UPnP device description XML for an AVTransport renderer with a non-empty HTTP(S) controlURL. */
export function parseRenderer(loc, desc) {
  try {
    // The AVTransport service block; its controlURL may be relative to URLBase or to the description's own URL.
    const svc = String(desc).split(/<service>/i).find((b) => /urn:schemas-upnp-org:service:AVTransport:1/.test(b))
    if (!svc) return null
    const controlUrl = tag(svc, 'controlURL')
    if (!controlUrl) return null
    const control = new URL(controlUrl, tag(desc, 'URLBase') || loc).href
    if (!/^https?:\/\//i.test(control)) return null
    return { id: loc, name: unxml(tag(desc, 'friendlyName')) || new URL(loc).hostname, control }
  } catch { return null }
}

/** [{ id, name }] of DLNA media renderers that answer within ~3 s. */
export async function find() {
  const locs = await new Promise((resolve) => {
    const out = new Set(), s = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    let done = false, tResend, tDone
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(tResend)
      clearTimeout(tDone)
      try { s.close() } catch {}
      resolve(out)
    }
    s.on('message', (m) => {
      const loc = /^location:\s*(\S+)/im.exec(m.toString())?.[1]
      if (loc && /^http:\/\//.test(loc)) out.add(loc)
    })
    s.on('error', finish)
    s.bind(() => {
      if (done) return
      const st = 'urn:schemas-upnp-org:device:MediaRenderer:1'
      const msg = `M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${st}\r\n\r\n`
      const sendOnce = (iface) => new Promise((res) => {
        if (done) return res(false)
        try {
          if (iface) s.setMulticastInterface(iface)
          s.send(msg, 1900, '239.255.255.250', (err) => res(!err))
        } catch { res(false) }
      })
      const sendAll = async () => {
        let sent = false
        const addrs = Object.values(os.networkInterfaces()).flat()
          .filter((a) => a && a.family === 'IPv4' && !a.internal)
          .map((a) => a.address)
        for (const addr of addrs) {
          if (done) return
          if (await sendOnce(addr)) sent = true
        }
        if (!sent && !done) sent = await sendOnce(null)
        if (!sent && !done) await sendOnce('127.0.0.1')
      }
      void sendAll()
      tResend = setTimeout(() => { if (!done) void sendAll() }, 700) // UDP: say it twice
    })
    tDone = setTimeout(finish, 3000)
  })
  const list = await Promise.all([...locs].map(async (loc) => {
    try {
      const desc = await (await get(loc)).text()
      return parseRenderer(loc, desc)
    } catch { return null }
  }))
  found = new Map(list.filter(Boolean).map((r) => [r.id, r]))
  return [...found.values()].map(({ id, name }) => ({ id, name }))
}

async function soap(control, action, args) {
  const body = `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID>${Object.entries(args).map(([k, v]) => `<${k}>${xml(v)}</${k}>`).join('')}</u:${action}></s:Body></s:Envelope>`
  const r = await fetch(control, {
    method: 'POST', body, signal: AbortSignal.timeout(TIMEOUT),
    headers: { 'content-type': 'text/xml; charset="utf-8"', soapaction: `"urn:schemas-upnp-org:service:AVTransport:1#${action}"` },
  })
  if (r.ok) return
  const why = /<errorDescription>([^<]*)/.exec(await r.text().catch(() => ''))?.[1]
  throw new Error(`TV từ chối ${action} (${r.status}${why ? ': ' + why : ''})`)
}

/** The local address on the TV's subnet (a TV cannot reach a VPN or virtual adapter address). */
function localFor(tvHost, port) {
  const mine = Object.values(os.networkInterfaces()).flat().filter((a) => a && a.family === 'IPv4' && !a.internal)
  const routable = mine.filter((a) => !a.address.startsWith('169.254.'))
  const pool = routable.length ? routable : mine
  const n = (ip) => ip.split('.').reduce((x, o) => (x << 8) + +o, 0) >>> 0
  const hit = (/^\d+\.\d+\.\d+\.\d+$/.test(tvHost) ? pool.find((a) => ((n(a.address) ^ n(tvHost)) & n(a.netmask)) === 0) : null) ?? pool[0]
  if (!hit) throw new Error('Máy này không có địa chỉ mạng LAN')
  return `${hit.address}:${port}`
}

// DLNA.ORG_FLAGS: streaming transfer mode, no seeking (live).
const DLNA = 'DLNA.ORG_OP=00;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000'

/** Starts casting to renderer `id` (from find()); `port` is the LAN server's. Returns the TV's name. */
export async function start(id, port, recorder) {
  const tv = found.get(id) ?? (cur?.id === id ? { id: cur.id, name: cur.name, control: cur.control } : null)
  if (!tv) throw new Error('Không thấy TV này nữa — tìm lại')
  if (!Number.isInteger(port) || port <= 0) throw new Error('Máy chủ LAN chưa sẵn sàng')
  await stop()
  const token = randomBytes(16).toString('hex')
  const url = `http://${localFor(new URL(tv.control).hostname, port)}/tv/${token}.mp4`
  const mine = (cur = { ...tv, token, url, recorder })
  // stop() or another start() may run while the TV is answering: the newer call wins, this one backs out.
  const gone = async () => { if (cur === mine) return false; await soap(tv.control, 'Stop', {}).catch(() => {}); return true }
  const meta = `<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/"><item id="0" parentID="-1" restricted="1"><dc:title>ZeroPort — ${xml(os.hostname())}</dc:title><upnp:class>object.item.videoItem</upnp:class><res protocolInfo="http-get:*:video/mp4:${DLNA}">${xml(url)}</res></item></DIDL-Lite>`
  try {
    await soap(tv.control, 'SetAVTransportURI', { CurrentURI: url, CurrentURIMetaData: meta })
    if (await gone()) throw new Error('Đã huỷ')
    await soap(tv.control, 'Play', { Speed: 1 })
    if (await gone()) throw new Error('Đã huỷ')
  } catch (e) { if (cur === mine) { endStream(mine); cur = null } throw e }
  return tv.name
}

export async function stop() {
  const c = cur
  cur = null
  if (!c) return
  endStream(c)
  await soap(c.control, 'Stop', {}).catch(() => {}) // the TV may already be off
}

export const casting = () => (cur ? { id: cur.id, name: cur.name } : null)

function endStream(c, destroy = false) {
  const res = c.res
  if (!res) return
  c.res = null
  c.recorder.end(c.rid)
  if (destroy) res.destroy()
  else res.end()
}

/** lan.js hands over GET/HEAD /tv/<path>: serve it if it is the live token, else return false (404). */
export function serve(path, req, res) {
  const c = cur
  if (!c || path !== `${c.token}.mp4`) return false
  res.useChunkedEncodingByDefault = false // many TVs choke on chunked; a live stream simply ends when the connection closes
  res.writeHead(200, { 'content-type': 'video/mp4', 'transfermode.dlna.org': 'Streaming', 'contentfeatures.dlna.org': DLNA, 'accept-ranges': 'none', connection: 'close', 'cache-control': 'no-store' })
  if (req.method === 'HEAD') return res.end(), true
  // A TV often probes and then reconnects: each GET gets a fresh recording that starts with its own init segment.
  endStream(c)
  c.res = res
  c.rid = ++rid
  c.recorder.begin(c.rid)
  const gone = () => { if (c.res === res) { c.res = null; c.recorder.end(c.rid) } }
  req.on('close', gone)
  res.on('close', gone)
  res.on('error', gone) // TV vanished mid-write (ECONNRESET/EPIPE): must not reach the main process as uncaught
  return true
}

/** A chunk of recording `id` from the renderer. */
export function data(id, chunk) {
  const c = cur
  if (!c?.res || c.rid !== id || c.res.destroyed || c.res.writableEnded) return
  // ponytail: a TV that stops reading is cut off at 32 MB queued; pause the recorder instead if that bites.
  if (c.res.writableLength > 32 << 20) return endStream(c, true)
  c.res.write(Buffer.from(chunk))
}
