// Video wall (P2): live view-only grid of multiple hosts simultaneously. Clicking any tile opens full control.
import { connect, type ConnState, type Remote } from './controller'
import type { HostEntry } from './store'

const root = document.getElementById('wall')!
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
let activeTeardown: (() => void) | null = null

export function openWall(hosts: HostEntry[], onPick: (h: HostEntry) => void, onClose: () => void) {
  activeTeardown?.()
  root.hidden = false
  root.innerHTML = `
    <div id="wall-bar">
      <strong>Tường màn hình (${hosts.length} máy)</strong>
      <button id="wall-close" class="danger">Đóng</button>
    </div>
    <div id="wall-grid">
      ${hosts.map((h, i) => `
        <div class="wtile" data-i="${i}" tabindex="0" role="button">
          <video autoplay playsinline muted disablepictureinpicture></video>
          <div class="wcap"><span class="dot wait"></span><span class="wname">${esc(h.name)}</span><span class="wstat">Đang kết nối…</span></div>
        </div>`).join('')}
    </div>`

  const videos: HTMLVideoElement[] = []
  const remotes: Remote[] = hosts.map((h, i) => {
    const tile = root.querySelector<HTMLElement>(`.wtile[data-i="${i}"]`)!
    const video = tile.querySelector('video')!
    videos.push(video)
    const stat = tile.querySelector('.wstat')!
    const dot = tile.querySelector('.dot')!
    let r: Remote | null = null
    let conn: ConnState = 'connecting', detail = '', locked = false, lost = false
    const paint = () => {
      const lockedNow = conn === 'connected' && locked
      const blank = conn === 'connected' && !locked && (lost || video.videoWidth === 0) // e.g. the host may not record its screen
      stat.textContent = lockedNow ? 'Màn hình khoá' : blank ? 'Chưa có hình' : detail || { connecting: 'Đang kết nối…', connected: 'Trực tuyến', offline: 'Ngoại tuyến', rejected: 'Bị từ chối', closed: 'Đã đóng', otp: 'Cần mã 2FA — bấm để mở' }[conn]
      dot.className = `dot ${blank || conn === 'connecting' ? 'wait' : conn === 'connected' && !locked ? 'on' : ''}`
    }
    video.onresize = video.onemptied = paint
    r = connect(h, {
      state(s, d) {
        conn = s; detail = d ?? ''
        if (s !== 'connected') locked = lost = false
        paint()
        if (s === 'connected') queueMicrotask(() => r?.send({ t: 'quality', kbps: 1200, fps: 15, scale: 2, smooth: true }))
      },
      stream(ms) { if (video.srcObject !== ms) video.srcObject = ms; void video.play().catch(() => {}) },
      file() {},
      ctl(m) {
        if (m.t === 'state' && typeof m.locked === 'boolean') { locked = m.locked; paint() }
        if (m.t === 'state' && typeof m.picture === 'boolean') { lost = !m.picture; paint() }
      },
    })
    tile.onclick = () => { teardown(); onPick(h) }
    tile.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); tile.click() } } // TV remote / keyboard
    return r
  })

  // Back (browser, phone, TV remote) leaves the wall instead of the app.
  history.pushState({ zp: 'wall' }, '')
  const back = () => { teardown(); onClose() }
  addEventListener('popstate', back)

  let tornDown = false
  function teardown() {
    if (tornDown) return
    tornDown = true
    if (activeTeardown === teardown) activeTeardown = null
    removeEventListener('popstate', back)
    if (history.state?.zp === 'wall') history.replaceState(null, '') // closed by a button or a pick: Back has nothing to undo
    remotes.forEach((r) => r.close())
    videos.forEach((v) => { v.srcObject = null })
    root.hidden = true
    root.innerHTML = ''
  }
  activeTeardown = teardown
  root.querySelector<HTMLElement>('#wall-close')!.onclick = () => { teardown(); onClose() }
}
