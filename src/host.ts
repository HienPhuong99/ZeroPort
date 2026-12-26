// Host engine. Runs only inside the Electron app (needs the `zp` preload bridge).
// Flow and threat model: docs/PLAN.md §2.
import { link, supa, type Link } from './signal'
import { drained, makeTransfer, openSink } from './files'
import { makeTunnel } from './tunnel'
import { base32, otpauthUri, verifyTotp } from './totp'
import {
  authMac, authVerify, b64, CLIP_MAX, deriveKeys, fingerprint, INPUT_TYPES, open, pairingCode, pairingLink, rand, seal, STUN, unb64,
  type Ctl, type Envelope, type Input, type Keys, type SigType,
} from './proto'

export interface Device { devId: string; name: string; secret: string; added: number; seen?: number }
export interface HostCfg {
  hostId: string; name: string; devices: Device[]; iceServers?: RTCIceServer[]
  /** Second factor: base32 secret and the last accepted time step (replay guard). */
  totp?: { secret: string; last: number }
  /** Lock the workstation when the last viewer leaves. */
  lockOnEnd?: boolean
  /** Newest first, at most LOG_MAX: who was in control and when (`to` unset while still connected). */
  log?: LogEntry[]
}
export interface LogEntry { devId: string; dev: string; from: number; to?: number }
export interface UpdateInfo { current: string; latest: string; available: boolean; auto: boolean }
const LOG_MAX = 50

interface Session {
  sid: string; dev: Device; keys: Keys; pc: RTCPeerConnection; ctl: RTCDataChannel
  nh: Uint8Array; authed: boolean; held: Set<string>; timer?: ReturnType<typeof setTimeout>
  video: RTCRtpSender; audio: RTCRtpSender; files?: ReturnType<typeof makeTransfer>
  /** Device key verified, waiting for the TOTP code. */
  otp?: { tries: number }
  term?: boolean
  /** Shell output (and exit code) not sent yet; see termFlush. */
  termOut?: string; termExit?: { exit: unknown }; termBusy?: boolean
  tcpCh?: RTCDataChannel
  tunnel?: ReturnType<typeof makeTunnel>
  log?: LogEntry
  /** Candidates that arrived before the answer. */
  ice: RTCIceCandidateInit[]
  /** Admitted while TOTP was on, i.e. with a code (now or within the grace period). */
  otpOk?: boolean
  q: Quality
  /** Own copy of the capture track of an AV1 viewer; see attachMedia. */
  copy?: MediaStreamTrack
  /** The capture `video` shows; another one than `capture` means a dead or old picture. */
  src?: MediaStream
}
/** One viewer's picture settings; it outlives a display switch. */
interface Quality { kbps?: number; fps?: number; scale?: number; smooth?: boolean }

const zp = (window as any).zp
export const isHost = !!zp

let cfg: HostCfg
let sig: Link
let capture: MediaStream | null = null
let locked = false
let privacy = { privacy: false, blocked: false }
const keyCache = new Map<string, Keys>()
const sessions = new Map<string, Session>()
const seenSids = new Map<string, number>()
/** Devices that passed TOTP recently: a phone reconnecting after a trip to the background is not asked again. */
const otpGrace = new Map<string, number>()
const OTP_GRACE_MS = 10 * 60_000
let lockTimer: ReturnType<typeof setTimeout> | undefined
let otpFails: number[] = []
let onChange = () => {}
let update: UpdateInfo | null = null
/** The TV this screen is being cast to (electron/cast.js), if any. */
let tv: { id: string; name: string } | null = null

export const hostCfg = () => cfg
export const updateInfo = () => update
export const castInfo = () => tv
const authed = () => [...sessions.values()].filter((s) => s.authed)
export const activeSessions = () => authed().map((s) => s.dev.name)
const tell = (s: Session, m: Ctl) => { if (s.ctl.readyState === 'open') s.ctl.send(JSON.stringify(m)) }
const tellAll = (m: Ctl) => authed().forEach((s) => tell(s, m))

/** What the viewer's terminal shows at most (termOut in view.ts): of a flood (dir /s) only the end is worth sending. */
const TERM_KEEP = 100_000
/** Sends shell output as fast as the link takes it, so that a flood does not queue ahead of everything else on `ctl`. */
async function termFlush(s: Session) {
  if (s.termBusy) return
  s.termBusy = true
  s.ctl.bufferedAmountLowThreshold = 64 << 10
  while (s.termOut && s.ctl.readyState === 'open') {
    if (s.ctl.bufferedAmount > 256 << 10) { await drained(s.ctl); continue }
    tell(s, { t: 'term', s: s.termOut.slice(0, 16_000) }) // one message must stay well under 256 KB
    s.termOut = s.termOut.slice(16_000)
  }
  if (s.termExit) { tell(s, { t: 'term', ...s.termExit }); s.termExit = undefined }
  s.termBusy = false
}

