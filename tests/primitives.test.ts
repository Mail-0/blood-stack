import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startEngine, startHost } from '../cli/stack'
import {
  checkCronsSource,
  matchesCron,
  nextCronRun,
  parseCronExpression,
} from '../host/cron'
import { parseEnvSchema, parseEnvValue, resolveEnv } from '../host/env'
import {
  actorSchemaName,
  createPostgresConnection,
  createSqlDriverFromEnv,
  createSqliteConnection,
  translateMigrationForPostgres,
  translatePlaceholdersToPostgres,
} from '../host/sql'
import {
  clampSignedUrlTtl,
  createLocalStorageBackend,
  signLocalStorageToken,
  verifyLocalStorageToken,
} from '../host/storage'

const ROOT = join(import.meta.dir, '..')
const ports = { engine: 6456, runner: 6457, gateway: 8804 }

describe('signed storage URLs (unit)', () => {
  test('sign and verify local storage tokens', () => {
    const secret = 'test-signing-secret-123'
    const now = 1_700_000_000_000
    const expiresAt = now + 60_000
    const sig = signLocalStorageToken(secret, 'PUT', 'blob001', expiresAt, 'image/png', 'user-1')

    expect(
      verifyLocalStorageToken(secret, 'PUT', 'blob001', expiresAt, sig, 'image/png', 'user-1', now).ok,
    ).toBe(true)
    expect(
      verifyLocalStorageToken(secret, 'GET', 'blob001', expiresAt, sig, 'image/png', 'user-1', now).ok,
    ).toBe(false)
    expect(
      verifyLocalStorageToken(secret, 'PUT', 'blob001', expiresAt, sig, 'text/plain', 'user-1', now).ok,
    ).toBe(false)
    expect(
      verifyLocalStorageToken(secret, 'PUT', 'blob001', expiresAt, sig, 'image/png', 'user-2', now).ok,
    ).toBe(false)
    expect(
      verifyLocalStorageToken(secret, 'PUT', 'blob001', expiresAt, 'deadbeef', 'image/png', 'user-1', now).ok,
    ).toBe(false)
    expect(
      verifyLocalStorageToken(secret, 'PUT', 'blob001', expiresAt, sig, 'image/png', 'user-1', expiresAt + 1).ok,
    ).toBe(false)
  })

  test('clamps TTL bounds', () => {
    expect(clampSignedUrlTtl(0, 300)).toBe(300)
    expect(clampSignedUrlTtl(-5, 300)).toBe(300)
    expect(clampSignedUrlTtl(120, 300)).toBe(120)
    expect(clampSignedUrlTtl(999_999, 300)).toBe(86_400)
  })

  test('local storage backend supports signed upload and download roundtrip', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'blood-stack-storage-unit-'))
    try {
      const backend = createLocalStorageBackend({
        dir,
        maxBytes: 1024 * 1024,
        publicUrl: '',
        signingSecret: 'unit-secret',
        defaultSignedUrlTtlSecs: 300,
      })
      const upload = await backend.generateUploadUrl('text/plain', 120, 'owner-1')
      expect(upload.method).toBe('PUT')
      expect(upload.url).toContain(`/api/storage/upload/${upload.id}?`)
      expect(upload.expiresAt).toBeGreaterThan(Date.now())

      const bytes = new TextEncoder().encode('hello signed world')
      const stored = await backend.putWithId(upload.id, 'text/plain', bytes, 'owner-1')
      expect(stored.id).toBe(upload.id)
      expect(stored.size).toBe(bytes.byteLength)

      const signedGet = await backend.getSignedUrl(upload.id, 60)
      expect(signedGet).not.toBeNull()
      expect(signedGet!.method).toBe('GET')
      expect(signedGet!.url).toContain(`/api/storage/${upload.id}?`)

      const got = await backend.get(upload.id)
      expect(got).not.toBeNull()
      expect(new TextDecoder().decode(got!.bytes)).toBe('hello signed world')
      const meta = await backend.getMeta(upload.id)
      expect(meta?.owner).toBe('owner-1')

      expect(await backend.delete(upload.id)).toBe(true)
      expect(await backend.getSignedUrl(upload.id, 60)).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('cron expressions (unit)', () => {
  test('parses valid 5-field expressions and computes next run', () => {
    const parsed = parseCronExpression('*/5 * * * *')
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.schedule.minutes.size).toBe(12)
    expect(parsed.schedule.minutes.has(0)).toBe(true)
    expect(parsed.schedule.minutes.has(55)).toBe(true)
    expect(parsed.schedule.minutes.has(3)).toBe(false)

    const from = new Date(Date.UTC(2026, 0, 1, 10, 2, 30))
    const next = nextCronRun(parsed.schedule, from)
    expect(next.getTime()).toBe(Date.UTC(2026, 0, 1, 10, 5, 0))
  })

  test('supports Sunday as 0 or 7 and dom/dow OR semantics', () => {
    const sunday7 = parseCronExpression('0 12 * * 7')
    expect(sunday7.ok).toBe(true)
    if (!sunday7.ok) return
    expect(matchesCron(sunday7.schedule, new Date(Date.UTC(2026, 0, 4, 12, 0)))).toBe(true)
    expect(matchesCron(sunday7.schedule, new Date(Date.UTC(2026, 0, 5, 12, 0)))).toBe(false)

    const bothRestricted = parseCronExpression('0 9 15 * 1')
    expect(bothRestricted.ok).toBe(true)
    if (!bothRestricted.ok) return
    expect(matchesCron(bothRestricted.schedule, new Date(Date.UTC(2026, 0, 15, 9, 0)))).toBe(true)
    expect(matchesCron(bothRestricted.schedule, new Date(Date.UTC(2026, 0, 5, 9, 0)))).toBe(true)
    expect(matchesCron(bothRestricted.schedule, new Date(Date.UTC(2026, 0, 6, 9, 0)))).toBe(false)
  })

  test('rejects invalid cron expressions and validates crons source', () => {
    expect(parseCronExpression('* * * *').ok).toBe(false)
    expect(parseCronExpression('60 * * * *').ok).toBe(false)
    expect(parseCronExpression('*/0 * * * *').ok).toBe(false)
    expect(parseCronExpression('10-5 * * * *').ok).toBe(false)
    expect(parseCronExpression('0 0 31 2 *').ok).toBe(false)
    expect(parseCronExpression('0 0 31 4 *').ok).toBe(false)

    const badSrc = `
      pub fn register(mut crons: stack.Crons) {
        crons.cron<Action>("bad", "75 * * * *", "counter", "k", Action.Add { by: 1 })
      }
    `
    const diags = checkCronsSource(badSrc)
    expect(diags.length).toBe(1)
    expect(diags[0].code).toBe('invalid_cron_expression')
  })
})

describe('typed env schema (unit)', () => {
  test('parses typed fields, Option<T>, and defaults', () => {
    const src = `
      @derive(std.Json)
      pub struct Env {
        pub STACK_AUTH_TOKEN: str
        pub STACK_MAX_STEP: i64 = 100
        pub STACK_DEBUG_MODE: bool = false
        pub STACK_RATIO: f64 = 1.5
        pub STACK_APP_LABEL: Option<str> = .None
        pub STACK_OPTIONAL_LIMIT: Option<i64> = .Some(25)
      }
    `
    const schema = parseEnvSchema(src)
    expect(schema.diagnostics).toEqual([])
    expect(schema.fields.length).toBe(6)
    expect(schema.fields[1]).toMatchObject({ name: 'STACK_MAX_STEP', type: 'i64', hasDefault: true, defaultValue: 100 })
    expect(schema.fields[2]).toMatchObject({ name: 'STACK_DEBUG_MODE', type: 'bool', hasDefault: true, defaultValue: false })
    expect(schema.fields[4]).toMatchObject({ name: 'STACK_APP_LABEL', type: 'Option<str>', hasDefault: true, defaultValue: null })
    expect(schema.fields[5]).toMatchObject({ name: 'STACK_OPTIONAL_LIMIT', type: 'Option<i64>', hasDefault: true, defaultValue: 25 })

    const envMap: Record<string, string | undefined> = {
      STACK_AUTH_TOKEN: 'secret-tok',
      STACK_MAX_STEP: '42',
      STACK_DEBUG_MODE: 'true',
      STACK_APP_LABEL: 'staging',
    }
    const resolved = resolveEnv(schema.fields, (k) => envMap[k])
    expect(resolved.diagnostics).toEqual([])
    expect(resolved.values).toEqual({
      STACK_AUTH_TOKEN: 'secret-tok',
      STACK_MAX_STEP: 42,
      STACK_DEBUG_MODE: true,
      STACK_RATIO: 1.5,
      STACK_APP_LABEL: 'staging',
      STACK_OPTIONAL_LIMIT: 25,
    })
  })

  test('reports diagnostics for invalid typed env values and missing required fields', () => {
    const schema = parseEnvSchema(`
      pub struct Env {
        pub REQUIRED_COUNT: i64
        pub ENABLE_FLAG: bool = false
      }
    `)
    const missing = resolveEnv(schema.fields, () => undefined, { strictRequired: true })
    expect(missing.diagnostics.some((d) => d.code === 'missing_env_var')).toBe(true)

    const badValues: Record<string, string> = { REQUIRED_COUNT: 'abc', ENABLE_FLAG: 'maybe' }
    const badInt = resolveEnv(schema.fields, (k) => badValues[k])
    expect(badInt.diagnostics.length).toBe(2)
    expect(badInt.diagnostics[0].code).toBe('invalid_env_value')
    expect(badInt.diagnostics[1].code).toBe('invalid_env_value')

    expect(parseEnvValue('1', 'bool')).toEqual({ ok: true, value: true })
    expect(parseEnvValue('0', 'bool')).toEqual({ ok: true, value: false })
    expect(parseEnvValue('nope', 'i64').ok).toBe(false)
  })
})

describe('SQL driver and Postgres adapter (unit)', () => {
  test('translates ? placeholders to $1..$n and quotes reserved user identifier', () => {
    const sql = `SELECT id, user, 'what?' AS q, "col?" FROM items WHERE a = ? AND b = ? -- ?\n/* ? */ AND c = ?`
    expect(translatePlaceholdersToPostgres(sql)).toBe(
      `SELECT id, "user", 'what?' AS q, "col?" FROM items WHERE a = $1 AND b = $2 -- ?\n/* ? */ AND c = $3`,
    )
    expect(translatePlaceholdersToPostgres('SELECT USER')).toBe('SELECT USER')
    expect(translatePlaceholdersToPostgres('SELECT user')).toBe('SELECT user')
  })

  test('translates SQLite migrations for Postgres and skips FTS5 virtual tables, triggers, and rebuilds', () => {
    expect(
      translateMigrationForPostgres('CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL)'),
    ).toBe('CREATE TABLE items (id BIGSERIAL PRIMARY KEY, "user" TEXT NOT NULL)')
    expect(
      translateMigrationForPostgres('CREATE VIRTUAL TABLE items_fts USING fts5(body)'),
    ).toBeNull()
    expect(
      translateMigrationForPostgres('CREATE TRIGGER items_fts_ai AFTER INSERT ON items BEGIN INSERT INTO items_fts(rowid) VALUES (new.id); END'),
    ).toBeNull()
    expect(
      translateMigrationForPostgres("INSERT INTO audit_entries_fts(audit_entries_fts) VALUES('rebuild')"),
    ).toBeNull()
  })

  test('derives deterministic isolated Postgres schema names and validates STACK_DATABASE_URL', () => {
    const s1 = actorSchemaName('counter', 'main')
    const s2 = actorSchemaName('counter', 'main')
    const s3 = actorSchemaName('counter', 'other')
    expect(s1).toBe(s2)
    expect(s1).not.toBe(s3)
    expect(s1).toMatch(/^stack_[a-z0-9_]+_[0-9a-f]{12}$/)
    const c1 = actorSchemaName('counter', 'main', 'custom_schema')
    const c2 = actorSchemaName('counter', 'other', 'custom_schema')
    expect(c1).toMatch(/^custom_schema_counter_[0-9a-f]{12}$/)
    expect(c1).not.toBe(c2)

    expect(createSqlDriverFromEnv(undefined).dialect).toBe('sqlite')
    expect(() => createSqlDriverFromEnv('mysql://localhost/db')).toThrow()
    const pgDriver = createSqlDriverFromEnv('postgres://user:pass@127.0.0.1:5432/bloodstack')
    expect(pgDriver.dialect).toBe('postgres')
    void pgDriver.close()
  })

  test('sqlite connection supports parameterized queries, transactions, and tracked migrations', async () => {
    const { Database } = await import('bun:sqlite')
    const rawDb = new Database(':memory:')
    const rawAdapter = {
      async execute(sql: string, ...args: unknown[]) {
        const stmt = rawDb.query(sql)
        if (/^\s*(SELECT|PRAGMA|WITH)/i.test(sql)) {
          return stmt.all(...(args as any[]))
        }
        stmt.run(...(args as any[]))
        return []
      },
    }
    const conn = createSqliteConnection(rawAdapter)
    await conn.migrate([
      {
        name: '0001_init',
        checksum: 'abc123',
        statements: ['CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL)'],
      },
    ])

    await conn.transaction(async (tx) => {
      await tx.execute('INSERT INTO notes (title) VALUES (?)', 'first')
    })
    const rows = await conn.execute<{ title: string }>('SELECT title FROM notes WHERE title = ?', 'first')
    expect(rows).toEqual([{ title: 'first' }])

    await expect(
      conn.transaction(async (tx) => {
        await tx.execute('INSERT INTO notes (title) VALUES (?)', 'rolled-back')
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    const afterRollback = await conn.execute<{ title: string }>('SELECT title FROM notes')
    expect(afterRollback).toEqual([{ title: 'first' }])

    await expect(
      conn.migrate([
        {
          name: '0001_init',
          checksum: 'tampered',
          statements: ['CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL)'],
        },
      ]),
    ).rejects.toThrow(/modified after being applied/i)

    rawDb.close()
  })

  test('postgres connection translates placeholders, scopes schema, and runs transactions', async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = []
    const mockClient = {
      async unsafe<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
        calls.push({ sql, params })
        return [{ id: 1, title: 'pg-row' }] as unknown as T[]
      },
      async begin<T>(fn: (tx: { unsafe<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]> }) => Promise<T>): Promise<T> {
        return fn({
          async unsafe<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]> {
            calls.push({ sql, params })
            return [] as R[]
          },
        })
      },
    }
    const conn = createPostgresConnection(mockClient, 'stack_counter_test')
    expect(conn.dialect).toBe('postgres')
    await conn.transaction(async (tx) => {
      await tx.execute('INSERT INTO items (name, qty) VALUES (?, ?)', 'widget', 3)
    })
    expect(calls.some((c) => c.sql.includes('CREATE SCHEMA IF NOT EXISTS "stack_counter_test"'))).toBe(true)
    expect(calls.some((c) => c.sql.includes('SET LOCAL search_path TO "stack_counter_test"'))).toBe(true)
    expect(calls.some((c) => c.sql === 'INSERT INTO items (name, qty) VALUES ($1, $2)' && c.params?.[0] === 'widget' && c.params?.[1] === 3)).toBe(true)
  })
})

