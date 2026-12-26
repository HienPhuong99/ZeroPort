// File transfer over one ordered, reliable data channel. The two directions are independent:
// each is a JSON header string {name,size} followed by exactly `size` bytes of binary chunks.
// A sender that cannot go on sends the header again with size -1: every version drops the half file (up to 0.2.5 without telling the user).
const CHUNK = 16 * 1024 // safe message size in every browser
const BLOCK = 1 << 20 // read at once: Android opens the picked file again for every read, 65 ms each on an emulator
/** Bytes to queue on a data channel. Megabytes at once overrun a new connection: a mass of packets is lost and everything on it, input too, stands still for seconds. */
export const HIGH = 64 << 10

/** Resolves when the channel has room again, or is closed: waiting on a dead one would never end. */
export const drained = (ch: RTCDataChannel) => new Promise<void>((res) => {
  if (ch.readyState !== 'open') return res()
  const done = () => { ch.removeEventListener('bufferedamountlow', done); ch.removeEventListener('close', done); res() }
  ch.addEventListener('bufferedamountlow', done)
  ch.addEventListener('close', done)
})

export interface Sink { write(chunk: ArrayBuffer): Promise<unknown>; close(ok: boolean): Promise<unknown> }
export type Progress = (dir: 'up' | 'down', name: string, done: number, size: number) => void
export type Reader = (offset: number, length: number) => Promise<ArrayBuffer | Uint8Array>

/** `failed`: an incoming file could not be saved (disk full…); the rest of it is ignored. */
export function makeTransfer(ch: RTCDataChannel, open: (name: string, size: number) => Promise<Sink>, progress: Progress, failed?: (name: string, err: any) => void) {
  ch.binaryType = 'arraybuffer'
  ch.bufferedAmountLowThreshold = HIGH / 2
  let rx: { name: string; size: number; got: number; sink: Sink; stopped?: boolean } | null = null
  let name = ''
  // ponytail: chunks queue in memory if the disk is slower than the network; add receiver acks if that ever happens.
  let chain: Promise<unknown> = Promise.resolve()
  ch.onmessage = (e) => {
    chain = chain.then(() => onMsg(e.data)).catch(async (err) => {
      console.error('transfer failed', err)
      failed?.(name, err)
      await rx?.sink.close(false).catch(() => {})
      rx = null
    })
  }
  // The connection died mid-file: release the handle and delete the partial file.
  ch.addEventListener('close', () => { chain = chain.then(async () => { await rx?.sink.close(false).catch(() => {}); rx = null }) })
  async function onMsg(data: string | ArrayBuffer) {
    if (typeof data === 'string') {
      if (rx) await rx.sink.close(false) // the sender started over
      rx = null
      name = ''
      const h = JSON.parse(data), size = Number(h.size)
      name = String(h.name)
      if (!Number.isSafeInteger(size) || size < 0) throw new Error(size === -1 ? 'bên gửi dừng giữa chừng' : 'bad header')
      rx = { name, size, got: 0, sink: await open(name, size) }
    } else if (rx) {
      if (rx.got + data.byteLength > rx.size) throw new Error('transfer size overflow')
      await rx.sink.write(data)
      rx.got += data.byteLength
    } else return
    if (rx.got >= rx.size) {
      const done = rx; rx = null
      await done.sink.close(done.got === done.size)
      progress('down', done.name, done.got, done.size)
    } else if (!rx.stopped) progress('down', rx.name, rx.got, rx.size)
  }

  let sending: Promise<unknown> = Promise.resolve(), queued = 0, stops = 0
  /** Queues one file; resolves when its last byte has been handed to the channel. */
  const send = (name: string, size: number, read: Reader) => {
    queued++
    const mine = stops, check = () => { if (mine !== stops) throw Object.assign(new Error('đã dừng'), { stopped: true }) }
    return (sending = sending.catch(() => {}).then(async () => {
      if (ch.readyState !== 'open') throw new Error('channel closed')
      check()
      ch.send(JSON.stringify({ name, size }))
      try {
        for (let at = 0, n; at < size; at += n) {
          n = Math.min(at ? BLOCK : CHUNK, size - at) // little at first: a file that cannot be read is found out at once
          const block = new Uint8Array(await read(at, n))
          if (block.length !== n) throw new Error('tệp bị cắt ngắn trong lúc gửi')
          for (let o = 0; o < block.length; o += CHUNK) {
            if (ch.bufferedAmount > HIGH) await drained(ch)
            if (ch.readyState !== 'open') throw new Error('channel closed')
            check()
            const chunk = block.subarray(o, o + CHUNK)
            ch.send(chunk)
            progress('up', name, at + o + chunk.length, size)
          }
        }
      } catch (err) {
        if (ch.readyState === 'open') ch.send(JSON.stringify({ name, size: -1 }))
        throw err
      }
      progress('up', name, size, size)
    }).finally(() => queued--))
  }
  /** Ends the file being sent and drops the queued ones; with `incoming` also the one arriving: its remaining bytes are ignored. */
  const stop = (incoming = false) => {
    stops++
    if (!incoming) return
    if (rx) rx.stopped = true // no more progress from what is still queued
    chain = chain.then(async () => { const r = rx; rx = null; await r?.sink.close(false).catch(() => {}) })
  }
  return { send, stop, busy: () => !!rx || queued > 0 }
}

