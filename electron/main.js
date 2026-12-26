// Electron main process: window + tray, screen-capture source selection, input injection, encrypted config.
// The renderer (src/) does all networking and WebRTC; this process only does what a web page cannot.
import { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, session, desktopCapturer, screen, safeStorage, powerSaveBlocker, powerMonitor, clipboard, dialog, Notification } from 'electron'
import { existsSync } from 'node:fs'
import { readFile, mkdir, open, unlink, rename } from 'node:fs/promises'
import { join, dirname, basename, parse } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import os from 'node:os'
import { inject } from './input.js'
import { writeAtomic } from './atomic.js'
import * as dpapi from './dpapi.js'
import * as sys from './system.js'
import * as upd from './update.js'
import * as lan from './lan.js'
import * as cast from './cast.js'

const dir = dirname(fileURLToPath(import.meta.url))
const dev = process.argv.includes('--dev')
const hidden = process.argv.includes('--hidden')
const noTray = process.argv.includes('--no-tray')
// A second profile lets two instances run side by side on one machine (testing host + controller).
const profile = process.argv.find((a) => a.startsWith('--profile='))?.slice(10)
if (profile) app.setPath('userData', join(app.getPath('userData'), `profile-${profile}`))
const localStateFile = () => join(app.getPath('userData'), 'Local State')
const hadLocalState = existsSync(localStateFile())

let win, tray, quitting = false, selected = '', rect = null, awake = -1, suspendBlocker = -1
const sendToWin = (ch, ...args) => {
  if (win && !win.isDestroyed() && !win.webContents?.isDestroyed?.()) win.webContents.send(ch, ...args)
}
const truncateUtf8 = (s, maxBytes) => {
  let out = '', n = 0
  for (const ch of s) {
    const b = Buffer.byteLength(ch)
    if (n + b > maxBytes) break
    out += ch; n += b
  }
  return out
}

// Real LAN addresses in ICE candidates instead of mDNS names: with no Internet there is no STUN, and a phone may not
// resolve .local names, so a plain host candidate is the only way the two can find each other.
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns')

if (!app.requestSingleInstanceLock()) app.quit()
else app.whenReady().then(start)

app.on('second-instance', () => { if (win && !win.isDestroyed()) { win.show(); win.focus() } })
app.on('before-quit', () => {
  quitting = true
  // Explicitly remove the OS tray icon (Shell_NotifyIcon NIM_DELETE on Windows) so fast shutdown leaves no ghost icon.
  if (tray && !tray.isDestroyed()) tray.destroy()
  tray = null
  setSessions(0)
  if (suspendBlocker >= 0) { powerSaveBlocker.stop(suspendBlocker); suspendBlocker = -1 }
  void cast.stop(); lan.stop(); sys.privacy(false); sys.termCloseAll(); void sys.annotate({ close: true }); sys.tcpCloseAll(); void cleanupFiles()
})
app.on('window-all-closed', () => {}) // keep serving from the tray
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => app.quit())
process.on('disconnect', () => app.quit())