describe('primitives E2E (signed storage, 5-field crons, typed env, SQL overview)', () => {
  let host: Awaited<ReturnType<typeof startHost>>
  let storageDir = ''

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'blood-stack-e2e-prim-'))
    await startEngine('blood-stack-prim-test', ports.engine)
    host = await startHost(ports, {
      STACK_STORAGE_DIR: storageDir,
      STACK_STORAGE_SIGNING_SECRET: 'e2e-signing-secret',
      STACK_STORAGE_REQUIRE_SIGNED_GET: '1',
      STACK_MAX_STEP: '42',
      STACK_DEBUG_MODE: 'true',
      STACK_APP_LABEL: 'e2e-typed-label',
      STACK_AUTH_TOKEN: '',
      STACK_AUTH_SECRET: '',
      STACK_USERS: '',
    })
  }, 120_000)

  afterAll(async () => {
    if (host) {
      host.child.kill()
      await host.child.exited
    }
    if (storageDir) rmSync(storageDir, { recursive: true, force: true })
  })

  test('signed direct-upload PUT and signed GET enforce signatures and content-type', async () => {
    const reqRes = await fetch(`${host.url}/api/storage/upload-url`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contentType: 'text/plain', expiresInSecs: 120 }),
    })
    expect(reqRes.status).toBe(200)
    const upload = (await reqRes.json()) as {
      id: string
      url: string
      method: string
      contentType: string
      expiresAt: number
    }
    expect(upload.method).toBe('PUT')
    expect(upload.url).toContain(`/api/storage/upload/${upload.id}?`)

    const badCt = await fetch(`${host.url}${upload.url}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
      body: 'wrong-type',
    })
    expect(badCt.status).toBe(403)

    const putRes = await fetch(`${host.url}${upload.url}`, {
      method: 'PUT',
      headers: { 'content-type': 'text/plain' },
      body: 'direct-upload-payload',
    })
    expect(putRes.status).toBe(201)
    const putBody = (await putRes.json()) as { id: string; url: string }
    expect(putBody.url).toContain('sig=')
    const directRead = await fetch(`${host.url}${putBody.url}`)
    expect(directRead.status).toBe(200)
    expect(directRead.headers.get('cache-control')).toBe('private, no-store')
    expect(await directRead.text()).toBe('direct-upload-payload')

    const unsignedGet = await fetch(`${host.url}/api/storage/${upload.id}`)
    expect(unsignedGet.status).toBe(403)

    const signedGetReq = await fetch(`${host.url}/api/storage/${upload.id}/signed-url?expiresInSecs=60`)
    expect(signedGetReq.status).toBe(200)
    const signedGet = (await signedGetReq.json()) as { url: string; method: string }
    expect(signedGet.method).toBe('GET')

    const getRes = await fetch(`${host.url}${signedGet.url}`)
    expect(getRes.status).toBe(200)
    expect(getRes.headers.get('cache-control')).toBe('private, no-store')
    expect(await getRes.text()).toBe('direct-upload-payload')

    const tamperedGet = await fetch(`${host.url}${signedGet.url}tampered`)
    expect(tamperedGet.status).toBe(403)
  })

  test('dashboard exposes 5-field cron schedule, nextRunAt, sqlDialect, and storageMode', async () => {
    const cronsRes = await fetch(`${host.url}/_stack/api/crons`)
    expect(cronsRes.status).toBe(200)
    const crons = (await cronsRes.json()) as {
      crons: Array<{ name: string; schedule: string; interval_ms: number; nextRunAt: number | null }>
    }
    const fiveMin = crons.crons.find((c) => c.name === 'counter_five_min')
    expect(fiveMin).toBeDefined()
    expect(fiveMin!.schedule).toBe('*/5 * * * *')
    expect(fiveMin!.nextRunAt).toBeGreaterThan(Date.now() - 1000)

    const overviewRes = await fetch(`${host.url}/_stack/api/overview`)
    expect(overviewRes.status).toBe(200)
    const overview = (await overviewRes.json()) as { sqlDialect: string; storageMode: string }
    expect(overview.sqlDialect).toBe('sqlite')
    expect(overview.storageMode).toBe('local')
  })

  test('host rejects invalid typed env var and invalid STACK_DATABASE_URL at startup', async () => {
    const badEnv = Bun.spawnSync(['bun', join(ROOT, 'host/host.ts')], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: '8805',
        RUNNER_PORT: '6458',
        RIVET_ENDPOINT: `http://127.0.0.1:${ports.engine}`,
        STACK_MAX_STEP: 'not-an-int',
      },
    })
    expect(badEnv.exitCode).not.toBe(0)
    expect(badEnv.stderr.toString()).toContain('invalid_env_value')

    const badDb = Bun.spawnSync(['bun', join(ROOT, 'host/host.ts')], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: '8805',
        RUNNER_PORT: '6458',
        RIVET_ENDPOINT: `http://127.0.0.1:${ports.engine}`,
        STACK_DATABASE_URL: 'mysql://127.0.0.1:3306/nope',
      },
    })
    expect(badDb.exitCode).not.toBe(0)
    expect(badDb.stderr.toString()).toContain('invalid_database_url')
  })

  test('server typed env keys do not leak into gen/client.wasm', () => {
    const clientWasm = readFileSync(join(ROOT, 'gen/client.wasm')).toString('latin1')
    expect(clientWasm).not.toContain('STACK_MAX_STEP')
    expect(clientWasm).not.toContain('STACK_DEBUG_MODE')
    expect(clientWasm).not.toContain('STACK_APP_LABEL')
    expect(clientWasm).not.toContain('e2e-typed-label')
  })
})
