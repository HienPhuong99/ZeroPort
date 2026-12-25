// The startup error screen (src/main.ts): resetting is offered for an unreadable host.bin only, and trying again
// reloads the page instead of starting the host a second time.
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'vite'

const el = () => ({ innerHTML: '', dataset: {}, style: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, append() {}, addEventListener(t, f) { this[t] = f }, querySelector: () => null })
let app, starts, reloads, resets, answer
Object.assign(globalThis, {
  localStorage: { getItem: () => 'dark', setItem() {} },
  matchMedia: () => ({ matches: false, addEventListener() {} }),
  location: { hash: '', pathname: '/', search: '', reload: () => { reloads++ } },
  confirm: () => answer,
  window: { zp: { cfgReset: async () => { resets++ } } },
  document: { documentElement: el(), body: el(), createElement: el, querySelector: () => el(), getElementById: (id) => (id === 'app' ? app : el()) },
  __boot: {},
})

const names = {
  './signal': 'link, unlink', './proto': 'deriveKeys, parsePairing', './store': 'listHosts, removeHost, saveHost', './view': 'openSession', './wall': 'openWall', './icons': 'I, LOGO',
  './host': 'activeSessions, castInfo, castStop, castTo, findTvs, hostCfg, hostStats, installUpdate, isHost, newPairing, revoke, saveFailed, startHost, totpBegin, totpDisable, totpEnable, updateInfo, updateSettings',
}
const out = await build({
  configFile: false, logLevel: 'silent',
  plugins: [{
    name: 'fakes', enforce: 'pre',
    resolveId: (id) => (id in names || id === './style.css' || id === 'qrcode-generator' ? '\0' + id.replace('.css', '') : null),
    load: (id) => (id[0] !== '\0' ? null : id.slice(1) in names ? `export const { ${names[id.slice(1)]} } = globalThis.__boot` : 'export default 0'),
  }],
  build: { write: false, lib: { entry: 'src/main.ts', formats: ['es'] } },
})
const code = [out].flat()[0].output[0].code

async function boot(tag, fakes) {
  const buttons = { '#boot-retry': el(), '#boot-reset': el() }
  app = Object.assign(el(), { querySelector(s) { return this.innerHTML.includes(`id="${s.slice(1)}"`) ? buttons[s] : null } })
  starts = reloads = resets = 0
  globalThis.__boot = { isHost: true, startHost: async () => { starts++ }, listHosts: async () => [], ...fakes }
  const log = console.error
  console.error = () => {}
  try {
    await import(`data:text/javascript;base64,${Buffer.from(`${code}\n// ${tag}`).toString('base64')}`)
    await new Promise((r) => setTimeout(r, 20))
  } finally { console.error = log }
  return buttons
}

test('an error that is not about host.bin: no reset, and trying again does not start the host twice', async () => {
  const b = await boot('list', { listHosts: async () => { throw new Error('list <broken>') } })
  assert.match(app.innerHTML, /list &#60;broken&#62;/)
  assert.doesNotMatch(app.innerHTML, /boot-reset/)
  b['#boot-retry'].onclick()
  assert.deepEqual([starts, reloads], [1, 1])
})

test('host.bin unreadable: reset asks first, then reloads', async () => {
  const b = await boot('cfg', { startHost: async () => { throw Object.assign(new Error('decrypting'), { cfg: true }) } })
  assert.match(app.innerHTML, /boot-reset/)
  answer = false
  await b['#boot-reset'].click()
  assert.deepEqual([resets, reloads], [0, 0])
  answer = true
  await b['#boot-reset'].click()
  assert.deepEqual([resets, reloads], [1, 1])
})