/** Sender-side numbers for troubleshooting (and scripts/e2e.mjs). */
export async function hostStats() {
  const out: object[] = []
  for (const s of sessions.values()) {
    const row: Record<string, unknown> = { dev: s.dev.name, authed: s.authed, conn: s.pc.connectionState, track: s.video.track?.readyState ?? 'none' }
    const report = await s.pc.getStats().catch(() => null)
    if (!report) { out.push(row); continue }
    report.forEach((r: any) => {
      if (r.type !== 'outbound-rtp' || r.kind !== 'video') return
      const codec = report.get(r.codecId)
      Object.assign(row, { sent: r.framesSent, encoded: r.framesEncoded, enc: r.encoderImplementation, codec: codec?.mimeType, fmtp: codec?.sdpFmtpLine, limit: r.qualityLimitationReason, w: r.frameWidth, h: r.frameHeight, bytes: r.bytesSent })
    })
    out.push(row)
  }
  return out
}

export async function startHost(changed: () => void) {
  const loaded = await zp.cfgGet().catch((e: Error) => { throw Object.assign(e, { cfg: true }) }) // main.ts offers a reset for this one only
  cfg = loaded ?? { hostId: b64(rand(16)), name: await zp.hostname(), devices: [] }
  const hadOpenLog = !!cfg.log?.some((e) => e.to === undefined)
  cfg.log?.forEach((e) => (e.to ??= 0)) // still open from before a crash/quit: end time unknown
  if (hadOpenLog) await save()
  onChange = changed
  sig = link(cfg.hostId, { name: cfg.name })
  sig.onMsg((env) => void onSignal(env).catch(console.error))
  zp.onLocked((v: boolean) => { locked = v; tellAll({ t: 'state', locked }) })
  zp.onTerm((sid: string, kind: string, data: unknown) => {
    const s = sessions.get(sid)
    if (!s?.authed) return
    if (kind === 'exit') { s.term = false; s.termExit = { exit: data } }
    else s.termOut = ((s.termOut ?? '') + String(data)).slice(-TERM_KEEP)
    void termFlush(s)
  })
  zp.onTcpHost((sid: string, kind: string, id: number, data: unknown) => {
    const s = sessions.get(sid)
    if (!s?.authed || !s.tunnel) return
    if (kind === 'data') void s.tunnel.data(id, data as Uint8Array).then(() => zp.tcpAck(sid, id))
    else if (kind === 'close') s.tunnel.close(id)
  })
  zp.onCast((kind: string, id: number) => (kind === 'begin' ? void record(id).catch(console.error) : stopRecord(id)))
  // Free Supabase projects pause after a week without database traffic; Realtime alone may not count.
  const ping = () => { void supa.rpc('ping'); void checkUpdate() }
  ping()
  setInterval(ping, 6 * 3600_000)
}

async function checkUpdate() {
  try { update = await zp.updateCheck() } catch (e) { console.warn('update check', e); return }
  onChange()
  if (update?.available) tellAll({ t: 'state', update })
}

/** Downloads and starts the new installer; ZeroPort quits and the installer starts it again (Windows only). */
let updating = false
export async function installUpdate() {
  if (updating) throw new Error('Đang cập nhật rồi')
  updating = true
  try { await doInstall() } catch (e) { updating = false; throw e } // on success the app quits
}
async function doInstall() {
  tellAll({ t: 'note', s: `Máy chủ đang tải bản ${update?.latest ?? 'mới'}…` })
  const v: string = await zp.updateInstall()
  tellAll({ t: 'note', s: `Đang cài ZeroPort ${v} — máy chủ sẽ ngắt khoảng 1 phút rồi tự kết nối lại`, ms: 15_000 })
}

let unsaved = false, saveTimer: ReturnType<typeof setTimeout> | undefined
/** True while the settings could not be written: they are in force, but would be lost if the app quit now. */
export const saveFailed = () => unsaved
/**
 * Never throws: another program (antivirus, backup) may hold the file for a while. That must not stop the host from
 * starting, nor let a revoked device come back after a restart, so it is tried again until it works.
 */
async function save(again = false) {
  clearTimeout(saveTimer)
  try { await zp.cfgSet(cfg); unsaved = false } catch (e) {
    console.warn('settings not saved, trying again', e)
    unsaved = true
    saveTimer = setTimeout(() => void save(true), 3000)
  }
  if (!again || !unsaved) onChange()
}

/** Creates a slot for a new controller and returns what to show (QR/link/code). */
export async function newPairing(name: string) {
  const p = { hostId: cfg.hostId, devId: b64(rand(8)), secret: b64(rand(32)), lan: await zp.lanAddrs() }
  cfg.devices.push({ devId: p.devId, name, secret: p.secret, added: Date.now() })
  await save()
  return { code: pairingCode(p), link: pairingLink(p) }
}

export async function revoke(devId: string) {
  cfg.devices = cfg.devices.filter((d) => d.devId !== devId)
  keyCache.delete(devId)
  otpGrace.delete(devId)
  for (const s of sessions.values()) if (s.dev.devId === devId) end(s)
  await save()
}

