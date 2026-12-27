import { afterAll, beforeAll, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createClient } from 'rivetkit/client'
import { checkProjectSql, runBloodCheck, runDeploy, startEngine, startHost, verifyEnvSeparation } from '../cli/stack'
import { loadWasm } from '../web/abi.js'

const root = resolve(import.meta.dir, '..')
const ports = { engine: 6440, runner: 6441, gateway: 8788 }
const secret = 'e2e-secret'
const authSecret = 'e2e-session-signing-secret-0123456789'
const usersJson = JSON.stringify([
  { id: 'u-admin', username: 'alice', password: 'alice-password', roles: ['admin', 'member'] },
  { id: 'u-member', username: 'bob', password: 'bob-password', roles: ['member'] },
])
const key = `bun-${Date.now()}`
let host: Awaited<ReturnType<typeof startHost>>

const boot = () =>
  startHost(ports, {
    STACK_AUTH_TOKEN: secret,
    STACK_AUTH_SECRET: authSecret,
    STACK_USERS: usersJson,
    STACK_INSPECT: '1',
  })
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

const queryUrl = (actor: string, query: string, args = '') =>
  `${host.url}/api/query/${actor}/${key}/${query}${args ? `?args=${encodeURIComponent(args)}` : ''}`
const parseQuery = async (response: Response) => JSON.parse(((await response.json()) as { data: string }).data)

test('multiplexed /api/sync pushes reactive SQLite and cross-actor transitions and respects unsubscribe', async () => {
  const ws = new WebSocket(`${host.url.replace('http', 'ws')}/api/sync?token=${secret}`)
  const messages: Array<{ op: string; version: number; updates: Array<{ id: string; data: string; error: string }> }> = []
  let wake: (() => void) | null = null
  ws.onmessage = (event) => {
    messages.push(JSON.parse(String(event.data)))
    wake?.()
    wake = null
  }
  const waitFor = async (predicate: () => boolean, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('timed out waiting for sync transition')
      await new Promise<void>((resolve) => {
        wake = resolve
        setTimeout(resolve, 100)
      })
    }
  }
  await new Promise((done) => (ws.onopen = done))

  const latest = new Map<string, string>()
  const apply = () => {
    while (messages.length > 0) {
      const msg = messages.shift()!
      if (msg.op === 'transition') {
        for (const u of msg.updates) latest.set(u.id, u.data)
      }
    }
  }

  const recentArgs = JSON.stringify({ limit: 5, filter: 'all' })
  const auditArgs = JSON.stringify({ limit: 5 })
  const countSub = { id: `counter/${key}/count/`, actor: 'counter', key, query: 'count', args: '' }
  const recentSub = { id: `counter/${key}/recent/${recentArgs}`, actor: 'counter', key, query: 'recent', args: recentArgs }
  const summarySub = { id: `counter/${key}/summary/`, actor: 'counter', key, query: 'summary', args: '' }
  const dashboardSub = { id: `counter/${key}/dashboard/`, actor: 'counter', key, query: 'dashboard', args: '' }
  const auditSub = { id: `audit/${key}/entries/${auditArgs}`, actor: 'audit', key, query: 'entries', args: auditArgs }

  ws.send(JSON.stringify({ op: 'modify', add: [countSub, recentSub, summarySub, dashboardSub, auditSub], remove: [] }))
  await waitFor(() => {
    apply()
    return (
      latest.has(countSub.id) &&
      latest.has(recentSub.id) &&
      latest.has(summarySub.id) &&
      latest.has(dashboardSub.id) &&
      latest.has(auditSub.id)
    )
  })
  expect(JSON.parse(latest.get(countSub.id)!)).toBe(0)
  expect(JSON.parse(latest.get(recentSub.id)!)).toEqual([])
  expect(JSON.parse(latest.get(summarySub.id)!).audit_total).toBe(0)
  expect(JSON.parse(latest.get(dashboardSub.id)!).recent_audit).toEqual([])

  const state = await parseState(await post({ Add: { by: 3 } }))
  expect(state.count).toBe(3)

  await waitFor(() => {
    apply()
    const recent = JSON.parse(latest.get(recentSub.id) ?? '[]')
    const audit = JSON.parse(latest.get(auditSub.id) ?? '[]')
    const summary = JSON.parse(latest.get(summarySub.id) ?? '{}')
    const dashboard = JSON.parse(latest.get(dashboardSub.id) ?? '{}')
    return (
      JSON.parse(latest.get(countSub.id) ?? '0') === 3 &&
      recent.length === 1 &&
      audit.length === 1 &&
      summary.audit_total === 1 &&
      (dashboard.recent_audit?.length ?? 0) === 1
    )
  })

  expect(JSON.parse(latest.get(recentSub.id)!)[0].action).toBe('add:3')
  expect(JSON.parse(latest.get(auditSub.id)!)[0].summary).toBe('add:3 -> 3')
  expect(JSON.parse(latest.get(dashboardSub.id)!).recent_audit[0].summary).toBe('add:3 -> 3')

  ws.send(JSON.stringify({ op: 'modify', add: [], remove: [auditSub.id] }))
  const cleared = await parseState(await post('Clear', 'audit'))
  expect(cleared.total).toBe(0)

  await waitFor(() => {
    apply()
    const summary = JSON.parse(latest.get(summarySub.id) ?? '{}')
    const dashboard = JSON.parse(latest.get(dashboardSub.id) ?? '{}')
    return summary.audit_total === 0 && (dashboard.recent_audit?.length ?? 1) === 0
  })

  ws.close()
}, 30_000)

