import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { actor, setup, UserError } from 'rivetkit'
import { createClient } from 'rivetkit/client'
import { db } from 'rivetkit/db'
import { loadWasm } from '../web/abi.js'

const root = resolve(import.meta.dir, '..')
const manifest = JSON.parse(readFileSync(join(root, 'gen/manifest.json'), 'utf8')) as {
  actors: string[]
  routes: string[]
  envKeys: string[]
}
const reduce = await loadWasm(readFileSync(join(root, 'gen/server.wasm')), 'stack_server')
const env = JSON.stringify(Object.fromEntries(manifest.envKeys.map((key) => [key, process.env[key] ?? ''])))

type Diagnostic = {
  source: 'compiler' | 'wasm' | 'host' | 'db' | 'cli'
  severity: 'error' | 'warning' | 'advice'
  code: string
  message: string
  actor: string
  key: string
}

function makeDiag(
  source: Diagnostic['source'],
  code: string,
  message: string,
  actorName = '',
  key = '',
): Diagnostic {
  return { source, severity: 'error', code, message, actor: actorName, key }
}

function logDiagnostic(diagnostic: Diagnostic) {
  if (process.env.STACK_JSON === '1') {
    console.error(JSON.stringify({ diagnostic }))
  } else {
    console.error(`[${diagnostic.source}:${diagnostic.code}] ${diagnostic.actor ? `${diagnostic.actor}/${diagnostic.key}: ` : ''}${diagnostic.message}`)
  }
}

export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let inLineComment = false
  let inBlockComment = false
  let beginDepth = 0

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]
    const next = sql[i + 1]

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false
        current += ch
      }
      continue
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false
        current += ' '
        i++
      }
      continue
    }

    if (inSingle) {
      current += ch
      if (ch === "'") {
        if (next === "'") {
          current += next
          i++
        } else {
          inSingle = false
        }
      }
      continue
    }

    if (inDouble) {
      current += ch
      if (ch === '"') {
        if (next === '"') {
          current += next
          i++
        } else {
          inDouble = false
        }
      }
      continue
    }

    if (ch === '-' && next === '-') {
      inLineComment = true
      i++
      continue
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true
      i++
      continue
    }

    if (ch === "'") {
      inSingle = true
      current += ch
      continue
    }

    if (ch === '"') {
      inDouble = true
      current += ch
      continue
    }

    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1
      while (end < sql.length && /[A-Za-z0-9_]/.test(sql[end])) end++
      const word = sql.slice(i, end)
      const upper = word.toUpperCase()
      let prev = i - 1
      while (prev >= 0 && /\s/.test(sql[prev])) prev--
      let after = end
      while (after < sql.length && /\s/.test(sql[after])) after++
      const isIdentifier = (prev >= 0 && sql[prev] === '.') || (after < sql.length && sql[after] === '=')
      if (!isIdentifier) {
        if (upper === 'BEGIN' || upper === 'CASE') beginDepth++
        else if (upper === 'END' && beginDepth > 0) beginDepth--
      }
      current += word
      i = end - 1
      continue
    }

    if (ch === ';' && beginDepth === 0) {
      const trimmed = current.trim()
      if (trimmed.length > 0) statements.push(trimmed)
      current = ''
      continue
    }

    current += ch
  }

  const tail = current.trim()
  if (tail.length > 0) statements.push(tail)
  return statements
}

function loadMigrations() {
  const migrationsDir = join(root, 'app/db/migrations')
  if (!existsSync(migrationsDir)) return []
  return readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort()
    .map((file) => {
      const sql = readFileSync(join(migrationsDir, file), 'utf8')
      const checksum = new Bun.CryptoHasher('sha256').update(sql).digest('hex')
      return { name: file, checksum, statements: splitSqlStatements(sql) }
    })
}

const migrations = loadMigrations()