/** `ice` is a JSON array of RTCIceServer (TURN credentials live only here, never in the public controller). */
export async function updateSettings(name: string, ice: string, lockOnEnd: boolean) {
  const servers = ice.trim() ? JSON.parse(ice) : undefined
  if (servers && !(Array.isArray(servers) && servers.every((x) => x && x.urls))) throw new Error('ICE servers phải là mảng JSON các { urls, username?, credential? }')
  new RTCPeerConnection({ iceServers: servers }).close() // throws on what WebRTC refuses: saved, it would lock every device out
  cfg.name = name || cfg.name
  cfg.iceServers = servers
  cfg.lockOnEnd = lockOnEnd
  await save()
}

/** New TOTP secret for the setup dialog; nothing is stored until `totpEnable` sees a valid code from the app. */
export function totpBegin() {
  const secret = base32(rand(20))
  return { secret, uri: otpauthUri(secret, cfg.name) }
}
export async function totpEnable(secret: string, code: string) {
  const step = await verifyTotp(secret, code.replace(/\s/g, ''))
  if (step < 0) return false
  cfg.totp = { secret, last: step }
  otpGrace.clear()
  await save()
  return true
}
export async function totpDisable() { cfg.totp = undefined; otpGrace.clear(); await save() }

// ---- signaling --------------------------------------------------------------------------------

let clockTold = 0
async function onSignal(env: Envelope) {
  if (env?.v !== 1 || env.to !== 'h' || typeof env.d !== 'string') return
  const dev = cfg.devices.find((d) => d.devId === env.d)
  if (!dev) return
  let keys = keyCache.get(dev.devId)
  if (!keys) keyCache.set(dev.devId, (keys = await deriveKeys(dev.secret, cfg.hostId)))
  const body = await open(keys.sig, cfg.hostId, env)
  if (!body || typeof body.sid !== 'string') return // forged or not for us: drop silently

  if (env.t === 'hello') {
    const now = Date.now()
    if (typeof body.ts !== 'number' || !Number.isFinite(body.ts) || seenSids.has(body.sid)) return // replayed
    if (Math.abs(now - body.ts) > 300_000) {
      // An old hello replayed, or one of the two clocks is wrong: tell ours, so that a real caller can call again with it.
      // At most one a second: whoever replays old ones must not make us talk.
      if (Math.abs(now - clockTold) < 1000) return
      clockTold = now
      return sig.send(await seal(keys.sig, cfg.hostId, dev.devId, 'c', 'bye', { sid: body.sid, now }))
    }
    for (const [k, ts] of seenSids) if (now - ts > 310_000) seenSids.delete(k)
    if (seenSids.size >= 2000) seenSids.delete(seenSids.keys().next().value!)
    seenSids.set(body.sid, now)
    // One pending handshake per device. Prompts for a 2FA code are kept: two windows of one device would otherwise take
    // turns closing each other's. Only the newest 3, so a device without the code cannot fill up the session limit.
    let asking = 0
    for (const s of [...sessions.values()].reverse()) if (s.dev.devId === dev.devId && !s.authed && !(s.otp && ++asking <= 3)) end(s)
    if (sessions.size >= 16) return
    await startSession(dev, keys, body.sid)
    return
  }
  const s = sessions.get(body.sid)
  if (!s || s.dev.devId !== dev.devId) return
  const addIce = (c: RTCIceCandidateInit) => s.pc.addIceCandidate(c).catch(() => {})
  if (env.t === 'answer') {
    if (typeof body.sdp !== 'string' || s.pc.remoteDescription) return
    try { await s.pc.setRemoteDescription({ type: 'answer', sdp: body.sdp }) } catch { end(s); return }
    if (!sessions.has(body.sid)) return
    for (const c of s.ice.splice(0)) await addIce(c)
  } else if (env.t === 'ice') s.pc.remoteDescription ? await addIce(body.c) : s.ice.push(body.c)
  else if (env.t === 'bye') end(s)
}

