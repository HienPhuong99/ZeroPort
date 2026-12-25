// Two real app instances on this machine, LAN only: pair, get a picture, send a file, forward a TCP port,
// survive a host page reload, pair again.
// Unlike e2e.mjs it needs no Internet and never touches the mouse or keyboard, so CI runs it on every pull request.
// Run: npm run smoke      (node scripts/smoke.mjs <dir> checks another built checkout)
import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import net from 'node:net'
import { randomBytes } from 'node:crypto'
import electron from 'electron'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const app = process.argv[2] ?? '.', data = await mkdtemp(join(tmpdir(), 'zp-smoke-')), procs = []

// Runs in the app's main process. Received files go to the temporary folder, not to the real Downloads. The app quits by
// itself when this script lets go of it or dies: a killed one leaves its tray icon behind on Windows.
const preload = join(data, 'preload.cjs')
await writeFile(preload, `const { app } = require('electron')
app.setPath('downloads', ${JSON.stringify(data)})
process.on('disconnect', () => app.quit())`)

async function launch(profile, port) {
  const p = spawn(electron, ['-r', preload, app, `--user-data-dir=${data}`, `--profile=${profile}`, `--remote-debugging-port=${port}`, '--hidden', '--no-tray',
    '--host-resolver-rules=MAP *.supabase.co ~NOTFOUND, MAP stun.* ~NOTFOUND'], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  procs.push(p)
  let page
  for (let i = 0; i < 100 && !page; i++) {
    page = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).then((l) => l.find((t) => t.type === 'page')).catch(() => {})
    if (!page) await sleep(300)
  }
  assert.ok(page, `${profile}: no page`)
  const ws = new WebSocket(page.webSocketDebuggerUrl), pending = new Map()
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
  ws.onmessage = (e) => { const m = JSON.parse(e.data); pending.get(m.id)?.(m); pending.delete(m.id) }
  let id = 0
  const cmd = (method, params = {}) => new Promise((res) => { pending.set(++id, res); ws.send(JSON.stringify({ id, method, params })) })
  const run = async (expression) => {
    const { result, error } = await cmd('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true })
    if (error || result.exceptionDetails) throw new Error(error?.message ?? result.exceptionDetails.exception?.description)
    return result.result.value
  }
  /** Drops files or folders of this machine on the page (DevTools event, the real mouse does not move). */
  run.drop = async (...files) => {
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      const { error } = await cmd('Input.dispatchDragEvent', { type, x: 300, y: 300, data: { items: [], files, dragOperationsMask: 1 } })
      if (error) throw new Error(error.message)
    }
  }
  run.reload = () => cmd('Page.reload')
  run.until = async (expression, what, ms = 30_000) => { // a page that is just reloading may throw: try again
    for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) { const v = await run(expression).catch(() => null); if (v) return v }
    throw new Error(`timed out waiting for ${what}`)
  }
  return run
}

const PICTURE = `document.querySelector('#veil')?.hidden === true && document.querySelector('#session video')?.videoWidth > 0`
const click = (sel) => `document.querySelector(${JSON.stringify(sel)}).click()`
const fill = (sel, v) => `document.querySelector(${JSON.stringify(sel)}).value = ${JSON.stringify(v)}`
const step = (s) => console.log(`${(process.uptime()).toFixed(1).padStart(6)}s  ${s}`)

/** The host makes a pairing code, the controller adds it. */
async function pair(host, ctl) {
  await host.until(`!!document.querySelector('[data-act=pair]')`, 'host panel')
  await host(click('[data-act=pair]'))
  await host.until(`!!document.querySelector('#dlg input')`, 'device name dialog')
  await host(`${fill('#dlg input', 'smoke')}; ${click('#dlg button.primary')}`)
  const code = await host.until(`document.querySelector('#dlg code')?.textContent`, 'pairing code')
  await host(click('#done'))
  await ctl.until(`!!document.querySelector('#add')`, 'controller home')
  await ctl(`${fill('#add input', code)}; document.querySelector('#add').requestSubmit()`)
}