function start() {
  selected = String(screen.getPrimaryDisplay().id)
  win = new BrowserWindow({
    width: 1120, height: 740, show: !hidden, backgroundColor: '#0b0f17', autoHideMenuBar: true,
    icon: join(dir, 'icon.png'),
    // The host keeps capturing and signaling while the window is hidden.
    webPreferences: { preload: join(dir, 'preload.cjs'), backgroundThrottling: false },
  })
  const baseUrl = dev ? 'http://localhost:5173/' : pathToFileURL(join(dir, '../dist/index.html')).href
  if (dev) win.loadURL(baseUrl)
  else win.loadFile(join(dir, '../dist/index.html'))
  win.on('close', (e) => { if (!quitting) { e.preventDefault(); win.hide() } })
  win.webContents.on('render-process-gone', () => {
    void cast.stop(); sys.privacy(false); sys.termCloseAll(); void sys.annotate({ close: true }); sys.tcpCloseAll(); void cleanupFiles()
    setSessions(0)
    // All networking lives in the page: without it this machine is unreachable until someone walks up to it.
    if (!quitting) setTimeout(() => { if (!quitting && !win.isDestroyed()) win.reload() }, 2000)
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!url.startsWith(baseUrl + '#c=') || !/^[A-Za-z0-9_-]{16,32}$/.test(url.slice((baseUrl + '#c=').length))) return { action: 'deny' }
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        width: 1120, height: 740, backgroundColor: '#0b0f17', autoHideMenuBar: true,
        icon: join(dir, 'icon.png'), webPreferences: { backgroundThrottling: false },
      },
    }
  })
  // The page holds on to a recording or a file under way (beforeunload in src/view.ts). Electron shows nothing by itself:
  // unanswered, the window would just not close. Quitting always goes through.
  win.webContents.on('will-prevent-unload', (e) => { if (quitting) e.preventDefault() })
  win.webContents.on('did-create-window', (child) => {
    child.webContents.on('will-prevent-unload', async (e) => {
      if (quitting) return e.preventDefault()
      const { response } = await dialog.showMessageBox(child, {
        type: 'warning', title: 'ZeroPort', buttons: ['Đóng luôn', 'Ở lại'], defaultId: 1, cancelId: 1, noLink: true,
        message: 'Đang ghi hình hoặc truyền tệp. Đóng bây giờ thì phần đang dở sẽ mất.',
      })
      if (response === 0 && !child.isDestroyed()) child.destroy()
    })
    child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    // The child's first load is itself a navigation: blocking everything left the window blank. Only our own page may load.
    child.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(baseUrl)) e.preventDefault() })
  })
  win.webContents.on('will-navigate', (e, url) => { if (url !== win.webContents.getURL()) e.preventDefault() }) // local UI only, never remote content; a reload is fine

  if (!noTray) {
    tray = new Tray(nativeImage.createFromPath(join(dir, 'icon.png')).resize({ width: 16, height: 16 }))
    tray.setToolTip('ZeroPort')
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Mở ZeroPort', click: () => { if (win && !win.isDestroyed()) win.show() } },
      { type: 'separator' },
      { label: 'Thoát', click: () => app.quit() },
    ]))
    tray.on('click', () => { if (win && !win.isDestroyed()) win.show() })
  }

  const ses = session.defaultSession
  const hostPerms = new Set(['media', 'display-capture'])
  const ctlPerms = new Set(['clipboard-read', 'clipboard-sanitized-write', 'fullscreen', 'pointerLock', 'keyboardLock'])
  ses.setPermissionRequestHandler((wc, perm, cb) => cb(ctlPerms.has(perm) || (wc === win.webContents && hostPerms.has(perm))))
  // getDisplayMedia() in the renderer lands here: hand over the selected screen, no picker.
  ses.setDisplayMediaRequestHandler(async (req, cb) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
      const video = sources.find((s) => s.display_id === selected) ?? sources[0]
      if (!video) return cb({})
      cb(req.audioRequested ? { video, audio: 'loopback' } : { video })
    } catch (err) {
      console.error('capture failed', err)
      try { cb({}) } catch {} // denies the request
    }
  })

  void lan.start((env) => sendToWin('lan', env), cast.serve)
  suspendBlocker = powerSaveBlocker.start('prevent-app-suspension') // a sleeping host is an unreachable host
  screen.on('display-metrics-changed', () => { rect = null })
  screen.on('display-removed', (_e, d) => {
    rect = null
    // Capture and mouse must fall back to the same screen.
    if (String(d.id) === selected) selected = String(screen.getPrimaryDisplay().id)
  })
  // The lock screen lives on a desktop this process cannot capture or control; tell viewers why the picture froze.
  powerMonitor.on('lock-screen', () => sendToWin('locked', true))
  powerMonitor.on('unlock-screen', () => sendToWin('locked', false))
}

// Bounds of the shared display in the units the OS input APIs want (see electron/input.js).
function shareRect() {
  if (rect) return rect
  const all = screen.getAllDisplays()
  const d = all.find((x) => String(x.id) === selected) ?? screen.getPrimaryDisplay()
  return (rect = process.platform === 'win32' ? screen.dipToScreenRect(null, d.bounds) : d.bounds)
}

const mine = (e) => e.sender === win?.webContents

ipcMain.on('input', (e, m) => {
  if (!mine(e)) return
  try { inject(m, shareRect()) } catch (err) { console.error('inject failed', err) }
})

ipcMain.on('sessions', (e, n) => { if (mine(e)) setSessions(n) })
function setSessions(n) {
  if (tray && !tray.isDestroyed()) tray.setToolTip(n ? `ZeroPort — đang được điều khiển (${n})` : 'ZeroPort')
  // Capture returns black frames once the display sleeps, so keep it on while someone is connected.
  if (n && awake < 0) awake = powerSaveBlocker.start('prevent-display-sleep')
  if (!n && awake >= 0) { powerSaveBlocker.stop(awake); awake = -1 }
}