test('typed DB queries, cross-actor reads, and tracked migrations survive a host restart', async () => {
  const second = await parseState(await post({ Add: { by: 4 } }))
  expect(second.count).toBe(7)

  host.child.kill()
  await host.child.exited
  host = await boot()

  const persisted = await parseState(await fetch(actorUrl(), { headers: authorized }))
  expect(persisted.count).toBe(7)

  const recentRows = await parseQuery(
    await fetch(queryUrl('counter', 'recent', JSON.stringify({ limit: 5, filter: 'all' })), { headers: authorized }),
  )
  expect(recentRows.map((row: { action: string; count: number; user: string }) => [row.action, row.count, row.user])).toEqual([
    ['add:4', 7, 'token'],
    ['add:3', 3, 'token'],
  ])

  const filteredSub = await parseQuery(
    await fetch(queryUrl('counter', 'recent', JSON.stringify({ limit: 5, filter: 'sub' })), { headers: authorized }),
  )
  expect(filteredSub).toEqual([])

  const auditEntries = await parseQuery(await fetch(queryUrl('audit', 'entries', JSON.stringify({ limit: 5 })), { headers: authorized }))
  expect(auditEntries.map((row: { source_actor: string; summary: string }) => [row.source_actor, row.summary])).toEqual([
    ['counter', 'add:4 -> 7'],
  ])

  const client = createClient({ endpoint: `http://127.0.0.1:${ports.engine}`, token: 'admin', namespace: 'default' }) as any
  const appliedMigrations = await client.counter.getOrCreate([key]).inspectRows('_stack_migrations')
  expect(appliedMigrations.map((row: { name: string }) => row.name)).toEqual([
    '0001_counter_events.sql',
    '0002_audit_entries.sql',
  ])

  const stateRows = (await client.counter.getOrCreate([key]).inspectRows('_stack_state')) as Array<{ id: number; json: string }>
  expect(stateRows.length).toBe(1)
  expect(JSON.parse(stateRows[0].json).count).toBe(7)
}, 120_000)