const zp = (globalThis as any).zp
const zpAndroid = () => (globalThis as any).zpAndroid as {
  saveOpen(name: string, mime: string): number
  saveWrite(id: number, b64: string): boolean
  saveClose(id: number, ok: boolean): boolean
} | undefined

const ANDROID_CHUNK = 65_536

function toBase64(u: Uint8Array): string {
  const parts: string[] = []
  for (let i = 0; i < u.length; i += 8192) {
    parts.push(String.fromCharCode(...u.subarray(i, i + 8192)))
  }
  return btoa(parts.join(''))
}

/** Where received files go: straight to disk in desktop/Android apps, otherwise memory then a browser download. */
export async function openSink(name: string): Promise<Sink> {
  if (zp) {
    const id = await zp.fileOpen(name)
    return { write: (c) => zp.fileWrite(id, c), close: (ok) => zp.fileClose(id, ok) }
  }
  const android = zpAndroid()
  if (android) {
    const id = android.saveOpen(name, 'application/octet-stream')
    if (id < 0) throw new Error('android saveOpen failed')
    let closed = false
    return {
      write: async (c) => {
        const view = new Uint8Array(c)
        for (let o = 0; o < view.length; o += ANDROID_CHUNK) {
          if (!android.saveWrite(id, toBase64(view.subarray(o, o + ANDROID_CHUNK)))) throw new Error('android saveWrite failed')
        }
      },
      close: async (ok) => {
        if (closed) return
        closed = true
        if (!android.saveClose(id, ok) && ok) throw new Error('android saveClose failed')
      },
    }
  }
  // ponytail: whole file held in memory in browsers (fine to ~1 GB on desktop, less on phones); the desktop/Android apps stream.
  const parts: ArrayBuffer[] = []
  return {
    write: async (c) => void parts.push(c),
    close: async (ok) => { if (ok) await download(new Blob(parts), name) },
  }
}

export async function download(blob: Blob, name: string) {
  const android = zpAndroid()
  if (android) {
    // MediaRecorder types carry parameters ("video/webm;codecs=vp9,opus"); MediaStore wants the bare type.
    const id = android.saveOpen(name, blob.type.split(';')[0].trim() || 'application/octet-stream')
    if (id < 0) throw new Error('android saveOpen failed')
    let ok = false
    try {
      for (let o = 0; o < blob.size; o += ANDROID_CHUNK) {
        const chunk = new Uint8Array(await blob.slice(o, o + ANDROID_CHUNK).arrayBuffer())
        if (!android.saveWrite(id, toBase64(chunk))) throw new Error('android saveWrite failed')
      }
      ok = true
    } finally {
      if (!android.saveClose(id, ok) && ok) throw new Error('android saveClose failed')
    }
    return
  }
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: name })
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000)
}