ipcMain.handle('hostname', () => os.hostname())

ipcMain.handle('displays', () => ({
  display: selected,
  displays: screen.getAllDisplays().map((d, i) => ({
    id: String(d.id), label: d.label || `Màn hình ${i + 1}`,
    w: Math.round(d.size.width * d.scaleFactor), h: Math.round(d.size.height * d.scaleFactor),
  })),
}))

ipcMain.handle('display:select', (e, id) => {
  if (!mine(e) || !screen.getAllDisplays().some((d) => String(d.id) === id)) return
  selected = id; rect = null
  void sys.annotate({ close: true }) // the overlay sits on the old display; the next stroke reopens it on the new one
})

// Host identity and pairing secrets, encrypted at rest with the OS keystore (direct DPAPI on Windows, Keychain via safeStorage on macOS).
const cfgFile = () => join(app.getPath('userData'), 'host.bin')
const ZP1 = Buffer.from('zp1')
const isZp1 = (b) => b.length > 3 && b[0] === 0x7a && b[1] === 0x70 && b[2] === 0x31
const isV10 = (b) => b.length >= 3 && b[0] === 0x76 && b[1] === 0x31 && b[2] === 0x30
async function fileStat(p) {
  const fh = await open(p, 'r')
  try { return await fh.stat() } finally { await fh.close().catch(() => {}) }
}
// On Windows, Chromium flushes `Local State` lazily (~10s), so safeStorage `v10` writes can be orphaned if the app dies early.
// New Windows writes use direct DPAPI (`zp1`); legacy readable `v10` files are migrated in place on load.
const enc = async (s) => (process.platform === 'win32'
  ? Buffer.concat([ZP1, dpapi.protect(s)])
  : (safeStorage.encryptStringAsync ? safeStorage.encryptStringAsync(s) : safeStorage.encryptString(s)))
const dec = async (b) => (process.platform === 'win32' && isZp1(b)
  ? dpapi.unprotect(b.subarray(3))
  : (safeStorage.decryptStringAsync ? (await safeStorage.decryptStringAsync(b)).result : safeStorage.decryptString(b)))

ipcMain.handle('cfg:get', async (e) => {
  if (!mine(e)) return null
  let buf
  for (let i = 0; !buf; i++) {
    try { buf = await readFile(cfgFile()) } catch (err) {
      if (err.code === 'ENOENT') return null
      if (i >= 20 || !['EBUSY', 'EPERM', 'EACCES'].includes(err.code)) throw err
      await new Promise((r) => setTimeout(r, 500)) // held by another program, e.g. an antivirus scan after login
    }
  }
  // A file that exists but cannot be read must fail loudly: returning null would mint a new identity and drop every pairing.
  // Exception on Windows: legacy safeStorage `v10` files can be permanently orphaned if `Local State` was never flushed
  // before exit (missing at boot, or recreated only after `host.bin` was written on a subsequent launch).
  let decrypted = false
  try {
    const raw = await dec(buf)
    decrypted = true
    const parsed = JSON.parse(raw)
    if (process.platform === 'win32' && !isZp1(buf)) {
      await writeAtomic(cfgFile(), () => enc(raw)).catch(() => {})
    }
    return parsed
  } catch (err) {
    if (!decrypted && process.platform === 'win32' && isV10(buf)) {
      let orphaned = !hadLocalState
      if (!orphaned) {
        const [hs, ls] = await Promise.all([fileStat(cfgFile()), fileStat(localStateFile())]).catch(() => [null, null])
        if (hs && ls && ls.birthtimeMs - hs.mtimeMs > 1000) orphaned = true
      }
      if (orphaned) {
        const path = cfgFile()
        console.warn('host.bin orphaned without matching Local State; moving aside to host.bin.orphaned')
        await rename(path, `${path}.orphaned`).catch(() => unlink(path).catch(() => {}))
        return null
      }
    }
    throw err
  }
})

ipcMain.handle('cfg:set', async (e, cfg) => {
  if (!mine(e)) return
  await writeAtomic(cfgFile(), () => enc(JSON.stringify(cfg))) // a broken file would lose every pairing
})

ipcMain.handle('cfg:reset', async (e) => {
  if (!mine(e)) return
  await unlink(cfgFile()).catch((err) => { if (err.code !== 'ENOENT') throw err })
})