const port = Number(process.env.STACK_PORT ?? 8787)
const runnerPort = Number(process.env.STACK_RUNNER_PORT ?? 6421)
const endpoint = new URL(process.env.RIVET_ENDPOINT ?? 'http://default:admin@127.0.0.1:6420')
const namespace = decodeURIComponent(endpoint.username) || 'default'
const token = decodeURIComponent(endpoint.password)
const engine = endpoint.origin

type Sql = { sql: string; params: string[] }
type ActorCall = { actor: string; key: string; action: string }
type CallResult = { ok: boolean; state: string; error: string }
type Reduced = {
  ok: boolean
  error: string
  state: string
  writes: Sql[]
  pending_query: Sql | null
  pending_call: ActorCall | null
  diagnostic: Diagnostic | null
}

const MAX_EFFECT_STEPS = 32
const MAX_CALL_DEPTH = 8

let client: any = null

const stackActor = (name: string) =>
  actor({
    state: { json: '' },
    db: db({
      onMigrate: async (database) => {
        await database.execute(
          'CREATE TABLE IF NOT EXISTS _stack_migrations (name TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at INTEGER NOT NULL)',
        )
        const applied = (await database.execute('SELECT name, checksum FROM _stack_migrations')) as {
          name: string
          checksum: string
        }[]
        const byName = new Map(applied.map((row) => [row.name, row.checksum]))
        for (const migration of migrations) {
          const existing = byName.get(migration.name)
          if (existing !== undefined) {
            if (existing !== migration.checksum) {
              const diag = makeDiag(
                'db',
                'migration_checksum_mismatch',
                `migration ${migration.name} was modified after being applied`,
                name,
              )
              logDiagnostic(diag)
              throw new Error(diag.message)
            }
            continue
          }
          await database.execute('SAVEPOINT stack_migration')
          try {
            for (const stmt of migration.statements) await database.execute(stmt)
            await database.execute(
              'INSERT INTO _stack_migrations (name, checksum, applied_at) VALUES (?, ?, ?)',
              migration.name,
              migration.checksum,
              Date.now(),
            )
            await database.execute('RELEASE SAVEPOINT stack_migration')
          } catch (err) {
            await database.execute('ROLLBACK TO SAVEPOINT stack_migration')
            await database.execute('RELEASE SAVEPOINT stack_migration')
            const diag = makeDiag(
              'db',
              'migration_failed',
              `migration ${migration.name} failed: ${err instanceof Error ? err.message : String(err)}`,
              name,
            )
            logDiagnostic(diag)
            throw err
          }
        }
      },
    }),
    createVars: () => ({ queue: Promise.resolve() as Promise<unknown> }),
    actions: {
      dispatch: (c, action: string, credential: string, callChain: string[] = []) => {
        const run = c.vars.queue.then(async () => {
          const actorKey = c.key.join('/')
          const selfId = `${name}:${actorKey}`
          const queryResults: string[] = []
          const callResults: CallResult[] = []

          for (let step = 0; step < MAX_EFFECT_STEPS; step++) {
            const res = reduce({
              actor: name,
              key: actorKey,
              state: c.state.json,
              action,
              token: credential,
              env,
              query_results: queryResults,
              call_results: callResults,
            }) as Reduced

            if (!res.ok) {
              const diagnostic = res.diagnostic ?? makeDiag('wasm', res.error, res.error, name, actorKey)
              throw new UserError(res.error, { code: res.error, metadata: { diagnostic } })
            }

            if (res.pending_query) {
              try {
                const rows = await c.db.execute(res.pending_query.sql, ...res.pending_query.params)
                queryResults.push(JSON.stringify(rows ?? []))
              } catch (err) {
                const diagnostic = makeDiag(
                  'db',
                  'db_query_failed',
                  err instanceof Error ? err.message : String(err),
                  name,
                  actorKey,
                )
                logDiagnostic(diagnostic)
                throw new UserError('db_query_failed', { code: 'db_query_failed', metadata: { diagnostic } })
              }
              continue
            }

            if (res.pending_call) {
              const call = res.pending_call
              const targetId = `${call.actor}:${call.key}`
              if (!manifest.actors.includes(call.actor)) {
                callResults.push({ ok: false, state: '', error: 'unknown_actor' })
                continue
              }
              if (targetId === selfId || callChain.includes(targetId)) {
                callResults.push({ ok: false, state: '', error: 'actor_call_cycle' })
                continue
              }
              if (callChain.length >= MAX_CALL_DEPTH) {
                callResults.push({ ok: false, state: '', error: 'actor_call_depth_exceeded' })
                continue
              }
              try {
                const targetState = await client[call.actor]
                  .getOrCreate([call.key])
                  .dispatch(call.action, credential, [...callChain, selfId])
                callResults.push({ ok: true, state: targetState, error: '' })
              } catch (err) {
                const errCode = (err as { code?: string }).code ?? 'actor_call_failed'
                callResults.push({ ok: false, state: '', error: errCode })
              }
              continue
            }

            if (action !== '') {
              await c.db.execute('BEGIN')
              try {
                for (const write of res.writes) await c.db.execute(write.sql, ...write.params)
                await c.db.execute('COMMIT')
              } catch (err) {
                await c.db.execute('ROLLBACK')
                const diagnostic = makeDiag(
                  'db',
                  'db_write_failed',
                  err instanceof Error ? err.message : String(err),
                  name,
                  actorKey,
                )
                logDiagnostic(diagnostic)
                throw new UserError('db_write_failed', { code: 'db_write_failed', metadata: { diagnostic } })
              }
              c.state.json = res.state
              c.broadcast('state', res.state)
            }
            return res.state
          }

          const diagnostic = makeDiag('host', 'effect_limit_exceeded', `exceeded ${MAX_EFFECT_STEPS} effect steps`, name, actorKey)
          logDiagnostic(diagnostic)
          throw new UserError('effect_limit_exceeded', { code: 'effect_limit_exceeded', metadata: { diagnostic } })
        })
        c.vars.queue = run.catch(() => {})
        return run
      },
      ...(process.env.STACK_INSPECT === '1' && {
        inspectRows: async (c: any, table: string) => {
          if (!/^[a-z_]+$/.test(table)) throw new UserError('invalid table', { code: 'invalid_table' })
          return await c.db.execute(`SELECT * FROM ${table}`)
        },
      }),
    },
  })

