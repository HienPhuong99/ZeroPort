// Controller side of one remote session: signaling handshake, WebRTC, auth. UI lives in view.ts.
import { link } from './signal'
import { authMac, authVerify, b64, fingerprint, open, rand, seal, unb64, type Ctl, type Envelope, type Input, type SigType } from './proto'
import type { HostEntry } from './store'

export type ConnState = 'connecting' | 'connected' | 'offline' | 'rejected' | 'closed' | 'otp'

export interface Remote {
  send(m: Ctl | Input): void
  /** Lossy channel for pointer moves: newest wins, never queues behind a retransmit. */
  move(m: Input): void
  /** Answers the host's TOTP prompt (state 'otp'). */
  otp(code: string): void
  pc(): RTCPeerConnection | null
  close(): void
}

interface Events {
  state(s: ConnState, detail?: string): void
  stream(s: MediaStream): void
  ctl(m: Ctl): void
  /** The file-transfer channel of a new connection (see files.ts). */
  file(ch: RTCDataChannel): void
  /** Optional TCP tunnel channel (only used when the controller runs in Electron). */
  tcp?(ch: RTCDataChannel): void
}

const DISC_GRACE_MS = 15_000

export function connect(host: HostEntry, on: Events): Remote {
  const sig = link(host.hostId)
  sig.lan(host.devId, host.lan)
  let pc: RTCPeerConnection | null = null
  let ctl: RTCDataChannel | null = null, mv: RTCDataChannel | null = null
  let sid = '', closed = false, authed = false, tries = 0, otpWait = false, otpSent = false, otpNote = ''
  let retry: ReturnType<typeof setTimeout> | undefined
  let discTimer: ReturnType<typeof setTimeout> | undefined
  let pendingIce: RTCIceCandidateInit[] = []
  let nonce: { nh: Uint8Array; nc: Uint8Array } | null = null
  let dialedAt = 0
  let skew = 0 // host clock minus ours, known once the host has refused a hello for its time

  const sendFor = async (targetSid: string, t: SigType, body: object) =>
    sig.send(await seal(host.keys.sig, host.hostId, host.devId, 'h', t, { sid: targetSid, ...body }))

  function dial(initialState: ConnState = 'connecting') {
    if (closed) return
    if (!globalThis.RTCPeerConnection) return on.state('rejected', 'Trình duyệt này không có hoặc đang chặn WebRTC nên không kết nối được. Trên iPhone, hãy tắt Chế độ phong toả (Lockdown Mode) cho trang này.')
    teardown()
    sid = b64(rand(16))
    authed = false
    otpWait = false
    otpSent = false
    dialedAt = Date.now()
    on.state(initialState)
    void sendFor(sid, 'hello', { ts: Date.now() + skew })
    // No offer (host offline / asleep / signaling down) or no connection: try again with backoff.
    retry = setTimeout(() => dial('offline'), Math.min(4000 + tries++ * 2000, 15_000))
  }

  /** The host ended the session of the 2FA prompt (5 wrong codes, or no answer for 3 minutes): ask again, and say so. */
  function askAgain() {
    otpNote = 'Máy chủ đã đóng lượt nhập trước — nhập mã đang hiện trong ứng dụng xác thực.'
    dial('offline')
  }

  function teardown() {
    clearTimeout(retry)
    clearTimeout(discTimer)
    discTimer = undefined
    pc?.close()
    pc = ctl = mv = null
    pendingIce = []
    nonce = null
  }

  // Phones suspend WebRTC in the background and networks change: on return, reconnect at once instead of waiting for a timeout.
  const wake = () => {
    if (closed || document.visibilityState !== 'visible' || Date.now() - dialedAt < 5000) return
    if (!authed || pc?.connectionState !== 'connected') { tries = 0; dial() }
  }
  document.addEventListener('visibilitychange', wake)
  addEventListener('online', wake)

  const offMsg = sig.onMsg((env) => void onSignal(env).catch(console.error))

  async function onSignal(env: Envelope) {
    if (env?.v !== 1 || env.to !== 'c' || env.d !== host.devId) return
    const body = await open(host.keys.sig, host.hostId, env)
    if (!body || closed || body.sid !== sid) return
    const mySid = sid
    if (env.t === 'offer' && !pc && typeof body.sdp === 'string' && Array.isArray(body.ice)) await answer(body.sdp, body.ice, mySid)
    else if (env.t === 'bye' && !pc && Number.isFinite(body.now)) {
      const off = body.now - Date.now()
      if (Math.abs(off - skew) > 60_000) { skew = off; dial() } // else: the host refuses its own time, leave it to the backoff
    } else if (env.t === 'ice') pc?.remoteDescription ? await pc.addIceCandidate(body.c).catch(() => {}) : pendingIce.push(body.c)
  }

  async function answer(sdp: string, iceServers: RTCIceServer[], mySid: string) {
    const p = (pc = new RTCPeerConnection({ iceServers }))
    const stale = () => p !== pc || closed || mySid !== sid
    p.onicecandidate = (e) => { if (!stale() && e.candidate) void sendFor(mySid, 'ice', { c: e.candidate.toJSON() }) }
    const media = new MediaStream() // the host's tracks arrive without a stream id: collect video + audio into one
    p.ontrack = (e) => {
      if (stale()) return
      if ('jitterBufferTarget' in e.receiver) (e.receiver as any).jitterBufferTarget = 0 // lowest latency the browser allows
      media.addTrack(e.track)
      on.stream(media)
    }
    p.ondatachannel = ({ channel }) => {
      if (stale()) return
      if (channel.label === 'mv') mv = channel
      if (channel.label === 'file') on.file(channel)
      if (channel.label === 'tcp') on.tcp?.(channel)
      if (channel.label !== 'ctl') return
      ctl = channel
      channel.onmessage = (e) => {
        if (stale()) return
        void Promise.resolve().then(() => onCtl(JSON.parse(e.data), p, mySid)).catch(console.error)
      }
      channel.onclose = () => {
        if (stale()) return
        if (otpSent) askAgain()
        else if (authed && !otpWait) dial('offline')
      }
    }
    p.onconnectionstatechange = () => {
      if (stale()) return
      clearTimeout(discTimer)
      discTimer = undefined
      if (p.connectionState === 'failed' || p.connectionState === 'closed') dial()
      else if (p.connectionState === 'disconnected') discTimer = setTimeout(() => { if (!stale() && p.connectionState === 'disconnected') dial('offline') }, DISC_GRACE_MS)
    }
    try {
      await p.setRemoteDescription({ type: 'offer', sdp })
      if (stale()) return void p.close()
      preferCodecs(p, !!host.prefer444)
      const ans = await p.createAnswer()
      if (stale()) return void p.close()
      await p.setLocalDescription(ans)
      if (stale()) return void p.close()
      await sendFor(mySid, 'answer', { sdp: p.localDescription!.sdp })
      if (stale()) return void p.close()
      for (const c of pendingIce.splice(0)) {
        if (stale()) return void p.close()
        await p.addIceCandidate(c).catch(() => {})
      }
    } catch (err) {
      console.error('answer failed', err)
      p.close()
      if (p === pc) { pc = ctl = mv = null; pendingIce = [] }
    }
  }

  async function onCtl(m: Ctl, p: RTCPeerConnection, mySid: string) {
    const stale = () => p !== pc || closed || mySid !== sid || !ctl
    if (stale()) return
    const fpH = () => fingerprint(p.remoteDescription!.sdp), fpC = () => fingerprint(p.localDescription!.sdp)
    if (m.t === 'chal' && !authed) {
      if (!p.remoteDescription || !p.localDescription) return close()
      let nh: Uint8Array, fpHost: Uint8Array, fpCtl: Uint8Array
      try { nh = unb64(String(m.nh)); fpHost = fpH(); fpCtl = fpC() } catch { return close() }
      if (nh.length !== 32) return close()
      const nc = rand(32)
      nonce = { nh, nc }
      const mac = await authMac(host.keys.auth, 'c2h', nh, nc, fpHost, fpCtl, mySid)
      if (stale() || ctl!.readyState !== 'open') return
      ctl!.send(JSON.stringify({ t: 'auth', nc: b64(nc), mac }))
    } else if (m.t === 'ok' && !authed) {
      if (!p.remoteDescription || !p.localDescription) return close()
      const n = nonce
      let valid = false
      try { valid = !!n && (await authVerify(host.keys.auth, String(m.mac), 'h2c', n.nc, n.nh, fpH(), fpC(), mySid)) } catch { valid = false }
      if (stale()) return
      if (!valid) {
        close()
        return on.state('rejected', 'Máy chủ không chứng minh được danh tính — có thể bị nghe lén. Đã ngắt.')
      }
      authed = true
      tries = 0
      clearTimeout(retry)
      otpWait = !!m.otp
      on.state(otpWait ? 'otp' : 'connected', otpWait && otpNote ? otpNote : undefined)
      otpNote = ''
    } else if (m.t === 'otp' && otpWait) {
      otpSent = false
      if (m.ok) { otpWait = false; on.state('connected') }
      else on.state('otp', m.msg ? String(m.msg) : Math.abs(skew) > 60_000 ? `Sai mã. Giờ của hai máy lệch nhau khoảng ${Math.round(Math.abs(skew) / 60_000)} phút — máy chủ phải đúng giờ thì mã mới khớp.` : 'Sai mã, thử lại')
    } else if (authed && !otpWait) on.ctl(m)
  }

  function close() {
    if (closed) return
    closed = true
    if (sid) void sendFor(sid, 'bye', {})
    offMsg()
    offPresence()
    document.removeEventListener('visibilitychange', wake)
    removeEventListener('online', wake)
    teardown()
    on.state('closed')
  }

  dial()
  // The host came online after the last hello, which nobody got: say it again now, not when the wait is over.
  let was = sig.online
  const offPresence = sig.onPresence((on) => {
    const back = on && !was
    was = on
    if (back && !closed && (!pc || pc.connectionState === 'disconnected')) { tries = 0; dial() }
  })
  return {
    send: (m) => { if (authed && !otpWait && ctl?.readyState === 'open') ctl.send(JSON.stringify(m)) },
    move: (m) => { if (authed && !otpWait && mv?.readyState === 'open') mv.send(JSON.stringify(m)) },
    otp: (code) => {
      if (!otpWait) return
      if (ctl?.readyState !== 'open') return askAgain()
      otpSent = true
      ctl.send(JSON.stringify({ t: 'otp', code }))
    },
    pc: () => pc,
    close,
  }
}

