import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { startEngine, startHost } from '../cli/stack'

const root = resolve(import.meta.dir, '..')
const ports = { engine: 6446, runner: 6447, gateway: 8794 }
const BASE = `http://127.0.0.1:${ports.gateway}`

async function runCli(args: string[], cwd = root): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(['bun', join(root, 'cli/stack.ts'), ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, stdout, stderr }
}

describe('local dev dashboard (/_stack)', () => {
  let host: Awaited<ReturnType<typeof startHost>>

  beforeAll(async () => {
    await startEngine('blood-stack-dashboard-test', ports.engine)
    host = await startHost(ports, { STACK_DISABLE_CRONS: '1' })
  }, 60_000)

  afterAll(async () => {
    if (host) {
      host.child.kill()
      await host.child.exited
    }
  })

  test('serves HTML UI and overview/actors/routes/migrations/crons JSON APIs', async () => {
    const htmlRes = await fetch(`${BASE}/_stack`)
    expect(htmlRes.status).toBe(200)
    expect(htmlRes.headers.get('content-type')).toContain('text/html')
    expect(await htmlRes.text()).toContain('blood-stack dashboard')

    const overview = (await fetch(`${BASE}/_stack/api/overview`).then((r) => r.json())) as {
      prod: boolean
      dashboardEnabled: boolean
      actors: string[]
      routes: string[]
      routePatterns: string[]
      migrations: { name: string; checksum: string }[]
      crons: { name: string; enabled: boolean }[]
    }
    expect(overview.prod).toBe(false)
    expect(overview.dashboardEnabled).toBe(true)
    expect(overview.actors).toContain('counter')
    expect(overview.actors).toContain('audit')
    expect(overview.routes).toContain('index')
    expect(overview.routePatterns).toContain('/')
    expect(overview.migrations.length).toBeGreaterThanOrEqual(2)
    expect(overview.crons.some((c) => c.name === 'counter_heartbeat' && c.enabled === false)).toBe(true)

    const actors = (await fetch(`${BASE}/_stack/api/actors`).then((r) => r.json())) as {
      actors: { name: string; queries: string[]; actions: string[] }[]
    }
    const counter = actors.actors.find((a) => a.name === 'counter')
    expect(counter).toBeDefined()
    expect(counter!.queries).toContain('count')
    expect(counter!.queries).toContain('recent')

    const routes = (await fetch(`${BASE}/_stack/api/routes`).then((r) => r.json())) as {
      routes: { route: string; pattern: string }[]
    }
    expect(routes.routes.some((r) => r.route === 'index' && r.pattern === '/')).toBe(true)
  })

  test('browses SQLite tables, enforces read-only SQL runner, and inspects scheduled jobs + migrations', async () => {
    const key = `dash-sql-${Date.now()}`
    const addRes = await fetch(`${BASE}/api/actors/counter/${key}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: { Add: { by: 7 } } }),
    })
    expect(addRes.status).toBe(200)

    const schedRes = await fetch(`${BASE}/api/actors/counter/${key}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: { ScheduleAdd: { by: 2, delay_ms: 60000 } } }),
    })
    expect(schedRes.status).toBe(200)

    const tables = (await fetch(`${BASE}/_stack/api/db/tables?actor=counter&key=${key}`).then((r) => r.json())) as {
      actor: string
      key: string
      stateJson: string
      migrations: { name: string; checksum: string; applied_at: number }[]
      tables: { name: string; rowCount: number }[]
      scheduledJobs: { actor: string; status: string; credential?: string }[]
    }
    expect(tables.actor).toBe('counter')
    expect(tables.key).toBe(key)
    expect(JSON.parse(tables.stateJson).count).toBe(7)
    expect(tables.migrations.length).toBeGreaterThanOrEqual(2)
    expect(tables.tables.some((t) => t.name === 'counter_events' && t.rowCount === 1)).toBe(true)
    expect(tables.scheduledJobs.length).toBeGreaterThanOrEqual(1)
    expect(tables.scheduledJobs[0].credential).toBeUndefined()

    const rowsRes = (await fetch(
      `${BASE}/_stack/api/db/rows?actor=counter&key=${key}&table=counter_events&limit=10`,
    ).then((r) => r.json())) as {
      table: string
      columns: string[]
      rows: { action: string; count: number }[]
      total: number
    }
    expect(rowsRes.table).toBe('counter_events')
    expect(rowsRes.total).toBe(1)
    expect(rowsRes.rows[0].action).toBe('add:7')
    expect(rowsRes.rows[0].count).toBe(7)

    const jobRows = (await fetch(
      `${BASE}/_stack/api/db/rows?actor=counter&key=${key}&table=_stack_scheduled_jobs&limit=10`,
    ).then((r) => r.json())) as { columns: string[]; rows: Record<string, unknown>[] }
    expect(jobRows.columns).not.toContain('credential')

    const selectRes = (await fetch(`${BASE}/_stack/api/db/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        actor: 'counter',
        key,
        sql: 'SELECT action, count FROM counter_events WHERE count = ?',
        params: ['7'],
      }),
    }).then((r) => r.json())) as { columns: string[]; rows: { action: string; count: number }[]; rowCount: number }
    expect(selectRes.rowCount).toBe(1)
    expect(selectRes.columns).toEqual(['action', 'count'])
    expect(selectRes.rows[0].action).toBe('add:7')

    const explainRes = await fetch(`${BASE}/_stack/api/db/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actor: 'counter', key, sql: 'EXPLAIN UPDATE counter_events SET count = 0' }),
    })
    expect(explainRes.status).toBe(200)

    const bracketRes = await fetch(`${BASE}/_stack/api/db/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actor: 'counter', key, sql: 'SELECT action AS [delete] FROM counter_events' }),
    })
    expect(bracketRes.status).toBe(200)

    for (const okPragma of ['PRAGMA quick_check(1)', 'PRAGMA table_info([counter_events])']) {
      const pragmaRes = await fetch(`${BASE}/_stack/api/db/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ actor: 'counter', key, sql: okPragma }),
      })
      expect(pragmaRes.status).toBe(200)
    }

    for (const badSql of [
      "INSERT INTO counter_events (action, count, user) VALUES ('x', 1, 'a')",
      'DELETE FROM counter_events',
      'DROP TABLE counter_events',
      'SELECT 1; DELETE FROM counter_events',
      'PRAGMA query_only = OFF',
      'PRAGMA optimize',
      'PRAGMA "wal_checkpoint"(table_info)',
      'SELECT credential AS tok FROM _stack_scheduled_jobs',
      'SELECT * FROM "_stack_scheduled_jobs"',
    ]) {
      const badRes = await fetch(`${BASE}/_stack/api/db/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ actor: 'counter', key, sql: badSql }),
      })
      expect(badRes.status).toBe(400)
    }

    const jobsApi = (await fetch(`${BASE}/_stack/api/jobs?actor=counter&key=${key}`).then((r) => r.json())) as {
      scheduledJobs: { actor: string; status: string }[]
      crons: { name: string }[]
    }
    expect(jobsApi.scheduledJobs.length).toBeGreaterThanOrEqual(1)
    expect(jobsApi.crons.some((c) => c.name === 'counter_heartbeat')).toBe(true)

    const migsApi = (await fetch(`${BASE}/_stack/api/migrations?actor=counter&key=${key}`).then((r) => r.json())) as {
      defined: { name: string }[]
      applied: { actor: string; key: string; migrations: { name: string }[] }[]
    }
    expect(migsApi.defined.length).toBeGreaterThanOrEqual(2)
    expect(migsApi.applied.length).toBe(1)
    expect(migsApi.applied[0].migrations.length).toBe(migsApi.defined.length)
  })

  test('tracks live /api/sync subscriptions, read-set predicates, invalidations, and recent mutations', async () => {
    const key = `dash-sync-${Date.now()}`
    const ws = new WebSocket(`ws://127.0.0.1:${ports.gateway}/api/sync`)
    const received: any[] = []
    await new Promise<void>((res, rej) => {
      ws.onopen = () => res()
      ws.onerror = () => rej(new Error('ws failed'))
      ws.onmessage = (ev) => received.push(JSON.parse(String(ev.data)))
    })

    try {
      ws.send(
        JSON.stringify({
          op: 'modify',
          add: [
            {
              id: 'sub-recent',
              actor: 'counter',
              key,
              query: 'recent',
              args: JSON.stringify({ limit: 5, filter: 'add' }),
            },
          ],
          remove: [],
        }),
      )

      const deadline = Date.now() + 5000
      while (received.length === 0 && Date.now() < deadline) await Bun.sleep(50)
      expect(received.length).toBeGreaterThanOrEqual(1)

      const beforeSync = (await fetch(`${BASE}/_stack/api/sync`).then((r) => r.json())) as {
        sockets: {
          socketId: string
          subscriptions: { id: string; query: string; tables: string[]; reads: { table: string; orGroups: any[][] }[] }[]
        }[]
        recentInvalidations: any[]
        recentMutations: any[]
      }
      expect(beforeSync.sockets.length).toBeGreaterThanOrEqual(1)
      const sub = beforeSync.sockets.flatMap((s) => s.subscriptions).find((s) => s.id === 'sub-recent')
      expect(sub).toBeDefined()
      expect(sub!.tables).toContain('counter_events')
      expect(sub!.reads.length).toBeGreaterThanOrEqual(1)

      await fetch(`${BASE}/api/actors/counter/${key}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: { Add: { by: 4 } } }),
      })

      const deadline2 = Date.now() + 5000
      while (received.length < 2 && Date.now() < deadline2) await Bun.sleep(50)
      expect(received.length).toBeGreaterThanOrEqual(2)

      const afterSync = (await fetch(`${BASE}/_stack/api/sync`).then((r) => r.json())) as {
        recentInvalidations: { actor: string; key: string; query: string; dbHit: boolean }[]
        recentMutations: { actor: string; key: string; ok: boolean; tables: string[] }[]
      }
      expect(afterSync.recentInvalidations.some((i) => i.actor === 'counter' && i.key === key && i.query === 'recent')).toBe(true)
      expect(afterSync.recentMutations.some((m) => m.actor === 'counter' && m.key === key && m.ok)).toBe(true)
    } finally {
      ws.close()
    }
  })
})

describe('dashboard prod-mode gating', () => {
  beforeAll(async () => {
    await startEngine('blood-stack-dashboard-test', ports.engine)
  }, 60_000)

  test('disables /_stack by default when STACK_PROD=1', async () => {
    const prodPorts = { engine: ports.engine, runner: 6448, gateway: 8795 }
    const prodHost = await startHost(prodPorts, {
      STACK_PROD: '1',
      STACK_DEV: '1',
      STACK_DISABLE_CRONS: '1',
    })
    try {
      const htmlRes = await fetch(`${prodHost.url}/_stack`)
      expect(htmlRes.status).toBe(404)
      const apiRes = await fetch(`${prodHost.url}/_stack/api/overview`)
      expect(apiRes.status).toBe(404)
    } finally {
      prodHost.child.kill()
      await prodHost.child.exited
    }
  }, 30_000)

  test('gates /_stack by admin auth when STACK_PROD=1 and STACK_DASHBOARD=1', async () => {
    const prodPorts = { engine: ports.engine, runner: 6449, gateway: 8796 }
    const users = JSON.stringify([
      { id: 'u-editor', username: 'editor', password: 'editor-pass', roles: ['editor'] },
      { id: 'u-admin', username: 'admin', password: 'admin-pass', roles: ['admin'] },
    ])
    const prodHost = await startHost(prodPorts, {
      STACK_PROD: '1',
      STACK_DEV: '1',
      STACK_DASHBOARD: '1',
      STACK_DISABLE_CRONS: '1',
      STACK_AUTH_SECRET: 'prod-dashboard-secret',
      STACK_AUTH_TOKEN: 'prod-service-token',
      STACK_USERS: users,
    })
    try {
      expect((await fetch(`${prodHost.url}/_stack`)).status).toBe(401)
      expect((await fetch(`${prodHost.url}/_stack/api/overview`)).status).toBe(401)

      const editorLogin = (await fetch(`${prodHost.url}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'editor', password: 'editor-pass' }),
      }).then((r) => r.json())) as { token: string }
      expect(
        (await fetch(`${prodHost.url}/_stack/api/overview`, { headers: { authorization: `Bearer ${editorLogin.token}` } }))
          .status,
      ).toBe(403)

      const adminLogin = (await fetch(`${prodHost.url}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'admin-pass' }),
      }).then((r) => r.json())) as { token: string }
      const adminOverview = await fetch(`${prodHost.url}/_stack/api/overview`, {
        headers: { authorization: `Bearer ${adminLogin.token}` },
      })
      expect(adminOverview.status).toBe(200)
      const body = (await adminOverview.json()) as { prod: boolean; dashboardEnabled: boolean }
      expect(body.prod).toBe(true)
      expect(body.dashboardEnabled).toBe(true)

      const tokenRes = await fetch(`${prodHost.url}/_stack/api/overview`, {
        headers: { authorization: 'Bearer prod-service-token' },
      })
      expect(tokenRes.status).toBe(200)
    } finally {
      prodHost.child.kill()
      await prodHost.child.exited
    }
  }, 30_000)
})

describe('project scaffolding CLI (stack init)', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'blood-stack-init-e2e-'))
  const appDir = join(tempRoot, 'my-starter-app')

  afterAll(() => {
    rmSync(tempRoot, { recursive: true, force: true })
  })

  test('scaffolds, checks, diffs migrations, builds, and runs cleanly', async () => {
    const initRes = await runCli(['init', appDir, '--json'])
    expect(initRes.code).toBe(0)
    const initJson = JSON.parse(initRes.stdout.trim()) as { ok: boolean; packageName: string; files: string[] }
    expect(initJson.ok).toBe(true)
    expect(initJson.packageName).toBe('my_starter_app')
    for (const rel of [
      'package.blood',
      'app/actors/items.blood',
      'app/routes/index.blood',
      'app/db/schema.blood',
      'app/db/migrations/0001_init.sql',
      'app/env.blood',
      'app/middleware.blood',
    ]) {
      expect(existsSync(join(appDir, rel))).toBe(true)
    }

    const refuseRes = await runCli(['init', appDir, '--json'])
    expect(refuseRes.code).toBe(1)

    const checkRes = await runCli(['check', '--dir', appDir, '--json'])
    expect(checkRes.code).toBe(0)
    expect(JSON.parse(checkRes.stdout.trim()).ok).toBe(true)

    const diffRes = await runCli(['db', 'diff', '--dir', appDir, '--json'])
    expect(diffRes.code).toBe(0)
    expect(JSON.parse(diffRes.stdout.trim()).inSync).toBe(true)

    const buildRes = await runCli(['build', '--dir', appDir, '--json'])
    expect(buildRes.code).toBe(0)
    expect(existsSync(join(appDir, 'gen/server.wasm'))).toBe(true)
    expect(existsSync(join(appDir, 'gen/client.wasm'))).toBe(true)
    expect(existsSync(join(appDir, 'gen/native'))).toBe(true)

    await startEngine('blood-stack-dashboard-test', ports.engine)
    const appHost = await startHost(
      { engine: ports.engine, runner: 6450, gateway: 8797 },
      { STACK_PROJECT_DIR: appDir, STACK_DISABLE_CRONS: '1' },
    )
    try {
      const itemKey = `init-${Date.now()}`
      const addRes = await fetch(`${appHost.url}/api/actors/items/${itemKey}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: { Add: { title: 'First scaffolded item' } } }),
      })
      expect(addRes.status).toBe(200)
      const listRes = (await fetch(`${appHost.url}/api/query/items/${itemKey}/list`).then((r) => r.json())) as { data: string }
      const rows = JSON.parse(listRes.data) as { title: string }[]
      expect(rows.length).toBe(1)
      expect(rows[0].title).toBe('First scaffolded item')

      const dashRes = (await fetch(`${appHost.url}/_stack/api/overview`).then((r) => r.json())) as { actors: string[] }
      expect(dashRes.actors).toEqual(['items'])
    } finally {
      appHost.child.kill()
      await appHost.child.exited
    }

    writeFileSync(join(appDir, 'extra.txt'), 'keep')
    const forceRes = await runCli(['init', appDir, '--force', '--json'])
    expect(forceRes.code).toBe(0)
  }, 180_000)
})