const registry = setup({
  use: Object.fromEntries(manifest.actors.map((name) => [name, stackActor(name)])),
  endpoint: engine,
  token,
  namespace,
})

async function registerRunner() {
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  const listed = (await fetch(`${engine}/datacenters?namespace=${namespace}`, { headers }).then((r) => r.json())) as {
    datacenters?: { name: string }[]
  }
  const names = listed.datacenters?.map((dc) => dc.name) ?? ['default']
  const serverless = {
    url: `${process.env.STACK_RUNNER_URL ?? `http://host.docker.internal:${runnerPort}`}/api/rivet`,
    headers: {},
    request_lifespan: 900,
    drain_grace_period: 60,
    max_concurrent_actors: 100,
    slots_per_runner: 100,
    min_runners: 1,
    max_runners: 1,
    runners_margin: 0,
  }
  const response = await fetch(`${engine}/runner-configs/default?namespace=${namespace}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ datacenters: Object.fromEntries(names.map((dc) => [dc, { serverless }])) }),
  })
  if (!response.ok) throw new Error(`runner registration failed: ${response.status} ${await response.text()}`)
}

registry.listen({ port: runnerPort })
await registerRunner()

client = createClient({ endpoint: engine, token, namespace }) as any

const statuses: Record<string, number> = {
  unauthorized: 401,
  invalid_action: 400,
  action_rejected: 400,
  invalid_request: 400,
  unknown_actor: 404,
  db_decode_error: 500,
  db_query_failed: 500,
  db_write_failed: 500,
  actor_call_failed: 502,
  effect_limit_exceeded: 500,
}

function errorResponse(status: number, diagnostic: Diagnostic) {
  return Response.json({ error: diagnostic.code, diagnostic }, { status })
}

async function dispatch(name: string, key: string, action: string, credential: string) {
  if (!manifest.actors.includes(name)) {
    return errorResponse(404, makeDiag('host', 'unknown_actor', `unknown actor: ${name}`, name, key))
  }
  try {
    return Response.json({ state: await client[name].getOrCreate([key]).dispatch(action, credential, []) })
  } catch (err) {
    const typed = err as { code?: string; metadata?: { diagnostic?: Diagnostic }; message?: string }
    const code = typed.code ?? ''
    const status = statuses[code] ?? 500
    const diagnostic =
      typed.metadata?.diagnostic ??
      makeDiag('host', statuses[code] ? code : 'internal', typed.message ?? 'internal error', name, key)
    if (!statuses[code]) logDiagnostic(diagnostic)
    return errorResponse(status, diagnostic)
  }
}

const assets: Record<string, [string, string]> = {
  '/': ['web/index.html', 'text/html; charset=utf-8'],
  '/client.js': ['web/client.js', 'text/javascript'],
  '/abi.js': ['web/abi.js', 'text/javascript'],
  '/client.wasm': ['gen/client.wasm', 'application/wasm'],
}

type Live = { name: string; key: string; connection?: { dispose: () => Promise<void> } }

Bun.serve<Live, never>({
  port,
  hostname: '127.0.0.1',
  async fetch(request, server) {
    const url = new URL(request.url)
    if (url.pathname === '/health') return new Response('ok')
    const page = url.pathname === '/index.html' || manifest.routes.includes(url.pathname.slice(1))
    const asset = assets[page ? '/' : url.pathname]
    if (asset) return new Response(Bun.file(join(root, asset[0])), { headers: { 'content-type': asset[1] } })
    const match = url.pathname.match(/^\/api\/actors\/([a-z][a-z0-9_]*)\/([^/]+)(\/live)?$/)
    if (!match) return errorResponse(404, makeDiag('host', 'not_found', `route not found: ${url.pathname}`))
    const [, name, rawKey, live] = match
    const key = decodeURIComponent(rawKey)
    const bearer = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? ''
    if (live) {
      const origin = request.headers.get('origin')
      if (origin && new URL(origin).host !== url.host) {
        return errorResponse(403, makeDiag('host', 'forbidden', 'cross-origin websocket rejected', name, key))
      }
      const check = await dispatch(name, key, '', url.searchParams.get('token') ?? bearer)
      if (!check.ok) return check
      return server.upgrade(request, { data: { name, key } }) ? undefined : new Response(null, { status: 400 })
    }
    if (request.method === 'GET') return dispatch(name, key, '', bearer)
    if (request.method !== 'POST') {
      return errorResponse(405, makeDiag('host', 'method_not_allowed', `method ${request.method} not allowed`, name, key))
    }
    if (!request.headers.get('content-type')?.startsWith('application/json')) {
      return errorResponse(415, makeDiag('host', 'unsupported_media_type', 'expected content-type: application/json', name, key))
    }
    const body = (await request.json().catch(() => null)) as { action?: unknown } | null
    if (!body || !('action' in body) || body.action === null || body.action === undefined || body.action === '') {
      return errorResponse(400, makeDiag('host', 'invalid_request', 'POST body must include a non-empty JSON action', name, key))
    }
    return dispatch(name, key, JSON.stringify(body.action), bearer)
  },
  websocket: {
    open(socket) {
      const connection = client[socket.data.name].getOrCreate([socket.data.key]).connect()
      connection.on('state', (state: string) => socket.send(JSON.stringify({ state })))
      socket.data.connection = connection
    },
    message() {},
    close(socket) {
      void socket.data.connection?.dispose()
    },
  },
})

if (process.env.STACK_JSON === '1') {
  console.error(JSON.stringify({ ok: true, stage: 'ready', url: `http://127.0.0.1:${port}` }))
} else {
  console.log(`blood-stack listening on http://127.0.0.1:${port}`)
}
