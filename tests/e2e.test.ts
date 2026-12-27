import { afterAll, beforeAll, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createClient } from 'rivetkit/client'
import { startEngine, startHost } from '../cli/stack'
import { loadWasm } from '../web/abi.js'

const root = resolve(import.meta.dir, '..')
const ports = { engine: 6440, runner: 6441, gateway: 8788 }
const secret = 'e2e-secret'
const key = `bun-${Date.now()}`
let host: Awaited<ReturnType<typeof startHost>>

const boot = () => startHost(ports, { STACK_AUTH_TOKEN: secret, STACK_INSPECT: '1' })
const actorUrl = () => `${host.url}/api/actors/counter/${key}`
const authorized = { authorization: `Bearer ${secret}`, 'content-type': 'application/json' }
const post = (action: string, headers: Record<string, string> = authorized) =>
  fetch(actorUrl(), { method: 'POST', headers, body: JSON.stringify({ action }) })
const count = async (response: Response) => JSON.parse(((await response.json()) as { state: string }).state).count

beforeAll(async () => {
  await startEngine('blood-stack-test', ports.engine)
  host = await boot()
}, 120_000)

afterAll(async () => {
  host.child.kill()
  await host.child.exited
})

test('middleware rejects missing and wrong credentials', async () => {
  expect((await fetch(actorUrl())).status).toBe(401)
  expect((await post('increment', { authorization: 'Bearer nope', 'content-type': 'application/json' })).status).toBe(401)
})

test('unknown actions and non-JSON posts are refused', async () => {
  expect((await post('explode')).status).toBe(400)
  expect((await post('increment', { authorization: `Bearer ${secret}`, 'content-type': 'text/plain' })).status).toBe(415)
})

test('actions are pushed to live subscribers', async () => {
  const socket = new WebSocket(`${actorUrl().replace('http', 'ws')}/live?token=${secret}`)
  await new Promise((done) => (socket.onopen = done))
  const pushed = new Promise<string>((done) => (socket.onmessage = (event) => done(JSON.parse(String(event.data)).state)))
  await Bun.sleep(1000)
  expect(await count(await post('increment'))).toBe(1)
  expect(JSON.parse(await pushed).count).toBe(1)
  socket.close()
}, 30_000)

test('state and db rows survive a host restart', async () => {
  expect(await count(await post('increment'))).toBe(2)
  host.child.kill()
  await host.child.exited
  host = await boot()
  expect(await count(await fetch(actorUrl(), { headers: authorized }))).toBe(2)
  const client = createClient({ endpoint: `http://127.0.0.1:${ports.engine}`, token: 'admin', namespace: 'default' }) as any
  const rows = await client.counter.getOrCreate([key]).inspectRows('counter_events')
  expect(rows.map((row: { action: string; count: number; user: string }) => [row.action, row.count, row.user])).toEqual([
    ['increment', 1, 'token'],
    ['increment', 2, 'token'],
  ])
}, 120_000)

test('the client bundle renders the route and carries no server env names', async () => {
  const wasm = readFileSync(join(root, 'gen/client.wasm'))
  expect(wasm.includes('STACK_AUTH_TOKEN')).toBe(false)
  const render = await loadWasm(wasm, 'stack_client')
  const view = render({ path: '/', state: '{"count":41}', click: [], key: 'up' })
  expect(view.actions).toEqual(['increment'])
  expect(view.draw.texts.map((label: { text: string }) => label.text)).toContain('Count: 41')
})