async function startSession(dev: Device, keys: Keys, sid: string) {
  const iceServers = cfg.iceServers?.length ? cfg.iceServers : STUN
  const pc = new RTCPeerConnection({ iceServers })
  const send = async (t: SigType, body: object) => sig.send(await seal(keys.sig, cfg.hostId, dev.devId, 'c', t, { sid, ...body }))
  const ctl = pc.createDataChannel('ctl')
  const mv = pc.createDataChannel('mv', { ordered: false, maxRetransmits: 0 })
  const file = pc.createDataChannel('file')
  const tcpCh = pc.createDataChannel('tcp')
  // Media lines are negotiated up front with no track; tracks are attached only after auth succeeds.
  const video = pc.addTransceiver('video', { direction: 'sendonly' }).sender
  const audio = pc.addTransceiver('audio', { direction: 'sendonly' }).sender
  const s: Session = { sid, dev, keys, pc, ctl, nh: rand(32), authed: false, held: new Set(), video, audio, tcpCh, ice: [], q: {} }
  sessions.set(sid, s)

  pc.onicecandidate = (e) => { if (e.candidate) void send('ice', { c: e.candidate.toJSON() }) }
  pc.onconnectionstatechange = () => {
    clearTimeout(s.timer)
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') end(s)
    else if (pc.connectionState === 'disconnected') s.timer = setTimeout(() => end(s), 15_000)
  }
  ctl.onopen = () => {
    ctl.send(JSON.stringify({ t: 'chal', nh: b64(s.nh) }))
    setTimeout(() => { if (!s.authed && !s.otp) end(s) }, 10_000)
  }
  ctl.onmessage = (e) => void Promise.resolve().then(() => onCtl(s, file, JSON.parse(e.data))).catch((err) => { console.error(err); end(s) })
  mv.onmessage = (e) => { if (s.authed) try { input(s, JSON.parse(e.data)) } catch {} }
  setTimeout(() => { if (pc.connectionState !== 'connected') end(s) }, 30_000)

  try {
    const offer = await pc.createOffer()
    if (!sessions.has(sid)) return
    await pc.setLocalDescription(offer)
    if (!sessions.has(sid)) return
    await send('offer', { sdp: pc.localDescription!.sdp, ice: iceServers })
  } catch (err) {
    end(s)
    throw err
  }
}

function end(s: Session) {
  if (!sessions.delete(s.sid)) return
  clearTimeout(s.timer)
  for (const h of s.held) { // never leave a key or button stuck down on the host
    if (h.startsWith('b')) zp.input({ t: 'mb', b: +h.slice(1), d: 0 })
    else zp.input({ t: 'k', c: h, d: 0 })
  }
  if (s.term) zp.termClose(s.sid)
  if (s.tunnel) zp.tcpCloseAll(s.sid)
  if (s.otpOk && cfg.totp) otpGrace.set(s.dev.devId, Date.now() + OTP_GRACE_MS)
  if (s.log && !authed().some((o) => o.log === s.log)) { s.log.to = Date.now(); void save() }
  s.pc.close()
  dropCopy(s)
  releaseCapture()
  if (s.authed && !authed().length) {
    // Nobody is watching any more: never leave the screen blacked out or the local keyboard frozen.
    if (privacy.privacy) void zp.privacy(false).then((p: typeof privacy) => (privacy = p))
    void zp.annotate({ close: true })
    // Delayed: a viewer that only reconnects (network change, wall → full session, codec switch) must not find a
    // lock screen, which this version cannot control.
    clearTimeout(lockTimer)
    if (cfg.lockOnEnd) lockTimer = setTimeout(() => { if (!authed().length) void zp.power('lock').catch(console.warn) }, 8000)
  }
  syncSessions()
}

function syncSessions() {
  const n = authed().length
  zp.sessionCount(n)
  void watchClipboard(n > 0)
  onChange()
}

// ---- data channel -----------------------------------------------------------------------------

async function onCtl(s: Session, file: RTCDataChannel, m: Ctl) {
  if (!s.authed) {
    if (s.otp) return void (m.t === 'otp' && (await checkOtp(s, file, String(m.code ?? ''))))
    if (m.t !== 'auth') return
    const fpH = fingerprint(s.pc.localDescription!.sdp), fpC = fingerprint(s.pc.remoteDescription!.sdp)
    const nc = unb64(String(m.nc)) // throws on garbage → caller ends the session
    if (nc.length !== 32 || !(await authVerify(s.keys.auth, String(m.mac), 'c2h', s.nh, nc, fpH, fpC, s.sid))) return end(s)
    const needOtp = !!cfg.totp && !((otpGrace.get(s.dev.devId) ?? 0) > Date.now())
    tell(s, { t: 'ok', mac: await authMac(s.keys.auth, 'h2c', nc, s.nh, fpH, fpC, s.sid), ...(needOtp ? { otp: 1 } : {}) })
    if (!needOtp) return admit(s, file)
    s.otp = { tries: 0 }
    setTimeout(() => { if (!s.authed) end(s) }, 180_000)
    return
  }
  if (INPUT_TYPES.has(m.t)) return input(s, m as Input)
  if (!Object.hasOwn(handlers, m.t)) return
  // A failed command (no display to capture, picker error…) is reported, not a reason to drop an authenticated session.
  try { await handlers[m.t](s, m) } catch (e: any) { console.warn(m.t, e); tell(s, { t: 'note', s: `Lệnh “${m.t}” thất bại: ${e?.message ?? e}` }) }
}

