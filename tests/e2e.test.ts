import { afterAll, beforeAll, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createClient } from 'rivetkit/client'
import { runBloodCheck, startEngine, startHost } from '../cli/stack'
import { loadWasm } from '../web/abi.js'

const root = resolve(import.meta.dir, '..')
const ports = { engine: 6440, runner: 6441, gateway: 8788 }
const secret = 'e2e-secret'
const key = `bun-${Date.now()}`
let host: Awaited<ReturnType<typeof startHost>>

const boot = () => startHost(ports, { STACK_AUTH_TOKEN: secret, STACK_INSPECT: '1' })
const actorUrl = (actor = 'counter') => `${host.url}/api/actors/${actor}/${key}`
const authorized = { authorization: `Bearer ${secret}`, 'content-type': 'application/json' }
const post = (action: unknown, actor = 'counter', headers: Record<string, string> = authorized) =>
  fetch(actorUrl(actor), { method: 'POST', headers, body: JSON.stringify({ action }) })
const parseState = async (response: Response) => JSON.parse(((await response.json()) as { state: string }).state)

beforeAll(async () => {
  await startEngine('blood-stack-test', ports.engine)
  host = await boot()
}, 120_000)

afterAll(async () => {
  host.child.kill()
  await host.child.exited
})

test('middleware rejects missing and wrong credentials with structured diagnostics', async () => {
  const missing = await fetch(actorUrl())
  expect(missing.status).toBe(401)
  const body = (await missing.json()) as { error: string; diagnostic: { source: string; code: string; actor: string } }
  expect(body.error).toBe('unauthorized')
  expect(body.diagnostic.source).toBe('wasm')
  expect(body.diagnostic.code).toBe('unauthorized')
  expect(body.diagnostic.actor).toBe('counter')

  const wrong = await post({ Add: { by: 1 } }, 'counter', {
    authorization: 'Bearer nope',
    'content-type': 'application/json',
  })
  expect(wrong.status).toBe(401)
})

test('invalid typed actions, rejected payloads, and non-JSON posts return structured diagnostics', async () => {
  const bad = await post({ Explode: true })
  expect(bad.status).toBe(400)
  const badBody = (await bad.json()) as { error: string; diagnostic: { code: string; source: string } }
  expect(badBody.error).toBe('invalid_action')
  expect(badBody.diagnostic.source).toBe('wasm')

  const rejected = await post({ Add: { by: 0 } })
  expect(rejected.status).toBe(400)
  expect(((await rejected.json()) as { error: string }).error).toBe('action_rejected')

  const wrongMime = await post({ Add: { by: 1 } }, 'counter', {
    authorization: `Bearer ${secret}`,
    'content-type': 'text/plain',
  })
  expect(wrongMime.status).toBe(415)
})

test('typed actions are pushed to live subscribers and call the audit actor', async () => {
  const socket = new WebSocket(`${actorUrl().replace('http', 'ws')}/live?token=${secret}`)
  await new Promise((done) => (socket.onopen = done))
  const pushed = new Promise<string>((done) => (socket.onmessage = (event) => done(JSON.parse(String(event.data)).state)))
  await Bun.sleep(1000)

  const state = await parseState(await post({ Add: { by: 3 } }))
  expect(state.count).toBe(3)
  expect(state.last_audit_count).toBe(1)
  expect(JSON.parse(await pushed).count).toBe(3)
  socket.close()
}, 30_000)

test('typed DB reads, actor-to-actor state, and tracked migrations survive a host restart', async () => {
  const second = await parseState(await post({ Add: { by: 4 } }))
  expect(second.count).toBe(7)
  expect(second.last_audit_count).toBe(2)

  host.child.kill()
  await host.child.exited
  host = await boot()

  const persisted = await parseState(await fetch(actorUrl(), { headers: authorized }))
  expect(persisted.count).toBe(7)

  const withHistory = await parseState(await post({ LoadHistory: { limit: 5 } }))
  expect(withHistory.recent.map((row: { action: string; count: number; user: string }) => [row.action, row.count, row.user])).toEqual([
    ['add:4', 7, 'token'],
    ['add:3', 3, 'token'],
  ])

  const auditLoaded = await parseState(await post({ Load: { limit: 5 } }, 'audit'))
  expect(auditLoaded.total).toBe(2)
  expect(auditLoaded.entries.map((row: { source_actor: string; summary: string }) => [row.source_actor, row.summary])).toEqual([
    ['counter', 'add:4 -> 7'],
    ['counter', 'add:3 -> 3'],
  ])

  const client = createClient({ endpoint: `http://127.0.0.1:${ports.engine}`, token: 'admin', namespace: 'default' }) as any
  const appliedMigrations = await client.counter.getOrCreate([key]).inspectRows('_stack_migrations')
  expect(appliedMigrations.map((row: { name: string }) => row.name)).toEqual([
    '0001_counter_events.sql',
    '0002_audit_entries.sql',
  ])
}, 120_000)

test('the client bundle renders multiple routes, emits typed actions and navigation, and carries no server env names', async () => {
  const wasm = readFileSync(join(root, 'gen/client.wasm'))
  expect(wasm.includes('STACK_AUTH_TOKEN')).toBe(false)
  const render = await loadWasm(wasm, 'stack_client')

  const indexView = render({
    path: '/',
    state: JSON.stringify({ count: 41, total_events: 1, last_audit_count: 1, recent: [] }),
    click: [],
    key: 'up',
  })
  expect(indexView.ok).toBe(true)
  expect(indexView.actor).toBe('counter')
  expect(indexView.actions.map((a: string) => JSON.parse(a))).toEqual([{ Add: { by: 1 } }])
  expect(indexView.draw.texts.map((label: { text: string }) => label.text)).toContain('Count: 41')

  const auditView = render({
    path: '/audit',
    state: JSON.stringify({ total: 3, entries: [] }),
    click: [],
    key: 'l',
  })
  expect(auditView.ok).toBe(true)
  expect(auditView.actor).toBe('audit')
  expect(auditView.actions.map((a: string) => JSON.parse(a))).toEqual([{ Load: { limit: 5 } }])
  expect(auditView.draw.texts.map((label: { text: string }) => label.text)).toContain('Audit log: 3')

  const missing = render({ path: '/missing', state: '', click: [], key: '' })
  expect(missing.ok).toBe(false)
  expect(missing.diagnostic.code).toBe('not_found')
})

test('cli blood check returns structured diagnostics result', async () => {
  const checked = await runBloodCheck(false)
  expect(checked.ok).toBe(true)
  expect(checked.diagnostics).toEqual([])
})
