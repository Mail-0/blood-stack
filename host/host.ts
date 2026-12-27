import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { actor, setup, UserError } from 'rivetkit'
import { createClient } from 'rivetkit/client'
import { db } from 'rivetkit/db'
import { loadWasm } from '../web/abi.js'

const root = resolve(import.meta.dir, '..')
const manifest = JSON.parse(readFileSync(join(root, 'gen/manifest.json'), 'utf8')) as { actors: string[]; routes: string[]; envKeys: string[] }
const reduce = await loadWasm(readFileSync(join(root, 'gen/server.wasm')), 'stack_server')
const env = JSON.stringify(Object.fromEntries(manifest.envKeys.map((key) => [key, process.env[key] ?? ''])))
const migrationsDir = join(root, 'app/db/migrations')
const migrations = readdirSync(migrationsDir)
  .filter((file) => file.endsWith('.sql'))
  .sort()
  .map((file) => readFileSync(join(migrationsDir, file), 'utf8'))

const port = Number(process.env.STACK_PORT ?? 8787)
const runnerPort = Number(process.env.STACK_RUNNER_PORT ?? 6421)
const endpoint = new URL(process.env.RIVET_ENDPOINT ?? 'http://default:admin@127.0.0.1:6420')
const namespace = decodeURIComponent(endpoint.username) || 'default'
const token = decodeURIComponent(endpoint.password)
const engine = endpoint.origin

type Reduced = { ok: boolean; error: string; state: string; writes: { sql: string; params: string[] }[] }

const stackActor = (name: string) =>
  actor({
    state: { json: '' },
    db: db({
      onMigrate: async (database) => {
        for (const sql of migrations) await database.execute(sql)
      },
    }),
    createVars: () => ({ queue: Promise.resolve() as Promise<unknown> }),
    actions: {
      dispatch: (c, action: string, credential: string) => {
        const run = c.vars.queue.then(async () => {
          const res = reduce({ actor: name, key: c.key.join('/'), state: c.state.json, action, token: credential, env }) as Reduced
          if (!res.ok) throw new UserError(res.error, { code: res.error })
          if (action !== '') {
            await c.db.execute('BEGIN')
            try {
              for (const write of res.writes) await c.db.execute(write.sql, ...write.params)
              await c.db.execute('COMMIT')
            } catch (err) {
              await c.db.execute('ROLLBACK')
              throw err
            }
            c.state.json = res.state
            c.broadcast('state', res.state)
          }
          return res.state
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

const client = createClient({ endpoint: engine, token, namespace }) as any

const statuses: Record<string, number> = { unauthorized: 401, unknown_action: 400, unknown_actor: 404 }

async function dispatch(name: string, key: string, action: string, credential: string) {
  if (!manifest.actors.includes(name)) return Response.json({ error: 'unknown_actor' }, { status: 404 })
  try {
    return Response.json({ state: await client[name].getOrCreate([key]).dispatch(action, credential) })
  } catch (err) {
    const code = (err as { code?: string }).code ?? ''
    if (!statuses[code]) console.error(err)
    return Response.json({ error: statuses[code] ? code : 'internal' }, { status: statuses[code] ?? 500 })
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
    if (!match) return Response.json({ error: 'not_found' }, { status: 404 })
    const [, name, rawKey, live] = match
    const key = decodeURIComponent(rawKey)
    const bearer = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? ''
    if (live) {
      const origin = request.headers.get('origin')
      if (origin && new URL(origin).host !== url.host) return Response.json({ error: 'forbidden' }, { status: 403 })
      const check = await dispatch(name, key, '', url.searchParams.get('token') ?? bearer)
      if (!check.ok) return check
      return server.upgrade(request, { data: { name, key } }) ? undefined : new Response(null, { status: 400 })
    }
    if (request.method === 'GET') return dispatch(name, key, '', bearer)
    if (request.method !== 'POST') return Response.json({ error: 'method_not_allowed' }, { status: 405 })
    if (!request.headers.get('content-type')?.startsWith('application/json')) {
      return Response.json({ error: 'unsupported_media_type' }, { status: 415 })
    }
    const body = (await request.json().catch(() => null)) as { action?: unknown } | null
    if (typeof body?.action !== 'string' || body.action === '') return Response.json({ error: 'invalid_request' }, { status: 400 })
    return dispatch(name, key, body.action, bearer)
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

console.log(`blood-stack listening on http://127.0.0.1:${port}`)
