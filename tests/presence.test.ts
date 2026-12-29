import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { startEngine, startHost } from '../cli/stack'
import { PresenceHub } from '../host/presence'

const ports = { engine: 6456, runner: 6457, gateway: 8804 }

type PresenceMsg = {
  op: string
  room?: string
  peers?: { client_id: string; user: string; user_id: string; data: string; updated_at: number }[]
}

function connectSyncWs(baseUrl: string, token = ''): Promise<{
  ws: WebSocket
  nextMessage: (predicate: (msg: PresenceMsg) => boolean, timeoutMs?: number) => Promise<PresenceMsg>
}> {
  return new Promise((resolve, reject) => {
    const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/api/sync${token ? `?token=${encodeURIComponent(token)}` : ''}`
    const ws = new WebSocket(wsUrl)
    const queue: PresenceMsg[] = []
    const waiters: { predicate: (msg: PresenceMsg) => boolean; resolve: (msg: PresenceMsg) => void }[] = []

    ws.onmessage = (event) => {
      const msg = JSON.parse(String(event.data)) as PresenceMsg
      const idx = waiters.findIndex((w) => w.predicate(msg))
      if (idx !== -1) {
        const [waiter] = waiters.splice(idx, 1)
        waiter.resolve(msg)
      } else {
        queue.push(msg)
      }
    }

    ws.onopen = () => {
      resolve({
        ws,
        nextMessage: (predicate, timeoutMs = 5_000) => {
          const queuedIdx = queue.findIndex(predicate)
          if (queuedIdx !== -1) {
            const [hit] = queue.splice(queuedIdx, 1)
            return Promise.resolve(hit)
          }
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const i = waiters.findIndex((w) => w.resolve === wrapped)
              if (i !== -1) waiters.splice(i, 1)
              rej(new Error(`timed out waiting for sync message (${timeoutMs}ms)`))
            }, timeoutMs)
            const wrapped = (msg: PresenceMsg) => {
              clearTimeout(timer)
              res(msg)
            }
            waiters.push({ predicate, resolve: wrapped })
          })
        },
      })
    }

    ws.onerror = (err) => reject(err)
  })
}

describe('PresenceHub unit tests', () => {
  test('joins, updates, leaves, disconnects, and expires stale peers without storage', () => {
    const hub = new PresenceHub(1_000)
    const a = { socketId: 's1', user: 'alice', userId: 'u1' }
    const b = { socketId: 's2', user: 'bob', userId: 'u2' }

    const joinA = hub.syncRooms(a, ['room:1'], 100)
    expect(joinA.changedRooms).toEqual(['room:1'])
    expect(joinA.snapshotsForSelf[0]?.peers.length).toBe(1)

    const joinB = hub.syncRooms(b, ['room:1'], 200)
    expect(joinB.changedRooms).toEqual(['room:1'])
    expect(hub.getPeers('room:1').map((p) => p.user)).toEqual(['alice', 'bob'])

    const updated = hub.update(a, 'room:1', JSON.stringify({ x: 10, y: 20, typing: true }), 300)
    expect(updated?.peers.find((p) => p.client_id === 's1')?.data).toBe('{"x":10,"y":20,"typing":true}')

    hub.heartbeat(b, ['room:1'], 900)
    const expired = hub.sweepExpired(1_500)
    expect(expired).toEqual(['room:1'])
    expect(hub.getPeers('room:1').map((p) => p.client_id)).toEqual(['s2'])

    const restored = hub.heartbeat(a, ['room:1'], 1_600)
    expect(restored.restoredRooms).toEqual(['room:1'])
    expect(hub.getPeers('room:1').map((p) => p.client_id)).toEqual(['s1', 's2'])

    const boundedHub = new PresenceHub(1_000, 2, 64)
    boundedHub.syncRooms(a, ['r1', 'r2', 'r3'], 100)
    expect(boundedHub.stats().rooms).toBe(2)
    expect(boundedHub.update(a, 'r1', 'x'.repeat(128), 200)).toBeNull()
    expect(boundedHub.update(a, 'r1', 'é'.repeat(40), 200)).toBeNull()

    const disconnected = hub.disconnect('s2')
    expect(disconnected).toEqual(['room:1'])
    hub.disconnect('s1')
    expect(hub.listRooms()).toEqual([])
    expect(hub.stats()).toEqual({ rooms: 0, peers: 0 })
  })
})

describe('ephemeral realtime presence over /api/sync', () => {
  let host: { url: string; child: Bun.Subprocess }

  beforeAll(async () => {
    await startEngine('blood-stack-presence-test', ports.engine)
    host = await startHost(ports, { STACK_DISABLE_CRONS: '1' })
  }, 60_000)

  afterAll(async () => {
    if (host) {
      host.child.kill()
      await host.child.exited
    }
  })

  test('multiplexes presence updates across clients, cleans up on disconnect, exposes /_stack, and performs zero SQLite writes', async () => {
    const actorKey = `presence-check-${Date.now()}`
    const beforeInspect = (await fetch(`${host.url}/_stack/api/db/tables?actor=counter&key=${actorKey}`).then((r) =>
      r.json(),
    )) as { tables: { name: string; rowCount: number }[] }
    const beforeCounts = Object.fromEntries(beforeInspect.tables.map((t) => [t.name, t.rowCount]))

    const c1 = await connectSyncWs(host.url)
    const c2 = await connectSyncWs(host.url)
    try {
      const p1Join = c1.nextMessage((m) => m.op === 'presence' && m.room === 'doc:42' && (m.peers?.length ?? 0) === 1)
      c1.ws.send(JSON.stringify({ op: 'presence_sync', rooms: ['doc:42'] }))
      const msg1 = await p1Join
      expect(msg1.peers?.length).toBe(1)

      const p1Sees2 = c1.nextMessage((m) => m.op === 'presence' && m.room === 'doc:42' && (m.peers?.length ?? 0) === 2)
      const p2Join = c2.nextMessage((m) => m.op === 'presence' && m.room === 'doc:42' && (m.peers?.length ?? 0) === 2)
      c2.ws.send(JSON.stringify({ op: 'presence_sync', rooms: ['doc:42'] }))
      await Promise.all([p1Sees2, p2Join])

      const cursorPayload = JSON.stringify({ x: 120, y: 240, typing: true })
      const p2SeesCursor = c2.nextMessage(
        (m) =>
          m.op === 'presence' &&
          m.room === 'doc:42' &&
          Boolean(m.peers?.some((p) => p.data === cursorPayload)),
      )
      c1.ws.send(JSON.stringify({ op: 'presence_update', room: 'doc:42', data: cursorPayload }))
      const cursorMsg = await p2SeesCursor
      expect(cursorMsg.peers?.some((p) => p.data === cursorPayload)).toBe(true)

      const overview = (await fetch(`${host.url}/_stack/api/overview`).then((r) => r.json())) as {
        activePresenceRooms: number
        activePresencePeers: number
      }
      expect(overview.activePresenceRooms).toBeGreaterThanOrEqual(1)
      expect(overview.activePresencePeers).toBeGreaterThanOrEqual(2)

      const syncDash = (await fetch(`${host.url}/_stack/api/sync`).then((r) => r.json())) as {
        presence: { room: string; peers: { data: string }[] }[]
      }
      const docRoom = syncDash.presence.find((r) => r.room === 'doc:42')
      expect(docRoom?.peers.length).toBe(2)
      expect(docRoom?.peers.some((p) => p.data === cursorPayload)).toBe(true)

      const p1SeesDisconnect = c1.nextMessage(
        (m) => m.op === 'presence' && m.room === 'doc:42' && (m.peers?.length ?? 0) === 1,
      )
      c2.ws.close()
      const afterClose = await p1SeesDisconnect
      expect(afterClose.peers?.length).toBe(1)

      const afterInspect = (await fetch(`${host.url}/_stack/api/db/tables?actor=counter&key=${actorKey}`).then((r) =>
        r.json(),
      )) as { tables: { name: string; rowCount: number }[] }
      const afterCounts = Object.fromEntries(afterInspect.tables.map((t) => [t.name, t.rowCount]))
      expect(afterCounts).toEqual(beforeCounts)
    } finally {
      c1.ws.close()
      c2.ws.close()
    }
  }, 30_000)

  test('expires stale presence peers on heartbeat timeout and keeps active heartbeats alive', async () => {
    const shortHost = await startHost(
      { engine: ports.engine, runner: 6458, gateway: 8805 },
      { STACK_DISABLE_CRONS: '1', STACK_PRESENCE_TTL_MS: '250' },
    )
    const c1 = await connectSyncWs(shortHost.url)
    const c2 = await connectSyncWs(shortHost.url)
    try {
      const bothJoined = c2.nextMessage((m) => m.op === 'presence' && m.room === 'ttl:room' && (m.peers?.length ?? 0) === 2)
      c1.ws.send(JSON.stringify({ op: 'presence_sync', rooms: ['ttl:room'] }))
      c2.ws.send(JSON.stringify({ op: 'presence_sync', rooms: ['ttl:room'] }))
      await bothJoined

      const hbTimer = setInterval(() => {
        if (c2.ws.readyState === WebSocket.OPEN) {
          c2.ws.send(JSON.stringify({ op: 'presence_heartbeat', rooms: ['ttl:room'] }))
        }
      }, 80)
      try {
        const expiredMsg = await c2.nextMessage(
          (m) => m.op === 'presence' && m.room === 'ttl:room' && (m.peers?.length ?? 0) === 1,
          3_000,
        )
        expect(expiredMsg.peers?.length).toBe(1)
      } finally {
        clearInterval(hbTimer)
      }
    } finally {
      c1.ws.close()
      c2.ws.close()
      shortHost.child.kill()
      await shortHost.child.exited
    }
  }, 30_000)
})