test('session auth supports login, HttpOnly cookies, roles, and logout revocation', async () => {
  const bobLogin = await fetch(`${host.url}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'bob', password: 'bob-password' }),
  })
  expect(bobLogin.status).toBe(200)
  const bobCookie = bobLogin.headers.get('set-cookie')?.split(';')[0] ?? ''
  expect(bobCookie.startsWith('stack_session=')).toBe(true)

  const meRes = await fetch(`${host.url}/api/auth/me`, { headers: { cookie: bobCookie } })
  expect(meRes.status).toBe(200)
  const me = (await meRes.json()) as { authenticated: boolean; user: string; roles: string[] }
  expect(me.authenticated).toBe(true)
  expect(me.user).toBe('bob')
  expect(me.roles).toEqual(['member'])

  const bobAdd = await post({ Add: { by: 2 } }, 'counter', {
    cookie: bobCookie,
    'content-type': 'application/json',
  })
  expect(bobAdd.status).toBe(200)
  expect((await parseState(bobAdd)).count).toBe(9)

  const bobClear = await post('Clear', 'audit', {
    cookie: bobCookie,
    'content-type': 'application/json',
  })
  expect(bobClear.status).toBe(400)
  expect(((await bobClear.json()) as { error: string }).error).toBe('action_rejected')

  const bobLogout = await fetch(`${host.url}/api/auth/logout`, {
    method: 'POST',
    headers: { cookie: bobCookie },
  })
  expect(bobLogout.status).toBe(200)

  const afterLogout = await fetch(`${host.url}/api/auth/me`, { headers: { cookie: bobCookie } })
  expect(afterLogout.status).toBe(401)

  const aliceLogin = await fetch(`${host.url}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'alice-password' }),
  })
  expect(aliceLogin.status).toBe(200)
  const aliceBody = (await aliceLogin.json()) as { token: string; roles: string[] }
  expect(aliceBody.roles).toContain('admin')

  const aliceClear = await post('Clear', 'audit', {
    authorization: `Bearer ${aliceBody.token}`,
    'content-type': 'application/json',
  })
  expect(aliceClear.status).toBe(200)
}, 30_000)

test('dynamic routes serve HTML on host and render with params, responsive viewport, and text input in client wasm', async () => {
  const pageRes = await fetch(`${host.url}/counters/alpha`)
  expect(pageRes.status).toBe(200)
  expect(pageRes.headers.get('content-type')).toContain('text/html')

  const wasm = readFileSync(join(root, 'gen/client.wasm'))
  expect(wasm.includes('STACK_AUTH_SECRET')).toBe(false)
  expect(wasm.includes('STACK_USERS')).toBe(false)
  expect(verifyEnvSeparation(true)).toEqual([])

  const render = await loadWasm(wasm, 'stack_client')
  const detailView = render({
    path: '/counters/alpha',
    key: 'main',
    cache: [
      { id: 'counter/alpha/count/', data: '12', error: '' },
      { id: 'counter/alpha/summary/', data: JSON.stringify({ count: 12, total_events: 4, audit_total: 4 }), error: '' },
    ],
    local: [],
    click: [],
    pressed: '',
    viewport: [800, 500],
    text_input: '+',
  })
  expect(detailView.ok).toBe(true)
  expect(detailView.draw.texts.map((t: { text: string }) => t.text)).toContain('Counter alpha: 12')
  expect(detailView.draw.quads[0].w).toBe(800)
  expect(detailView.draw.quads[0].h).toBe(500)
  expect(detailView.mutations.length).toBe(1)
  expect(detailView.mutations[0].key).toBe('alpha')
})

test('deploy --dry-run validates production config and emits deployment artifacts', async () => {
  const prevEndpoint = process.env.RIVET_ENDPOINT
  const prevRunner = process.env.STACK_RUNNER_URL
  const prevSecret = process.env.STACK_AUTH_SECRET
  const prevUsers = process.env.STACK_USERS
  try {
    delete process.env.RIVET_ENDPOINT
    delete process.env.STACK_RUNNER_URL
    delete process.env.STACK_AUTH_SECRET
    delete process.env.STACK_USERS
    const invalid = await runDeploy(['--dry-run'], true)
    expect(invalid.ok).toBe(false)
    expect(invalid.diagnostics.map((d) => d.code)).toContain('missing_rivet_endpoint')
    expect(invalid.diagnostics.map((d) => d.code)).toContain('missing_runner_url')
    expect(invalid.diagnostics.map((d) => d.code)).toContain('missing_auth_config')

    process.env.RIVET_ENDPOINT = 'https://prod:prod-token-xyz@api.rivet.gg'
    process.env.STACK_RUNNER_URL = 'https://app.example.com'
    process.env.STACK_AUTH_SECRET = 'prod-signing-secret'
    const secretOnly = await runDeploy(['--dry-run'], true)
    expect(secretOnly.ok).toBe(false)
    expect(secretOnly.diagnostics.map((d) => d.code)).toContain('missing_auth_config')

    process.env.STACK_USERS = usersJson
    const valid = await runDeploy(['--dry-run'], true)
    expect(valid.ok).toBe(true)
    expect(existsSync(join(root, 'gen/deploy/rivet-runner.json'))).toBe(true)
    expect(existsSync(join(root, 'gen/deploy/Dockerfile'))).toBe(true)
    const deployJson = readFileSync(join(root, 'gen/deploy/deploy.json'), 'utf8')
    expect(deployJson).not.toContain('prod-token-xyz')
    expect(deployJson).not.toContain('prod-signing-secret')
  } finally {
    if (prevEndpoint === undefined) delete process.env.RIVET_ENDPOINT
    else process.env.RIVET_ENDPOINT = prevEndpoint
    if (prevRunner === undefined) delete process.env.STACK_RUNNER_URL
    else process.env.STACK_RUNNER_URL = prevRunner
    if (prevSecret === undefined) delete process.env.STACK_AUTH_SECRET
    else process.env.STACK_AUTH_SECRET = prevSecret
    if (prevUsers === undefined) delete process.env.STACK_USERS
    else process.env.STACK_USERS = prevUsers
  }
}, 60_000)