async function terminal(ctl, word) {
  await ctl(`${fill('#term-in input', process.platform === 'win32' ? `echo tiếng-${word}-%OS%` : `echo tiếng-${word}-$((40+2))`)}; document.querySelector('#term-in').requestSubmit()`)
  await ctl.until(`document.querySelector('#term-out').textContent.includes('tiếng-${word}-${process.platform === 'win32' ? 'Windows_NT' : '42'}')`, `terminal: ${word}`, 10_000)
}

/** 8 MB through the forwarded port and back from an echo server behind the host: every byte, in order. */
async function echo(port, what) {
  const sent = randomBytes(8 << 20), back = []
  const sock = net.connect({ host: '127.0.0.1', port, allowHalfOpen: true })
  const done = new Promise((res, rej) => { sock.on('data', (d) => back.push(d)); sock.on('end', res); sock.on('error', rej); sock.setTimeout(30_000, () => rej(new Error('no data for 30 s'))) })
  sock.end(sent)
  await done.catch((e) => { throw new Error(`tunnel ${what}: ${e.message}`) }).finally(() => sock.destroy())
  assert.ok(Buffer.concat(back).equals(sent), `tunnel ${what}: got ${Buffer.concat(back).length} of ${sent.length} bytes, or different ones`)
}
const listen = (srv) => new Promise((res) => srv.listen(0, '127.0.0.1', () => res(srv.address().port)))