async function checkOtp(s: Session, file: RTCDataChannel, code: string) {
  if (!cfg.totp) {
    s.otp = undefined
    tell(s, { t: 'otp', ok: 1 })
    return admit(s, file)
  }
  const now = Date.now()
  otpFails = otpFails.filter((t) => now - t < 15 * 60_000)
  // Global brake: 10 wrong codes in 15 minutes (any device) and every attempt is refused until they age out.
  if (otpFails.length >= 10) return tell(s, { t: 'otp', bad: 1, msg: 'Sai quá nhiều lần — thử lại sau 15 phút' })
  let step = await verifyTotp(cfg.totp.secret, code, cfg.totp.last)
  if (!s.otp || !sessions.has(s.sid)) return // ended, or another message already passed while we were checking
  if (!cfg.totp) {
    s.otp = undefined
    tell(s, { t: 'otp', ok: 1 })
    return admit(s, file)
  }
  if (step <= cfg.totp.last) step = -1 // a parallel session used this code meanwhile
  if (step < 0) {
    otpFails.push(now)
    if (++s.otp!.tries >= 5) return end(s)
    // Typical right after switching 2FA on: the app still shows the code that was just used for it.
    const used = (await verifyTotp(cfg.totp.secret, code)) >= 0
    return tell(s, { t: 'otp', bad: 1, ...(used ? { msg: 'Mã này đã được dùng — chờ mã kế tiếp rồi nhập lại' } : {}) })
  }
  cfg.totp.last = step
  void save()
  s.otp = undefined
  tell(s, { t: 'otp', ok: 1 })
  await admit(s, file)
}

/** Fully authenticated: from here on what the controller sends reaches the machine (files, input, clipboard). */
async function admit(s: Session, file: RTCDataChannel) {
  clearTimeout(lockTimer)
  s.authed = true
  s.otpOk = !!cfg.totp
  s.dev.seen = Date.now()
  logStart(s)
  s.files = makeTransfer(file, openSink, (dir, name, done, size) => {
    if (done >= size || done % (1 << 20) < 16 * 1024) tell(s, { t: 'xfer', dir: dir === 'up' ? 'down' : 'up', name, done, size })
  }, (name, err) => tell(s, { t: 'note', s: `Máy chủ không lưu được “${name}”: ${err?.message ?? err}`, ms: 10_000 }))
  if (s.tcpCh) s.tunnel = makeTunnel(s.tcpCh, {
    onOpen: (id, port) => zp.tcpHostOpen(s.sid, id, port),
    onData: (id, bytes) => zp.tcpHostSend(s.sid, id, bytes),
    onClose: (id) => zp.tcpHostDrop(s.sid, id),
  })
  // No permission to record the screen (macOS asks again after every update), no display…: say so and keep the session,
  // files and the terminal still work. Ending it looked like a dead host to the viewer, which then retried for ever.
  await attachMedia(s).catch((e) => {
    console.warn('attachMedia', e)
    tell(s, { t: 'note', ms: 20_000, s: zp.platform === 'darwin'
      ? 'Máy chủ chưa quay được màn hình. Trên máy đó, mở Cài đặt hệ thống → Quyền riêng tư & Bảo mật → Ghi màn hình, bật ZeroPort rồi mở lại ZeroPort.'
      : `Máy chủ không quay được màn hình: ${e?.message ?? e}` })
    if (zp.platform !== 'darwin') recover(5000) // there the permission only counts after a restart of the app
  })
  if (!sessions.has(s.sid)) return
  const [macs, lan, displays] = await Promise.all([zp.macs(), zp.lanAddrs(), zp.displays()])
  if (!sessions.has(s.sid)) return
  tell(s, { t: 'state', name: cfg.name, platform: zp.platform, locked, ...privacy, macs, lan, ...displays, ...(update ? { update } : {}) })
  syncSessions()
  void save()
}

/**
 * One log line per visit: a phone that drops and reconnects within a minute (background, network change, codec
 * switch) continues its line and is not announced again.
 */
function logStart(s: Session) {
  const now = Date.now(), log = (cfg.log ??= [])
  const open = log.find((e) => e.devId === s.dev.devId && (e.to === undefined || now - e.to < 60_000))
  if (open) { open.to = undefined; s.log = open; return }
  log.unshift((s.log = { devId: s.dev.devId, dev: s.dev.name, from: now }))
  log.length = Math.min(log.length, LOG_MAX)
  zp.notify(`${s.dev.name} đang điều khiển máy này`)
}

function input(s: Session, m: Input) {
  if (!INPUT_TYPES.has(m.t)) return
  if (m.t === 'k') m.d ? s.held.add(m.c) : s.held.delete(m.c)
  if (m.t === 'mb') {
    m.d ? s.held.add('b' + m.b) : s.held.delete('b' + m.b)
    // Resent after a loss, a press arrives when newer moves have already been applied: go back to where it happened.
    if (typeof m.x === 'number' && typeof m.y === 'number') zp.input({ t: 'mm', x: m.x, y: m.y })
  }
  zp.input(m)
}

const num = (v: unknown, lo: number, hi: number) => (typeof v === 'number' && isFinite(v) ? Math.min(hi, Math.max(lo, v)) : undefined)

