// Video wall (P2): live view-only grid of multiple hosts simultaneously. Clicking any tile opens full control.
import { connect, type Remote } from './controller'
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
    r = connect(h, {
      state(s, detail) {
        stat.textContent = detail || { connecting: 'Đang kết nối…', connected: 'Trực tuyến', offline: 'Ngoại tuyến', rejected: 'Bị từ chối', closed: 'Đã đóng', otp: 'Cần mã 2FA — bấm để mở' }[s]
        dot.className = `dot ${s === 'connected' ? 'on' : s === 'connecting' ? 'wait' : ''}`
        if (s === 'connected') queueMicrotask(() => r?.send({ t: 'quality', kbps: 1200, fps: 15, scale: 2, smooth: true }))
      },
      stream(ms) { if (video.srcObject !== ms) video.srcObject = ms; void video.play().catch(() => {}) },
      file() {},
      ctl() {},
    })
    tile.onclick = () => { teardown(); onPick(h) }
    tile.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') tile.click() } // TV remote / keyboard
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