const guard = setTimeout(() => { console.error('smoke: over 3 minutes'); process.exit(1) }, 180_000)
try {
  const [host, ctl] = await Promise.all([launch('host', 9333), launch('ctl', 9334)])
  await pair(host, ctl)
  await ctl.until(`!!document.querySelector('[data-host] .dot.on')`, 'host online over LAN')
  await ctl(click('[data-act=connect]'))
  await ctl.until(PICTURE, 'picture')
  step('paired, picture over LAN')

  const file = randomBytes(3 << 20), folder = join(data, 'folder')
  await mkdir(folder); await writeFile(join(data, 'sent.bin'), file)
  await ctl.drop(folder, join(data, 'sent.bin'))
  await ctl.until(`document.querySelector('#note').textContent.includes('folder')`, 'folder refused')
  await ctl.drop(join(data, 'sent.bin'))
  const saved = join(data, 'ZeroPort')
  for (let i = 0; i < 50 && (await readFile(join(saved, 'sent.bin')).catch(() => '')).length < file.length; i++) await sleep(200)
  assert.ok(file.equals(await readFile(join(saved, 'sent.bin'))), 'file arrived with different bytes')
  assert.deepEqual(await readdir(saved), ['sent.bin'], 'the refused drop must not send anything')
  step('file sent by drag and drop, folder refused')

  const target = await listen(net.createServer({ allowHalfOpen: true }, (s) => s.on('error', () => {}).pipe(s)))
  const spare = net.createServer(), local = await listen(spare) // a port that is free right now
  await new Promise((res) => spare.close(res))
  await ctl(`${click('[data-a=more]')}; ${click('[data-m=tcp]')}; ${fill('[name=lp]', String(local))}; ${fill('[name=rp]', String(target))}; document.querySelector('#tcpf').requestSubmit()`)
  await ctl.until(`!!document.querySelector('[data-un="${local}"]')`, 'forwarded port')
  await ctl(click('#tclose'))
  await echo(local, 'first')
  step('TCP port forwarded: 8 MB there and back')

  await ctl(`${click('[data-a=more]')}; ${click('[data-m=term]')}`)
  await terminal(ctl, 'first')
  await ctl(`window.before = document.querySelector('#session video').srcObject`) // the veil may show for a few ms only
  await host.reload()
  await ctl.until(`document.querySelector('#session video').srcObject !== window.before`, 'new stream after the host page reloaded', 40_000)
  await ctl.until(PICTURE, 'picture after the host page reloaded')
  await terminal(ctl, 'second')
  await echo(local, 'after the reload')
  step('host page reloaded: picture, terminal and forwarded port are back')

  assert.equal(await ctl(`document.querySelector('#app').inert`), true) // covered by the session: no Tab, no screen reader
  await ctl(`${click('#tclose')}; ${click('[data-a=close]')}`)
  assert.equal(await ctl(`document.querySelector('#app').inert`), false)

  // the host may not record its screen: the session stays and says why; the picture is back once it may
  await sleep(1000)
  await host(`window.grab0 = navigator.mediaDevices.getDisplayMedia; navigator.mediaDevices.getDisplayMedia = async () => { throw new Error('no screen') }; 0`)
  await ctl(click('[data-act=connect]'))
  await ctl.until(`/quay được màn hình/.test(document.querySelector('#note')?.textContent)`, 'reason for no picture')
  await sleep(1500)
  assert.match(await ctl(`document.querySelector('#veil').innerText`), /Đang lấy hình/)
  await host(`navigator.mediaDevices.getDisplayMedia = grab0; 0`)
  await ctl(click('[data-a=close]'))
  await sleep(1000)
  await ctl(click('[data-act=connect]'))
  await ctl.until(PICTURE, 'picture after the host may record again', 20000)
  assert.equal(await ctl(`document.querySelector('#veil').hidden`), true)
  await ctl(click('[data-a=close]'))
  await ctl(click('[data-act=rename]'))
  await ctl.until(`!!document.querySelector('#dlg input')`, 'rename dialog')
  await ctl(`${fill('#dlg input', 'Named PC')}; ${click('#dlg button.primary')}`)
  await ctl.until(`document.querySelector('[data-host] .name')?.textContent === 'Named PC'`, 'renamed') // the last redraw before pairing: the next one is the pairing's
  await host(`window.confirm = () => true; ${click('[data-act=revoke]')}`)
  await host.until(`!document.querySelector('[data-act=revoke]')`, 'device revoked')
  await pair(host, ctl)
  await ctl.until(`document.querySelector('#add input').value === ''`, 'pairing saved')
  assert.equal(await ctl(`document.querySelector('[data-host] .name').textContent`), 'Named PC')
  await host(`window.before = 1; location.href = 'https://example.invalid/'`) // the page may reload itself (startup error screen) but go nowhere else
  await sleep(500)
  assert.equal(await host('window.before'), 1)
  await host('location.reload()').catch(() => {})
  await host.until(`window.before === undefined && !!document.querySelector('#add input')`, 'page reloaded by itself', 10_000)
  await ctl(`location.hash = '#p=nonsense'`) // a link opened in a page that is already loaded
  await ctl.until(`location.hash === ''`, 'link taken from the address', 5000)
  await host(fill('#add input', 'half a code')) // the host's page redraws when the viewer connects
  await ctl(click('[data-act=connect]'))
  await ctl.until(PICTURE, 'picture after pairing again')
  await host.until(`!!document.querySelector('details')?.textContent.includes('đang kết nối')`, 'host shows the connection', 5000)
  assert.equal(await host(`document.querySelector('#add input').value`), 'half a code')
  step('revoked and paired again: picture, name kept')
  console.log('smoke: ok')
} catch (e) {
  console.error('smoke: FAILED —', e.message)
  process.exitCode = 1
} finally {
  clearTimeout(guard)
  await Promise.all(procs.map(async (p) => {
    if (p.connected) p.disconnect()
    for (let i = 0; i < 50 && p.exitCode === null; i++) await sleep(100)
    if (p.exitCode === null) { console.error('smoke: an app did not quit by itself'); p.kill() }
  }))
  await sleep(1000) // Windows releases the profile files a moment after the processes end
  await rm(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {})
  process.exit()
}