/** Post-auth control messages other than input. */
const handlers: Record<string, (s: Session, m: Ctl) => unknown> = {
  async display(_s, m) {
    await zp.selectDisplay(String(m.id))
    await recapture()
    tellAll({ t: 'state', ...(await zp.displays()) })
  },
  quality: (s, m) => {
    s.q = { kbps: num(m.kbps, 200, 50_000), fps: num(m.fps, 5, 120), scale: num(m.scale, 1, 4), smooth: !!m.smooth }
    return tune(s)
  },
  clip(s, m) {
    clipSeq++
    clipLast = String(m.s ?? '').slice(0, CLIP_MAX)
    zp.clipWrite(clipLast)
    for (const o of authed()) if (o !== s) tell(o, { t: 'clip', s: clipLast }) // watchClipboard skips what came from a viewer
  },
  /** The viewer asks for files: a native picker opens on this screen, which the viewer operates remotely. */
  async pull(s) {
    const files = await zp.filePick()
    try {
      for (const f of files) { // one that cannot be read must not hold back the others
        try { await (f.error ? Promise.reject(new Error(f.error)) : s.files!.send(f.name, f.size, (o, n) => zp.fileRead(f.id, o, n))) } catch (e: any) {
          if (e?.stopped) break
          tell(s, { t: 'note', s: `Máy chủ không gửi được “${f.name}”: ${e?.message ?? e}`, ms: 10_000 })
        }
      }
    }
    finally { for (const f of files) if (!f.error) void zp.fileDone(f.id) } // also the ones never sent because the viewer left
  },
  pullStop: (s) => s.files?.stop(),
  /** lock | logoff | restart | shutdown — the controller asks for confirmation before sending. */
  async power(s, m) {
    try { await zp.power(String(m.cmd)); tell(s, { t: 'note', s: 'Đã gửi lệnh' }) } catch (e: any) { tell(s, { t: 'note', s: `Lệnh thất bại: ${e?.message ?? e}` }) }
  },
  async sysinfo(s) { tell(s, { t: 'sysinfo', ...(await zp.sysInfo()) }) },
  async kill(s, m) {
    try { await zp.kill(m.pid) } catch (e: any) { tell(s, { t: 'note', s: `Không kết thúc được: ${e?.message ?? e}` }) }
    tell(s, { t: 'sysinfo', ...(await zp.sysInfo()) })
  },
  async privacy(_s, m) {
    privacy = await zp.privacy(!!m.on)
    tellAll({ t: 'state', ...privacy })
  },
  async term(s, m) {
    if (m.open) { s.term = true; s.termOut = ''; s.termExit = undefined; await zp.termOpen(s.sid) } // flag first: input sent right behind `open` must not be dropped
    else if (m.close) { zp.termClose(s.sid); s.term = false; s.termOut = ''; s.termExit = undefined }
    else if (s.term && typeof m.s === 'string') zp.termWrite(s.sid, m.s.slice(0, 64_000))
  },
  async wol(s, m) {
    const n = await zp.wake(m.macs)
    tell(s, { t: 'note', s: n ? `Đã gửi gói đánh thức (${n} địa chỉ MAC) vào mạng LAN của ${cfg.name}` : 'Không có địa chỉ MAC hợp lệ' })
  },
  anno: (_s, m) => void zp.annotate(m),
  /** Viewer's "Chiếu lên TV": list renderers, start or stop. The viewer sees this screen anyway; the TV only shows it. */
  async tv(s, m) {
    if (m.stop) await castStop()
    else if (typeof m.id === 'string') await castTo(m.id)
    else return tell(s, { t: 'tvs', list: await findTvs(), tv })
    tell(s, { t: 'tvs', tv })
  },
  update: () => installUpdate(),
}

// ---- clipboard --------------------------------------------------------------------------------

let clipLast = '', clipGen = 0, clipWatching = false, clipSeq = 0
let clipTimer: ReturnType<typeof setInterval> | undefined
async function watchClipboard(on: boolean) {
  if (!on) { ++clipGen; clipWatching = false; clearInterval(clipTimer); clipTimer = undefined; return }
  if (clipWatching) return
  clipWatching = true
  const gen = ++clipGen, seq = clipSeq
  const init: string = await zp.clipRead().catch(() => '')
  if (gen !== clipGen) return
  if (seq === clipSeq) clipLast = init // whatever is already there stays private until it changes
  // Electron has no clipboard-change event; a 1 s poll is cheap and only runs while someone is connected.
  clipTimer = setInterval(async () => {
    const seq = clipSeq, t: string = await zp.clipRead().catch(() => '')
    if (gen !== clipGen || seq !== clipSeq || !t || t === clipLast) return // seq: a viewer's text came in meanwhile, what was read is the older one
    clipLast = t
    if (t.length > CLIP_MAX) return tellAll({ t: 'note', s: 'Chữ vừa chép trên máy chủ quá dài nên không gửi sang được — hãy lưu thành tệp rồi lấy tệp đó', ms: 8000 })
    tellAll({ t: 'clip', s: t })
  }, 1000)
}

// ---- capture ----------------------------------------------------------------------------------

async function grab() {
  // Electron's display-media handler (electron/main.js) picks the screen; no picker is shown.
  return navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: 60 } },
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  }).catch(() => navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 60 } } })) // no system audio available
}