// ---- clipboard --------------------------------------------------------------------------------
ipcMain.handle('clip:read', (e) => (mine(e) ? clipboard.readText() : ''))
ipcMain.on('clip:write', (e, text) => { if (mine(e)) clipboard.writeText(String(text)) })

// ---- file transfer ----------------------------------------------------------------------------
// Incoming files land in Downloads/ZeroPort. Outgoing files are only ones picked in the native dialog on this screen.
const incoming = new Map(), outgoing = new Map()
let nextId = 0

ipcMain.handle('file:open', async (e, name) => {
  if (!mine(e)) return
  const dirOut = join(app.getPath('downloads'), 'ZeroPort')
  await mkdir(dirOut, { recursive: true })
  const clean = basename(String(name).replace(/[/\\<>:"|?*\x00-\x1f]/g, '_')).replace(/[. ]+$/, '').trim()
  const parsed = parse(clean)
  const rawExt = parsed.ext === '.' ? '' : parsed.ext.replace(/[. ]+$/, '')
  const ext = Buffer.byteLength(rawExt) <= 32 ? rawExt : ''
  const rawStem = parsed.name.replace(/[. ]+$/, '').trim()
  const baseStem = !rawStem || rawStem === '.' || rawStem === '..' || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(rawStem) ? 'file' : rawStem
  const stem = truncateUtf8(baseStem, 180 - Buffer.byteLength(ext)) || 'file'
  for (let i = 0; ; i++) { // never overwrite: "a.txt", "a (1).txt", ...
    const path = join(dirOut, `${stem}${i ? ` (${i})` : ''}${ext}`)
    try { incoming.set(++nextId, { fh: await open(path, 'wx'), path }); return nextId } catch (err) { if (err.code !== 'EEXIST') throw err }
  }
})
ipcMain.handle('file:write', async (e, id, chunk) => {
  if (!mine(e)) return
  const f = incoming.get(id)
  if (!f) throw new Error('bad file id')
  await f.fh.writeFile(Buffer.from(chunk)) // appends here, and unlike write() never stops halfway without an error
})
async function cleanupFiles() {
  for (const [id, f] of incoming) {
    incoming.delete(id)
    try { await f.fh.close() } catch {} finally { await unlink(f.path).catch(() => {}) }
  }
  for (const [id, fh] of outgoing) {
    outgoing.delete(id)
    await fh.close().catch(() => {})
  }
}

ipcMain.handle('file:close', async (e, id, ok) => {
  const f = incoming.get(id)
  if (!mine(e) || !f) return
  incoming.delete(id)
  let closed = false
  try { await f.fh.close(); closed = true } finally { if (!ok || !closed) await unlink(f.path).catch(() => {}) } // half a file is worse than none
  return f.path
})
ipcMain.handle('file:pick', async (e) => {
  if (!mine(e)) return []
  const { filePaths } = await dialog.showOpenDialog({ title: 'ZeroPort — chọn tệp để gửi', properties: ['openFile', 'multiSelections'] })
  return Promise.all(filePaths.map(async (path) => {
    let fh
    try {
      fh = await open(path, 'r')
      const size = (await fh.stat()).size
      const id = ++nextId
      outgoing.set(id, fh)
      return { id, name: basename(path), size }
    } catch (err) { // reported with its name: the other files still go, and are closed again afterwards
      await fh?.close().catch(() => {})
      return { name: basename(path), error: err.code === 'EBUSY' ? 'tệp đang được chương trình khác dùng' : err.message }
    }
  }))
})
ipcMain.handle('file:read', async (e, id, offset, length) => {
  if (!mine(e)) return
  const fh = outgoing.get(id)
  if (!fh || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0 || length > (1 << 20)) throw new Error('bad read')
  const buf = Buffer.alloc(length)
  const { bytesRead } = await fh.read(buf, 0, length, offset)
  return buf.subarray(0, bytesRead)
})
ipcMain.handle('file:done', async (e, id) => {
  if (!mine(e)) return
  const fh = outgoing.get(id)
  if (!fh) return
  outgoing.delete(id)
  await fh.close().catch(() => {})
})

// ---- M4: power, system info, privacy, shell, Wake-on-LAN (electron/system.js) ------------------
const guard = (fn) => (e, ...a) => { if (!mine(e)) throw new Error('denied'); return fn(...a) }
ipcMain.handle('sys:power', guard((cmd) => sys.power(String(cmd))))
ipcMain.handle('sys:info', guard(() => sys.sysInfo()))
ipcMain.handle('sys:kill', guard((pid) => sys.kill(pid)))
ipcMain.handle('sys:privacy', guard((on) => sys.privacy(!!on)))
ipcMain.handle('sys:macs', guard(() => sys.macs()))
ipcMain.handle('sys:wake', guard((list) => sys.wake(list)))
ipcMain.handle('term:open', guard((id) => sys.termOpen(String(id), (kind, data) => sendToWin('term', String(id), kind, data))))
ipcMain.on('term:write', (e, id, s) => { if (mine(e)) sys.termWrite(String(id), s) })
ipcMain.on('term:close', (e, id) => { if (mine(e)) sys.termClose(String(id)) })

const displayBounds = () => (screen.getAllDisplays().find((x) => String(x.id) === selected) ?? screen.getPrimaryDisplay()).bounds
ipcMain.handle('sys:annotate', guard((msg) => sys.annotate(msg, displayBounds())))
ipcMain.on('tcp:host:open', (e, sid, id, port) => { if (mine(e)) sys.tcpHostOpen(String(sid), id >>> 0, port | 0, (kind, cid, data) => sendToWin('tcp:host', String(sid), kind, cid, data)) })
ipcMain.handle('tcp:host:send', guard((sid, id, buf) => sys.tcpHostSend(String(sid), id >>> 0, buf)))
ipcMain.on('tcp:host:drop', (e, sid, id) => { if (mine(e)) sys.tcpHostDrop(String(sid), id >>> 0) })
ipcMain.handle('tcp:ctl:listen', guard((sid, lp, rp) => sys.tcpListen(String(sid), lp | 0, rp | 0, (kind, cid, data) => sendToWin('tcp:ctl', String(sid), kind, cid, data))))
ipcMain.on('tcp:ctl:unlisten', (e, sid, lp) => { if (mine(e)) sys.tcpUnlisten(String(sid), lp | 0) })
ipcMain.handle('tcp:ctl:send', guard((sid, id, buf) => sys.tcpCtlSend(String(sid), id >>> 0, buf)))
ipcMain.on('tcp:ctl:drop', (e, sid, id) => { if (mine(e)) sys.tcpCtlDrop(String(sid), id >>> 0) })
ipcMain.on('tcp:closeAll', (e, sid, connsOnly) => { if (mine(e)) sys.tcpCloseAll(sid ? String(sid) : undefined, !!connsOnly) })
ipcMain.on('tcp:ack', (e, sid, id) => { if (mine(e)) sys.tcpAck(String(sid), id >>> 0) })

// ---- notifications, self-update ---------------------------------------------------------------
ipcMain.on('notify', (e, body) => { if (mine(e) && Notification.isSupported()) new Notification({ title: 'ZeroPort', body: String(body).slice(0, 200) }).show() })
ipcMain.handle('update:check', guard(() => upd.check(app.getVersion(), app.isPackaged)))
ipcMain.handle('update:install', guard(async () => {
  if (process.platform !== 'win32' || !app.isPackaged) throw new Error('Tự cập nhật chỉ có ở bản cài Windows — trên Mac hãy tải DMG mới')
  const v = await upd.install(app.getVersion())
  setTimeout(() => app.quit(), 1500) // let the renderer tell viewers first; the installer waits for us to exit
  return v
}))

// ---- LAN signaling (electron/lan.js) ----------------------------------------------------------
ipcMain.on('lan:send', (e, env) => { if (mine(e)) lan.send(env) })
ipcMain.handle('lan:addrs', guard(() => lan.addrs()))

// ---- cast to TV (electron/cast.js): the renderer records the capture, this process serves it to the TV ------------
const recorder = { begin: (id) => sendToWin('cast', 'begin', id), end: (id) => sendToWin('cast', 'end', id) }
ipcMain.handle('cast:find', guard(() => cast.find()))
ipcMain.handle('cast:start', guard((id) => cast.start(String(id), lan.listening(), recorder)))
ipcMain.handle('cast:stop', guard(() => cast.stop()))
ipcMain.on('cast:data', (e, id, chunk) => { if (mine(e)) cast.data(id, chunk) })

// ---- settings ---------------------------------------------------------------------------------
// Only meaningful for the installed app: in development this would register electron.exe itself.
ipcMain.handle('autostart:get', () => app.isPackaged && app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin)
ipcMain.handle('autostart:set', (e, on) => { if (mine(e) && app.isPackaged) app.setLoginItemSettings({ openAtLogin: !!on, args: ['--hidden'] }) })