/**
 * The sender uses the first codec in our answer. Default H.264 (hardware encode and decode); `prefer444` asks for AV1.
 * Measured on Electron 45: the sender offers only AV1 profile 0 and VP9 profiles 0/2, i.e. 4:2:0 — real 4:4:4 is
 * decodable but not encodable, so this mode is sold as "AV1", not "4:4:4". The full-chroma profiles stay ranked
 * first so a future build that can encode them is picked up without a code change.
 */
function preferCodecs(pc: RTCPeerConnection, prefer444: boolean) {
  const tx = pc.getTransceivers().find((t) => t.receiver.track.kind === 'video')
  const caps = RTCRtpReceiver.getCapabilities?.('video')?.codecs
  if (!tx?.setCodecPreferences || !caps) return
  const order = prefer444 ? ['video/av1', 'video/vp9', 'video/h264', 'video/vp8'] : ['video/h264', 'video/av1', 'video/vp9', 'video/vp8']
  const rank = (c: { mimeType: string; sdpFmtpLine?: string }) => {
    const mime = c.mimeType.toLowerCase(), fmtp = c.sdpFmtpLine ?? ''
    // Only these profiles carry full chroma: AV1 High (profile=1), VP9 profile 1 (8-bit) and 3 (10-bit).
    if (prefer444 && ((mime === 'video/av1' && /(^|;)profile=1/.test(fmtp)) || (mime === 'video/vp9' && /profile-id=[13]/.test(fmtp)))) return -1
    return order.indexOf(mime) >>> 0
  }
  try { tx.setCodecPreferences([...caps].sort((a, b) => rank(a) - rank(b))) } catch { /* keep browser default */ }
}