const live = () => capture?.getVideoTracks()[0].readyState === 'live'
const stopAll = (c: MediaStream | null) => c?.getTracks().forEach((t) => t.stop())

let recoverTimer: ReturnType<typeof setTimeout> | undefined
/** Moves the viewers to a new capture, trying until there is one (a display may take a while to come back) or nobody is left. */
function recover(ms: number, dead?: MediaStream) {
  clearTimeout(recoverTimer)
  recoverTimer = setTimeout(() => {
    if (!sessions.size && !tv) return
    if (moving) return recover(5000, dead) // somebody is switching the display just now: look again when that is over
    recapture(!!dead && dead === capture).then(async () => tellAll({ t: 'state', ...(await zp.displays()) })).catch((e) => {
      console.warn('recapture', e)
      tellAll({ t: 'state', picture: false }) // every time: somebody may have connected since
      if (ms < 5000) tellAll({ t: 'note', ms: 8000, s: 'Máy chủ mất hình — đang thử lấy lại…' })
      recover(5000, dead)
    })
  }, ms)
}

let grabbing: Promise<MediaStream> | null = null
/** Starts a new capture as the shared one. Callers that overlap get the same one: a second would never be stopped. */
const grabShared = () => (grabbing ??= grab().then((c) => {
  // The display was unplugged or its driver restarted. Delayed, so a capture that keeps dying cannot spin.
  c.getVideoTracks()[0].onended = () => recover(1000, c)
  return (capture = c)
}).finally(() => { grabbing = null }))

/** The shared capture, started if there is none or if it died. After awaiting it, a caller nobody needs any more calls releaseCapture. */
async function acquire() {
  if (live()) return capture!
  stopAll(capture)
  return grabShared()
}

function releaseCapture() {
  if (sessions.size || tv || wantRec || !capture) return
  stopAll(capture)
  capture = null
}

// ---- cast to TV -------------------------------------------------------------------------------

export const findTvs = (): Promise<{ id: string; name: string }[]> => zp.tvFind()

let castGen = 0
export async function castTo(id: string) {
  const gen = ++castGen
  await acquire() // before the TV asks for the stream
  if (gen !== castGen) { releaseCapture(); throw new Error('Đã huỷ') }
  let name: string
  try {
    name = await zp.castStart(id)
  } catch (e) {
    if (gen === castGen) {
      // electron/cast.js start() already stopped any previous TV before failing.
      if (tv) { tv = null; onChange(); tellAll({ t: 'tvs', tv }) }
      releaseCapture()
    }
    throw e
  }
  if (gen !== castGen) { releaseCapture(); return }
  tv = { id, name }
  watchTv()
  onChange()
  tellAll({ t: 'tvs', tv })
}

let tvTimer: ReturnType<typeof setTimeout> | undefined
/**
 * A TV that is switched off, or stopped with its own remote, only closes the stream. It may also be probing and come
 * back: with no stream for 30 s the cast is over, or the screen would be captured for nobody.
 */
function watchTv() {
  const gen = castGen
  clearTimeout(tvTimer)
  tvTimer = setTimeout(() => {
    if (gen !== castGen || !tv || wantRec) return
    tellAll({ t: 'note', s: `${tv.name} đã ngừng nhận hình — đã dừng chiếu`, ms: 8000 })
    void castStop().catch(() => {})
  }, 30_000)
}

export async function castStop() {
  ++castGen
  tv = null
  rec?.stop()
  rec = null
  wantRec = 0
  releaseCapture()
  onChange()
  tellAll({ t: 'tvs', tv })
  await zp.castStop()
}

let rec: { id: number; src: MediaStream; stop(): void } | null = null
/** The recording the TV currently wants; an older record() still waiting on capture/play gives up. */
let wantRec = 0
/** H.264 in fragmented MP4 is what DLNA TVs play; AAC audio when the platform can encode it. */
const TV_TYPES = ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1.640028', 'video/mp4']

/**
 * The TV opened the stream (`id` = that HTTP response): record from the start so it gets an init segment first.
 * Measured: a still desktop yields no new capture frames, so no keyframe, so the MP4 muxer (one fragment per
 * keyframe) wrote nothing after the header and the TV got 771 bytes in 4 s. Repainting a canvas at 30 fps keeps
 * frames — and 1 s fragments — flowing; it also caps the TV stream at 1080p.
 */