test('the client bundle renders multi-query routes, emits wanted subs and typed mutations, and carries no server env names', async () => {
  const wasm = readFileSync(join(root, 'gen/client.wasm'))
  expect(wasm.includes('STACK_AUTH_TOKEN')).toBe(false)
  const render = await loadWasm(wasm, 'stack_client')

  const recentArgs = JSON.stringify({ limit: 4, filter: 'all' })
  const indexCache = [
    { id: 'counter/main/count/', data: '41', error: '' },
    { id: `counter/main/recent/${recentArgs}`, data: '[]', error: '' },
    { id: 'audit/main/total/', data: '2', error: '' },
  ]
  const indexView = render({
    path: '/',
    key: 'main',
    cache: indexCache,
    local: [],
    click: [],
    pressed: 'up',
  })
  expect(indexView.ok).toBe(true)
  expect(indexView.wanted.length).toBe(3)
  expect(indexView.mutations.map((m: { actor: string; action: string }) => [m.actor, JSON.parse(m.action)])).toEqual([
    ['counter', { Add: { by: 1 } }],
  ])
  expect(indexView.draw.texts.map((label: { text: string }) => label.text)).toContain('Count: 41')
  expect(indexView.draw.texts.map((label: { text: string }) => label.text)).toContain('Audit entries: 2')

  const plusQuad = indexView.draw.quads.find((q: { w: number; h: number }) => q.w === 48 && q.h === 32)
  expect(plusQuad).toBeDefined()
  const optimisticClick = render({
    path: '/',
    key: 'main',
    cache: indexCache,
    local: [],
    click: [plusQuad.x + 1, plusQuad.y + 1],
    pressed: '',
  })
  expect(optimisticClick.mutations.length).toBe(1)
  expect(optimisticClick.mutations[0].optimistic).toEqual([{ id: 'counter/main/count/', data: '42', error: '' }])

  const filterQuad = indexView.draw.quads.find((q: { w: number; h: number }) => q.w === 92 && q.h === 32)
  expect(filterQuad).toBeDefined()
  const filterClick = render({
    path: '/',
    key: 'main',
    cache: indexCache,
    local: [],
    click: [filterQuad.x + 1, filterQuad.y + 1],
    pressed: '',
  })
  expect(filterClick.local_changed).toBe(true)
  const filteredView = render({
    path: '/',
    key: 'main',
    cache: indexCache,
    local: filterClick.local,
    click: [],
    pressed: '',
  })
  expect(filteredView.wanted.some((sub: { query: string; args: string }) => sub.query === 'recent' && sub.args === JSON.stringify({ limit: 4, filter: 'add' }))).toBe(true)

  const auditArgs = JSON.stringify({ limit: 5 })
  const auditView = render({
    path: '/audit',
    key: 'main',
    cache: [
      { id: 'audit/main/total/', data: '3', error: '' },
      { id: `audit/main/entries/${auditArgs}`, data: '[]', error: '' },
    ],
    local: [],
    click: [],
    pressed: 'c',
  })
  expect(auditView.ok).toBe(true)
  expect(auditView.wanted.length).toBe(2)
  expect(auditView.mutations.map((m: { actor: string; action: string }) => [m.actor, JSON.parse(m.action)])).toEqual([
    ['audit', 'Clear'],
  ])
  expect(auditView.draw.texts.map((label: { text: string }) => label.text)).toContain('Audit log: 3')

  const missing = render({ path: '/missing', key: 'main', cache: [], local: [], click: [], pressed: '' })
  expect(missing.ok).toBe(false)
  expect(missing.diagnostic.code).toBe('not_found')
})

