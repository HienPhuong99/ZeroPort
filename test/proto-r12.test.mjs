// Round 12 tests for src/proto.ts: strict IPv4:port validation in cleanAddrs() and parsePairing().
import test from 'node:test'
import assert from 'node:assert/strict'
import { b64, cleanAddrs, pairingCode, parsePairing, rand } from '../src/proto.ts'

test('cleanAddrs validates IPv4 octets 0..255, port 1..65535, and caps at 8 entries', () => {
  const valid = ['192.168.0.1:47800', '10.0.0.255:65535', '0.0.0.0:1']
  const invalid = [
    '256.0.0.1:47800',
    '999.999.999.999:80',
    '10.0.0.1:0',
    '10.0.0.1:65536',
    '10.0.0.1:99999',
    'not-an-ip:80',
    '10.0.0.1',
  ]
  assert.deepEqual(cleanAddrs([...valid, ...invalid]), valid)

  const ten = Array.from({ length: 10 }, (_, i) => `10.0.0.${i + 1}:47800`)
  assert.equal(cleanAddrs(ten).length, 8)
})

test('parsePairing drops invalid LAN addresses while keeping valid ones', () => {
  const p = { hostId: b64(rand(16)), devId: b64(rand(8)), secret: b64(rand(32)) }
  const code = `${pairingCode(p)}@256.1.1.1:47800,192.168.1.10:0,192.168.1.10:47800,10.0.0.2:70000`
  assert.deepEqual(parsePairing(code)?.lan, ['192.168.1.10:47800'])
})
