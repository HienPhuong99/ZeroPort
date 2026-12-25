// Round 15 tests for electron/cast.js: parseRenderer() controlURL validation and recast when SSDP misses.
import test from 'node:test'
import assert from 'node:assert/strict'
import dgram from 'node:dgram'
import http from 'node:http'
import * as cast from '../electron/cast.js'

const makeDesc = (controlUrl, { urlBase = '', friendlyName = 'Living Room TV' } = {}) => `<?xml version="1.0"?>
<root xmlns="urn:schemas-upnp-org:device-1-0">
  ${urlBase ? `<URLBase>${urlBase}</URLBase>` : ''}
  <device>
    <deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType>
    <friendlyName>${friendlyName}</friendlyName>
    <serviceList>
      <service>
        <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
        <controlURL>${controlUrl}</controlURL>
      </service>
    </serviceList>
  </device>
</root>`

test('parseRenderer rejects empty/non-HTTP controlURL and resolves relative controlURL', () => {
  const loc = 'http://192.168.1.20:49152/desc.xml'
  assert.equal(cast.parseRenderer(loc, makeDesc('')), null)
  assert.equal(cast.parseRenderer(loc, makeDesc('   ')), null)
  assert.equal(cast.parseRenderer(loc, makeDesc('javascript:alert(1)')), null)

  const withBase = cast.parseRenderer(loc, makeDesc('av/control', { urlBase: 'http://192.168.1.21:8080/upnp/', friendlyName: 'TV &amp; Soundbar' }))
  assert.deepEqual(withBase, {
    id: loc,
    name: 'TV & Soundbar',
    control: 'http://192.168.1.21:8080/upnp/av/control',
  })

  const relToLoc = cast.parseRenderer(loc, makeDesc('/ctl/av'))
  assert.equal(relToLoc?.control, 'http://192.168.1.20:49152/ctl/av')
})

test('cast.start keeps active TV info when recast runs after find() missed SSDP', async () => {
  const actions = []
  const soapSrv = http.createServer((req, res) => {
    if (req.url === '/desc.xml') {
      res.writeHead(200, { 'content-type': 'text/xml' })
      return res.end(makeDesc('/ctl', { friendlyName: 'Recast Test TV' }))
    }
    req.resume()
    req.on('end', () => {
      const action = /#(\w+)"?$/.exec(req.headers.soapaction ?? '')?.[1] ?? '?'
      actions.push(action)
      res.writeHead(200, { 'content-type': 'text/xml' }).end('<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body/></s:Envelope>')
    })
  })
  await new Promise((r) => soapSrv.listen(0, r))
  const loc = `http://127.0.0.1:${soapSrv.address().port}/desc.xml`

  const tvSrv = http.createServer((req, res) => {
    if (!req.url.startsWith('/tv/') || !cast.serve(req.url.slice(4), req, res)) res.writeHead(404).end()
  })
  await new Promise((r) => tvSrv.listen(0, r))
  const port = tvSrv.address().port

  const ssdp = dgram.createSocket({ type: 'udp4', reuseAddr: true })
  await new Promise((r) => ssdp.bind(1900, r))
  try { ssdp.addMembership('239.255.255.250') } catch {}
  try { ssdp.addMembership('239.255.255.250', '127.0.0.1') } catch {}
  ssdp.on('message', (m, from) => {
    if (!/^M-SEARCH/.test(m.toString()) || !/MediaRenderer|ssdp:all/.test(m.toString())) return
    ssdp.send(`HTTP/1.1 200 OK\r\nCACHE-CONTROL: max-age=60\r\nLOCATION: ${loc}\r\nST: urn:schemas-upnp-org:device:MediaRenderer:1\r\nUSN: uuid:zp-r15-tv\r\n\r\n`, from.port, from.address)
  })

  const rec = { begin() {}, end() {} }
  let ssdpClosed = false
  try {
    const firstList = await cast.find()
    assert.ok(firstList.some((t) => t.id === loc), `expected ${loc} in ${JSON.stringify(firstList)}`)
    assert.equal(await cast.start(loc, port, rec), 'Recast Test TV')
    assert.deepEqual(actions, ['SetAVTransportURI', 'Play'])

    // Simulate SSDP packet loss while HTTP SOAP endpoint stays reachable
    ssdp.close()
    ssdpClosed = true
    const secondList = await cast.find()
    assert.equal(secondList.some((t) => t.id === loc), false)

    // Display-switch recast must still succeed for the currently active TV id
    actions.length = 0
    assert.equal(await cast.start(loc, port, rec), 'Recast Test TV')
    assert.deepEqual(actions, ['Stop', 'SetAVTransportURI', 'Play'])
  } finally {
    await cast.stop().catch(() => {})
    if (!ssdpClosed) ssdp.close()
    soapSrv.close()
    tvSrv.close()
  }
})