test('cli blood check and SQL schema check return empty diagnostics on valid project', async () => {
  expect(checkProjectSql(root)).toEqual([])
  const checked = await runBloodCheck(false)
  expect(checked.ok).toBe(true)
  expect(checked.diagnostics).toEqual([])
})

test('row-level /api/sync invalidation only reruns queries whose predicate matches the write', async () => {
  const isoKey = `row-inv-${Date.now()}`
  const ws = new WebSocket(`${host.url.replace('http', 'ws')}/api/sync?token=${secret}`)
  const messages: Array<{ op: string; version: number; updates: Array<{ id: string; data: string; error: string }> }> = []
  let wake: (() => void) | null = null
  ws.onmessage = (event) => {
    messages.push(JSON.parse(String(event.data)))
    wake?.()
    wake = null
  }
  const waitFor = async (predicate: () => boolean, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('timed out waiting for row-level sync transition')
      await new Promise<void>((resolve) => {
        wake = resolve
        setTimeout(resolve, 100)
      })
    }
  }
  await new Promise((done) => (ws.onopen = done))

  const latest = new Map<string, string>()
  const apply = () => {
    while (messages.length > 0) {
      const msg = messages.shift()!
      if (msg.op === 'transition') {
        for (const u of msg.updates) latest.set(u.id, u.data)
      }
    }
  }

  const addArgs = JSON.stringify({ limit: 5, filter: 'add' })
  const subArgs = JSON.stringify({ limit: 5, filter: 'sub' })
  const addSub = { id: `counter/${isoKey}/recent/${addArgs}`, actor: 'counter', key: isoKey, query: 'recent', args: addArgs }
  const subSub = { id: `counter/${isoKey}/recent/${subArgs}`, actor: 'counter', key: isoKey, query: 'recent', args: subArgs }

  ws.send(JSON.stringify({ op: 'modify', add: [addSub, subSub], remove: [] }))
  await waitFor(() => {
    apply()
    return latest.has(addSub.id) && latest.has(subSub.id)
  })
  await Bun.sleep(200)

  const rivet = createClient({ endpoint: `http://127.0.0.1:${ports.engine}`, token: 'admin', namespace: 'default' }) as any
  const handle = rivet.counter.getOrCreate([isoKey])
  const beforeAdd = (await handle.inspectQueryCount('recent', addArgs)) as number
  const beforeSub = (await handle.inspectQueryCount('recent', subArgs)) as number

  const addRes = await fetch(`${host.url}/api/actors/counter/${isoKey}`, {
    method: 'POST',
    headers: authorized,
    body: JSON.stringify({ action: { Add: { by: 3 } } }),
  })
  expect(addRes.status).toBe(200)

  await waitFor(() => {
    apply()
    return JSON.parse(latest.get(addSub.id) ?? '[]').length === 1
  })
  await Bun.sleep(200)

  const afterAdd_addCount = (await handle.inspectQueryCount('recent', addArgs)) as number
  const afterAdd_subCount = (await handle.inspectQueryCount('recent', subArgs)) as number
  expect(afterAdd_addCount).toBe(beforeAdd + 1)
  expect(afterAdd_subCount).toBe(beforeSub)

  const subRes = await fetch(`${host.url}/api/actors/counter/${isoKey}`, {
    method: 'POST',
    headers: authorized,
    body: JSON.stringify({ action: { Add: { by: -1 } } }),
  })
  expect(subRes.status).toBe(200)

  await waitFor(() => {
    apply()
    return JSON.parse(latest.get(subSub.id) ?? '[]').length === 1
  })
  await Bun.sleep(200)

  const afterSub_addCount = (await handle.inspectQueryCount('recent', addArgs)) as number
  const afterSub_subCount = (await handle.inspectQueryCount('recent', subArgs)) as number
  expect(afterSub_addCount).toBe(afterAdd_addCount)
  expect(afterSub_subCount).toBe(beforeSub + 1)

  ws.close()
}, 30_000)
