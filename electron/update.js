// Self-update from this repo's GitHub Releases (Windows NSIS build only). The URL is fixed here, never taken from a
// viewer: an authenticated viewer can only say "update now", not "run this file".
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import os from 'node:os'
import { writeAtomic } from './atomic.js'

const API = 'https://api.github.com/repos/HienPhuong99/ZeroPort/releases/latest'
const API_TIMEOUT = 15_000, IDLE_TIMEOUT = 60_000

/** True when version `a` is newer than `b` ("0.2.10" > "0.2.9"). */
export function newer(a, b) {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number)
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0)
  return false
}

let cache = null, cachedAt = 0, installing = false
/** { latest, exe? } from GitHub, cached for an hour (the API allows 60 unauthenticated calls an hour). */
export async function latest(force = false) {
  if (!force && cache && Date.now() - cachedAt < 3600_000) return cache
  const r = await fetch(API, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'ZeroPort' },
    signal: AbortSignal.timeout(API_TIMEOUT),
  })
  if (!r.ok) throw new Error(`GitHub trả về ${r.status}`)
  const j = await r.json()
  const exe = j.assets?.find((a) => /^ZeroPort\.Setup\.[\d.]+\.exe$/.test(a.name))
  const tag = String(j.tag_name).replace(/^v/, '')
  // The version ends up in a file name and a command line: only plain x.y.z is accepted.
  if (!/^\d+\.\d+\.\d+$/.test(tag)) throw new Error(`Phiên bản lạ trên GitHub: ${tag.slice(0, 40)}`)
  cache = { latest: tag, exe: exe && { url: exe.browser_download_url, sha256: String(exe.digest ?? '').replace(/^sha256:/i, '').toLowerCase() } }
  cachedAt = Date.now()
  return cache
}

const canInstallExe = (exe) => !!exe && /^[0-9a-f]{64}$/.test(exe.sha256) && /^https:\/\//i.test(String(exe.url))

export async function check(current, packaged) {
  const l = await latest()
  return { current, latest: l.latest, available: newer(l.latest, current), auto: process.platform === 'win32' && packaged && canInstallExe(l.exe) }
}

export async function downloadWithIdleTimeout(url, idleMs = IDLE_TIMEOUT) {
  const ac = new AbortController()
  let timer, reader = null
  const bump = () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      const err = new DOMException('Quá thời gian tải bản cập nhật', 'TimeoutError')
      ac.abort(err)
      void reader?.cancel(err).catch(() => {})
    }, idleMs)
  }
  bump()
  try {
    const r = await fetch(url, { headers: { 'user-agent': 'ZeroPort' }, signal: ac.signal })
    if (!r.ok) throw new Error(`Tải thất bại: ${r.status}`)
    if (!r.body?.getReader) {
      const buf = Buffer.from(await r.arrayBuffer())
      if (ac.signal.aborted) throw ac.signal.reason
      return buf
    }
    reader = r.body.getReader()
    const chunks = []
    while (true) {
      bump()
      const { done, value } = await reader.read()
      if (ac.signal.aborted) throw ac.signal.reason
      if (done) break
      chunks.push(Buffer.from(value))
    }
    return Buffer.concat(chunks)
  } finally {
    clearTimeout(timer)
  }
}

/** Downloads the installer, checks GitHub's SHA-256, starts it silently and returns; the caller quits the app. */
export async function install(current) {
  if (installing) throw new Error('Đang tải và cài bản cập nhật')
  installing = true
  let spawned = false
  try {
    const l = await latest(true)
    if (!newer(l.latest, current)) throw new Error('Đang là bản mới nhất')
    if (!l.exe || !/^[0-9a-f]{64}$/.test(l.exe.sha256)) throw new Error('Bản phát hành không có tệp cài Windows kèm SHA-256')
    if (!/^https:\/\//i.test(String(l.exe.url))) throw new Error('URL bản cập nhật không hợp lệ')
    const buf = await downloadWithIdleTimeout(l.exe.url)
    if (createHash('sha256').update(buf).digest('hex') !== l.exe.sha256) throw new Error('SHA-256 không khớp — huỷ cập nhật')
    const file = join(os.tmpdir(), `ZeroPort-update-${l.latest}.exe`)
    await writeAtomic(file, () => buf)
    // NSIS (electron-builder): /S = silent, --updated = give the running app a moment to exit before killing it.
    // Its own --force-run restart (ExecShellAsUser) did nothing when tried here, so a detached cmd waits for the
    // installer and starts the app again, hidden in the tray like an autostart. (A detached PowerShell, having no
    // console, silently ran nothing.) The paths travel in environment variables: cmd expands %VAR% once (a `%` in a
    // folder name stays literal) and the quotes keep `&`, `^`, `(` literal — Windows paths cannot contain `"`.
    // Checked with a folder named `all & %OS% ^ ! z`.
    const line = '/d /s /c "start "" /wait "%ZP_SETUP%" /S --updated & start "" "%ZP_EXE%" --hidden"'
    spawn(process.env.ComSpec || 'cmd.exe', [line], {
      detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true,
      env: { ...process.env, ZP_SETUP: file, ZP_EXE: process.execPath },
    }).unref()
    spawned = true
    return l.latest
  } finally {
    if (!spawned) installing = false
  }
}