async function record(id: number) {
  wantRec = id
  rec?.stop()
  rec = null
  let v: HTMLVideoElement | null = null
  let paint: ReturnType<typeof setInterval> | undefined
  let vt: MediaStreamTrack | null = null
  const cleanup = () => {
    clearInterval(paint)
    paint = undefined
    vt?.stop()
    vt = null
    if (v) { v.srcObject = null; v = null }
  }
  try {
    const src = await acquire()
    if (wantRec !== id) return releaseCapture()
    const type = TV_TYPES.find((t) => MediaRecorder.isTypeSupported(t))
    if (!type) throw new Error('Máy này không ghi được H.264/MP4 để chiếu lên TV')
    v = document.createElement('video')
    v.muted = true
    v.srcObject = new MediaStream(src.getVideoTracks())
    await v.play()
    if (wantRec !== id) { cleanup(); return releaseCapture() }
    const k = Math.min(1, 1920 / v.videoWidth, 1080 / v.videoHeight)
    const even = (n: number) => Math.max(2, Math.round(n * k / 2) * 2)
    const c = Object.assign(document.createElement('canvas'), { width: even(v.videoWidth), height: even(v.videoHeight) })
    const g = c.getContext('2d')!
    const draw = () => { if (v) g.drawImage(v, 0, 0, c.width, c.height) }
    paint = setInterval(draw, 1000 / 30) // timers, not rAF: the window may be hidden
    draw()
    ;[vt] = c.captureStream(30).getVideoTracks()
    const stream = new MediaStream([vt, ...(type.includes('mp4a') ? src.getAudioTracks() : [])])
    const r = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 6_000_000, videoKeyFrameIntervalDuration: 1000 } as MediaRecorderOptions)
    let q = Promise.resolve() // chunks must reach the TV in order
    r.ondataavailable = (e) => { if (e.data.size) q = q.then(async () => zp.castData(id, new Uint8Array(await e.data.arrayBuffer()))).catch(() => {}) }
    r.onerror = () => {
      if (wantRec !== id && rec?.id !== id) return
      stopRecord(id)
      if (tv) void castStop().catch(() => {})
    }
    r.start(250)
    rec = { id, src, stop() { r.state !== 'inactive' && r.stop(); cleanup() } }
  } catch (err) {
    cleanup()
    if (rec?.id === id) rec = null
    if (wantRec === id) { wantRec = 0; releaseCapture() }
    throw err
  }
}

function stopRecord(id: number) {
  if (rec?.id === id) { rec.stop(); rec = null }
  if (wantRec !== id) return
  wantRec = 0
  if (tv) watchTv()
  releaseCapture() // the TV hung up before the cast was under way and nobody is watching
}

/** A copy left running would keep the screen capture alive. */
function dropCopy(s: Session) {
  s.copy?.stop()
  s.copy = undefined
}

async function attachMedia(s: Session) {
  const src = await acquire()
  if (!sessions.has(s.sid)) return releaseCapture() // left while the capture was starting
  const [vt] = src.getVideoTracks(), [at] = src.getAudioTracks()
  // Measured on Electron 45 (Windows): with 'detail' H.264 text stays blurred (27 dB PSNR after 8 s, 'motion': 44 dB at
  // about 0.5 Mbps), AV1 is a little sharper with it at half the bitrate. The hint belongs to the track, which H.264
  // viewers share, and must not change during a session: the encoder then goes up to several Mbps on a still desktop.
  vt.contentHint = 'motion'
  dropCopy(s) // of the previous capture
  if (s.video.getParameters().codecs?.[0]?.mimeType.toLowerCase() === 'video/av1') {
    s.copy = vt.clone()
    s.copy.contentHint = 'detail'
  }
  await s.video.replaceTrack(s.copy ?? vt)
  s.src = src
  if (!sessions.has(s.sid)) return releaseCapture()
  const sound = at?.readyState === 'live'
  if (sound) await s.audio.replaceTrack(at)
  tell(s, { t: 'state', audio: sound, picture: true })
  if (!sessions.has(s.sid)) return releaseCapture()
  await tune(s)
}

let moving = 0
/** Moves everybody to a new capture. Without `fresh`, one that somebody else got running meanwhile will do. */
async function recapture(fresh = true) {
  moving++
  try {
    await grabbing?.catch(() => {}) // one already starting may still show the previous display
    const old = capture
    if (fresh || !live()) await grabShared()
    for (const s of authed()) if (s.src !== capture) await attachMedia(s).catch((e) => console.warn('attachMedia', e))
    if (old !== capture) stopAll(old)
    releaseCapture() // everybody may have left meanwhile
    // A recording cannot switch tracks mid-stream: hand the TV a fresh stream of the new display.
    if (tv && (old !== capture || rec && rec.src !== capture)) await castTo(tv.id).catch((e) => console.warn('recast', e))
  } finally { moving-- }
}

/** Bitrate/fps/sharpness of one viewer's stream. `smooth` favours frame rate over resolution. */
async function tune(s: Session) {
  const { video: sender, q } = s
  const p = sender.getParameters()
  if (!p.encodings?.length) return
  p.degradationPreference = q.smooth ? 'maintain-framerate' : 'maintain-resolution'
  Object.assign(p.encodings[0], {
    maxBitrate: (q.kbps ?? 8000) * 1000,
    maxFramerate: q.fps ?? 60,
    scaleResolutionDownBy: q.scale ?? 1,
    priority: 'high',
    networkPriority: 'high',
  })
  await sender.setParameters(p).catch(console.warn)
}
