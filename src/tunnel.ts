// Framed TCP-over-DataChannel multiplexor (P2, controller Electron ↔ host).
// Wire format: [type:1][connId:u32be][payload...]. Types: 1=OPEN(u16be port), 2=DATA, 3=CLOSE,
// 4=ACK(u32be: DATA bytes the program at the other end has taken). Versions up to 0.2.5 ignore ACK and never send it.
import { drained } from './files.ts'

export const T_OPEN = 1, T_DATA = 2, T_CLOSE = 3, T_ACK = 4
const CHUNK = 16 * 1024
// A data channel throws (and the bytes are gone) once ~16 MB is queued, which would silently corrupt a TCP stream.
const HIGH = 4 << 20
/** Bytes one connection may have on the way: beyond this the sender stops reading its socket until the far program catches up. */
const WINDOW = 16 << 20
/** ACKs are sent in lumps of this size: one per DATA frame crowds the channel and slows the transfer it is meant to help. */
const ACK_EVERY = 512 << 10

export interface TunnelHandlers {
  onOpen?(id: number, port: number): void
  /** The returned promise settles when the local program has taken the bytes (or is gone). */
  onData(id: number, bytes: Uint8Array): unknown
  onClose(id: number): void
}

export function frame(type: number, id: number, payload?: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(5 + (payload?.byteLength ?? 0))
  const dv = new DataView(out.buffer)
  dv.setUint8(0, type)
  dv.setUint32(1, id)
  if (payload?.byteLength) out.set(payload, 5)
  return out
}

function u32(n: number) {
  const p = new Uint8Array(4)
  new DataView(p.buffer).setUint32(0, n)
  return p
}

export function makeTunnel(ch: RTCDataChannel, h: TunnelHandlers) {
  ch.binaryType = 'arraybuffer'
  ch.bufferedAmountLowThreshold = HIGH / 2
  const unacked = new Map<number, number>(), taken = new Map<number, number>() // by connection: sent, received
  let acked = false, waiting: (() => void)[] = [] // `acked`: the peer reports what it took, so waiting for it is safe
  const wake = () => { waiting.splice(0).forEach((go) => go()) }
  ch.addEventListener?.('close', () => { unacked.clear(); taken.clear(); wake() })
  ch.onmessage = (e) => {
    if (!(e.data instanceof ArrayBuffer) || e.data.byteLength < 5) return
    const dv = new DataView(e.data)
    const type = dv.getUint8(0), id = dv.getUint32(1)
    if (type === T_OPEN && e.data.byteLength >= 7) h.onOpen?.(id, dv.getUint16(5))
    else if (type === T_DATA) {
      const n = e.data.byteLength - 5
      const ack = () => {
        if (ch.readyState !== 'open') return
        const sum = (taken.get(id) ?? 0) + n
        taken.set(id, sum < ACK_EVERY ? sum : 0)
        if (sum >= ACK_EVERY) void put(frame(T_ACK, id, u32(sum)))
      }
      Promise.resolve(h.onData(id, new Uint8Array(e.data, 5))).then(ack, ack)
    } else if (type === T_CLOSE) {
      taken.delete(id)
      h.onClose(id)
    } else if (type === T_ACK && e.data.byteLength >= 9) {
      acked = true
      const left = (unacked.get(id) ?? 0) - dv.getUint32(5)
      left > 0 ? unacked.set(id, left) : unacked.delete(id)
      wake()
    }
  }
  // One queue for all connections: frames keep their order (a CLOSE can never overtake the last DATA) and each
  // call resolves only once its bytes are in the channel with room to spare — callers use that as the signal
  // to read more from the socket (see tcpAck in electron/system.js). Waiting for ACKs happens outside this queue:
  // one slow connection must not hold up the others, nor the ACKs going back.
  let q: Promise<unknown> = Promise.resolve()
  const put = (...frames: Uint8Array<ArrayBuffer>[]) => (q = q.then(async () => {
    for (const f of frames) {
      if (ch.bufferedAmount > HIGH) await drained(ch)
      if (ch.readyState === 'open') ch.send(f)
    }
  }).catch(() => {}))
  return {
    open(id: number, port: number) {
      const p = new Uint8Array(2)
      new DataView(p.buffer).setUint16(0, port)
      return put(frame(T_OPEN, id, p))
    },
    async data(id: number, bytes: Uint8Array) {
      if (ch.readyState !== 'open') return
      const frames = []
      for (let o = 0; o < bytes.byteLength; o += CHUNK) frames.push(frame(T_DATA, id, bytes.subarray(o, o + CHUNK)))
      unacked.set(id, (unacked.get(id) ?? 0) + bytes.byteLength)
      await put(...frames)
      while (acked && ch.readyState === 'open' && (unacked.get(id) ?? 0) > WINDOW) await new Promise<void>((go) => waiting.push(go))
    },
    close(id: number) {
      unacked.delete(id)
      wake()
      return put(frame(T_CLOSE, id))
    },
  }
}
