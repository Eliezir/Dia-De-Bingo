import WebSocket from 'ws'
import assert from 'node:assert/strict'

const BASE = process.env.WS_URL ?? 'ws://127.0.0.1:8787'
const ORIGIN = 'http://localhost:3000'
const room = `T${Date.now().toString(36)}`

function connect(code = room, origin = ORIGIN) {
  const ws = new WebSocket(`${BASE}/rooms/${code}/ws`, { origin })
  const inbox = []
  const waiters = []
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString())
    inbox.push(msg)
    for (const w of [...waiters]) if (w.pred(msg)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg) }
  })
  const next = (pred, ms = 3000) => {
    const found = inbox.find(pred)
    if (found) { inbox.splice(inbox.indexOf(found), 1); return Promise.resolve(found) }
    return new Promise((resolve, reject) => {
      const w = { pred, resolve: (m) => { clearTimeout(t); inbox.splice(inbox.indexOf(m), 1); resolve(m) } }
      const t = setTimeout(() => reject(new Error('timeout waiting for message')), ms)
      waiters.push(w)
    })
  }
  const send = (m) => ws.send(typeof m === 'string' ? m : JSON.stringify(m))
  const open = new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); ws.once('unexpected-response', (_, r) => rej(new Error(`HTTP ${r.statusCode}`))) })
  return { ws, next, send, open, inbox }
}

const settle = () => new Promise((r) => setTimeout(r, 150))

// health
const health = await fetch(BASE.replace('ws', 'http') + '/health').then((r) => r.json())
assert.equal(health.ok, true)

// origin rejected
await assert.rejects(connect(room, 'https://evil.example').open, /403/)

const host = connect()
await host.open
await host.next((m) => m.type === 'welcome')
const sync0 = await host.next((m) => m.type === 'presence:sync')
assert.deepEqual(sync0.members, [])

host.send({ type: 'track', key: 'host-1', data: { name: 'Anfitrião', is_host: true } })
const s1 = await host.next((m) => m.type === 'presence:sync' && m.members.length === 1)
assert.equal(s1.members[0].key, 'host-1')

const p1 = connect()
await p1.open
await p1.next((m) => m.type === 'presence:sync' && m.members.length === 1)
p1.send({ type: 'track', key: 'player-7', data: { name: 'Ana', player_id: 7 } })
const join = await host.next((m) => m.type === 'presence:join')
assert.equal(join.member.name, 'Ana')
await host.next((m) => m.type === 'presence:sync' && m.members.length === 2)

// second tab for same player: no extra join, still 2 members
const p1b = connect()
await p1b.open
p1b.send({ type: 'track', key: 'player-7', data: { name: 'Ana', player_id: 7 } })
const s2 = await host.next((m) => m.type === 'presence:sync')
assert.equal(s2.members.length, 2)
await settle()
assert.equal(host.inbox.filter((m) => m.type === 'presence:join').length, 0)

// presence update (avatar) keeps key, updates data
p1.send({ type: 'track', key: 'player-7', data: { name: 'Ana', player_id: 7, avatar_config: { a: 1 } } })
const s3 = await host.next((m) => m.type === 'presence:sync' && m.members.some((x) => x.avatar_config))
assert.equal(s3.members.length, 2)

// broadcast excludes sender, ack with ref
p1.send({ type: 'broadcast', event: 'bingo-claim', payload: { playerId: 7 }, ref: 'r1' })
const b = await host.next((m) => m.type === 'broadcast')
assert.equal(b.event, 'bingo-claim')
assert.equal(b.payload.playerId, 7)
await p1.next((m) => m.type === 'ack' && m.ref === 'r1')
await settle()
assert.equal(p1.inbox.filter((m) => m.type === 'broadcast').length, 0)

// self: true echoes
host.send({ type: 'broadcast', event: 'room:updated', payload: { id: 1 }, self: true })
await host.next((m) => m.type === 'broadcast' && m.event === 'room:updated')
await p1.next((m) => m.type === 'broadcast' && m.event === 'room:updated')

// invalid event name
p1.send({ type: 'broadcast', event: 'Bad Event!', ref: 'r2' })
await p1.next((m) => m.type === 'error' && m.ref === 'r2')

// heartbeat auto-response
p1.send('{"type":"ping"}')
await p1.next((m) => m.type === 'pong')

// rooms are isolated
const other = connect(room + 'X')
await other.open
const otherSync = await other.next((m) => m.type === 'presence:sync')
assert.equal(otherSync.members.length, 0)
other.ws.close()

// closing one of two tabs: no leave; closing last: leave
p1b.ws.close()
await settle(); await settle()
assert.equal(host.inbox.filter((m) => m.type === 'presence:leave').length, 0)
p1.ws.close()
const leave = await host.next((m) => m.type === 'presence:leave')
assert.equal(leave.member.key, 'player-7')
const s4 = await host.next((m) => m.type === 'presence:sync' && m.members.length === 1)
assert.equal(s4.members[0].key, 'host-1')

host.ws.close()
console.log('smoke: all checks passed')
process.exit(0)
