import { afterEach, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  deriveCloudflareWorkerName,
  generateCloudflareWorker,
  generateDockerfile,
  generateWranglerConfig,
  parseImageRef,
  resolveDeployTarget,
  runSmokeCheck,
} from '../cli/deploy'
import { runDeploy } from '../cli/stack'

const root = resolve(import.meta.dir, '..')

const ENV_KEYS = [
  'RIVET_ENDPOINT',
  'STACK_RUNNER_URL',
  'STACK_SMOKE_URL',
  'STACK_AUTH_TOKEN',
  'STACK_AUTH_SECRET',
  'STACK_USERS',
  'STACK_IMAGE',
  'STACK_DEPLOY_TARGET',
  'STACK_DEPLOY_POLL_MS',
  'STACK_SMOKE_TIMEOUT_MS',
  'RAILWAY_API_TOKEN',
  'RAILWAY_PROJECT_TOKEN',
  'RAILWAY_API_URL',
  'RAILWAY_PROJECT_ID',
  'RAILWAY_ENVIRONMENT_ID',
  'RAILWAY_SERVICE_ID',
  'RAILWAY_SERVICE_NAME',
  'RAILWAY_REPO',
  'RIVET_CLOUD_TOKEN',
  'RIVET_CLOUD_PROJECT',
  'RIVET_CLOUD_ORG',
  'RIVET_CLOUD_NAMESPACE',
  'RIVET_CLOUD_API_URL',
  'RIVET_ACTOR_API_URL',
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_ACCOUNT_ID',
  'CLOUDFLARE_WORKER_NAME',
  'CLOUDFLARE_INSTANCE_TYPE',
  'CLOUDFLARE_API_URL',
  'STACK_WRANGLER_BIN',
] as const

const savedEnv = new Map<string, string | undefined>()

function snapshotEnv() {
  for (const key of ENV_KEYS) {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
    delete process.env[key]
  }
}

afterEach(() => {
  for (const [key, val] of savedEnv.entries()) {
    if (val === undefined) delete process.env[key]
    else process.env[key] = val
  }
  savedEnv.clear()
})

test('parseImageRef splits repository and tag with default latest', () => {
  expect(parseImageRef('ghcr.io/mail-0/blood-stack:v1.2.3')).toEqual({
    repository: 'ghcr.io/mail-0/blood-stack',
    tag: 'v1.2.3',
  })
  expect(parseImageRef('registry.local:5000/org/app')).toEqual({
    repository: 'registry.local:5000/org/app',
    tag: 'latest',
  })
  expect(parseImageRef('registry.local:5000/org/app:sha-abc')).toEqual({
    repository: 'registry.local:5000/org/app',
    tag: 'sha-abc',
  })
})

test('resolveDeployTarget auto-detects targets and rejects unknown targets', () => {
  snapshotEnv()
  expect(resolveDeployTarget([]).target).toBe('rivet')
  expect(resolveDeployTarget(['--image', 'org/app:1']).target).toBe('docker')
  process.env.RAILWAY_API_TOKEN = 'rw_tok'
  process.env.RAILWAY_PROJECT_ID = 'proj-1'
  expect(resolveDeployTarget([]).target).toBe('railway')
  delete process.env.RAILWAY_API_TOKEN
  delete process.env.RAILWAY_PROJECT_ID
  process.env.RIVET_CLOUD_TOKEN = 'cloud_api_1'
  process.env.RIVET_CLOUD_PROJECT = 'demo'
  expect(resolveDeployTarget(['--image=org/app:1']).target).toBe('rivet-managed')
  process.env.CLOUDFLARE_API_TOKEN = 'cf_tok'
  process.env.CLOUDFLARE_ACCOUNT_ID = 'cf_acct'
  expect(resolveDeployTarget([]).target).toBe('cloudflare')
  expect(resolveDeployTarget(['--target', 'cloudflare']).target).toBe('cloudflare')
  const invalid = resolveDeployTarget(['--target', 'unknown'])
  expect(invalid.target).toBeNull()
  expect(invalid.error?.code).toBe('invalid_deploy_target')
})

test('generateWranglerConfig and generateCloudflareWorker emit valid container config', () => {
  expect(deriveCloudflareWorkerName([], root)).toBe('blood-stack')
  expect(deriveCloudflareWorkerName([], join(root, 'examples/notes'))).toBe('blood-stack-notes')
  expect(deriveCloudflareWorkerName(['--name', 'My_App!'], root)).toBe('my-app')

  const cfg = JSON.parse(
    generateWranglerConfig({
      workerName: 'blood-stack-notes',
      accountId: 'acct-123',
      projectRoot: join(root, 'examples/notes'),
      instanceType: 'basic',
      maxInstances: 3,
    }),
  ) as {
    name: string
    account_id: string
    main: string
    containers: Array<{ class_name: string; image: string; image_build_context: string; instance_type: string; max_instances: number }>
    durable_objects: { bindings: Array<{ class_name: string; name: string }> }
  }
  expect(cfg.name).toBe('blood-stack-notes')
  expect(cfg.account_id).toBe('acct-123')
  expect(cfg.main).toBe('./worker.ts')
  expect(cfg.containers[0].class_name).toBe('BloodStackContainer')
  expect(cfg.containers[0].image).toBe('./Dockerfile')
  expect(cfg.containers[0].image_build_context).toBe('../../../..')
  expect(cfg.containers[0].instance_type).toBe('basic')
  expect(cfg.containers[0].max_instances).toBe(3)
  expect(cfg.durable_objects.bindings[0].name).toBe('BLOOD_STACK_CONTAINER')

  const worker = generateCloudflareWorker()
  expect(worker).toContain('export class BloodStackContainer extends DurableObject')
  expect(worker).toContain('enableInternet: true')
  expect(worker).toContain('getTcpPort(PORT).fetch(forwarded)')
})

test('generated Dockerfile supports PaaS PORT fallback', () => {
  const df = generateDockerfile()
  expect(df).toContain('FROM oven/bun:1-slim')
  expect(df).toContain('COPY gen/server.wasm gen/client.wasm gen/manifest.json ./gen/')
  expect(df).toContain('export STACK_PORT=${PORT:-${STACK_PORT:-8787}}')
})

test('deploy --dry-run --json outputs clean single-object JSON with target validations', async () => {
  snapshotEnv()
  const proc = Bun.spawn(['bun', 'cli/stack.ts', 'deploy', '--dry-run', '--json', '--target', 'railway'], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      RIVET_ENDPOINT: 'https://prod:secret-token-123@api.rivet.dev',
      STACK_AUTH_TOKEN: 'bearer-secret-456',
      RAILWAY_API_TOKEN: 'rw-secret-789',
      RAILWAY_PROJECT_ID: 'proj-abc',
      STACK_IMAGE: 'ghcr.io/mail-0/blood-stack:test',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  expect(code).toBe(0)
  const parsed = JSON.parse(stdout.trim()) as {
    ok: boolean
    stage: string
    dryRun: boolean
    target: string
    image: string
    artifacts: string[]
    diagnostics: unknown[]
  }
  expect(parsed.ok).toBe(true)
  expect(parsed.stage).toBe('deploy')
  expect(parsed.dryRun).toBe(true)
  expect(parsed.target).toBe('railway')
  expect(parsed.image).toBe('ghcr.io/mail-0/blood-stack:test')
  expect(parsed.diagnostics).toEqual([])
  expect(existsSync(join(root, 'gen/deploy/deploy.json'))).toBe(true)
  const deployJson = readFileSync(join(root, 'gen/deploy/deploy.json'), 'utf8')
  expect(deployJson).not.toContain('secret-token-123')
  expect(deployJson).not.toContain('bearer-secret-456')
  expect(deployJson).not.toContain('rw-secret-789')
}, 60_000)

test('deploy --target railway executes GraphQL rollout, registers Rivet runner, and runs live smoke check', async () => {
  snapshotEnv()
  const calls: string[] = []
  let registeredRunnerUrl = ''
  let syncedSubId = ''

  const appServer = Bun.serve({
    port: 0,
    fetch(request, server) {
      const url = new URL(request.url)
      if (url.pathname === '/health') return new Response('ok')
      if (url.pathname === '/') return new Response('<!doctype html><html></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } })
      if (url.pathname === '/client.wasm') return new Response(new Uint8Array([0, 97, 115, 109]), { headers: { 'content-type': 'application/wasm' } })
      if (url.pathname === '/api/sync') {
        if (url.searchParams.get('token') !== 'smoke-bearer') return new Response('unauthorized', { status: 401 })
        return server.upgrade(request, { data: {} }) ? undefined : new Response(null, { status: 400 })
      }
      return new Response('not found', { status: 404 })
    },
    websocket: {
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as { op: string; add?: Array<{ id: string }> }
        if (msg.op === 'modify' && msg.add?.[0]) {
          syncedSubId = msg.add[0].id
          ws.send(JSON.stringify({ op: 'transition', version: 1, updates: [{ id: syncedSubId, data: '0', error: '' }] }))
        }
      },
    },
  })

  const rivetServer = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/datacenters') {
        calls.push('rivet:datacenters')
        return Response.json({ datacenters: [{ name: 'us-east' }] })
      }
      if (url.pathname === '/runner-configs/default' && request.method === 'PUT') {
        calls.push('rivet:put-runner')
        const body = (await request.json()) as { datacenters: Record<string, { serverless: { url: string } }> }
        registeredRunnerUrl = body.datacenters['us-east'].serverless.url
        return Response.json({ ok: true })
      }
      return new Response('not found', { status: 404 })
    },
  })

  let pollCount = 0
  let upsertedVars: Record<string, string> = {}
  const railwayServer = Bun.serve({
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as { query: string; variables?: Record<string, any> }
      if (body.query.includes('ProjectInfo')) {
        calls.push('railway:project')
        return Response.json({
          data: {
            project: {
              id: 'proj-1',
              environments: { edges: [{ node: { id: 'env-prod', name: 'production' } }] },
              services: { edges: [] },
            },
          },
        })
      }
      if (body.query.includes('CreateService')) {
        calls.push('railway:create-service')
        return Response.json({ data: { serviceCreate: { id: 'svc-1' } } })
      }
      if (body.query.includes('UpdateService')) {
        calls.push('railway:update-service')
        return Response.json({ data: { serviceInstanceUpdate: true } })
      }
      if (body.query.includes('ServiceDomains')) {
        calls.push('railway:domains')
        return Response.json({ data: { domains: { serviceDomains: [], customDomains: [] } } })
      }
      if (body.query.includes('CreateDomain')) {
        calls.push('railway:create-domain')
        return Response.json({ data: { serviceDomainCreate: { domain: 'blood-stack-demo.up.railway.app' } } })
      }
      if (body.query.includes('UpsertVars')) {
        calls.push('railway:upsert-vars')
        upsertedVars = body.variables?.input?.variables ?? {}
        return Response.json({ data: { variableCollectionUpsert: true } })
      }
      if (body.query.includes('TriggerDeploy')) {
        calls.push('railway:deploy')
        return Response.json({ data: { serviceInstanceDeployV2: 'dep-42' } })
      }
      if (body.query.includes('DeploymentStatus')) {
        pollCount += 1
        calls.push(`railway:status:${pollCount}`)
        return Response.json({ data: { deployment: { id: 'dep-42', status: pollCount >= 2 ? 'SUCCESS' : 'BUILDING' } } })
      }
      return new Response('unknown query', { status: 400 })
    },
  })

  try {
    process.env.RIVET_ENDPOINT = `http://prod:prod-token@127.0.0.1:${rivetServer.port}`
    process.env.STACK_AUTH_TOKEN = 'smoke-bearer'
    process.env.RAILWAY_API_TOKEN = 'rw-test-token'
    process.env.RAILWAY_API_URL = `http://127.0.0.1:${railwayServer.port}`
    process.env.RAILWAY_PROJECT_ID = 'proj-1'
    process.env.STACK_DEPLOY_POLL_MS = '10'
    process.env.STACK_SMOKE_URL = `http://127.0.0.1:${appServer.port}`

    const res = await runDeploy(
      ['--target', 'railway', '--image', 'ghcr.io/mail-0/blood-stack:sha1', '--no-build-image', '--allow-local'],
      true,
    )
    expect(res.ok).toBe(true)
    expect(res.target).toBe('railway')
    expect(res.runnerUrl).toBe('https://blood-stack-demo.up.railway.app')
    expect(registeredRunnerUrl).toBe('https://blood-stack-demo.up.railway.app/api/rivet')
    expect(upsertedVars.STACK_PROD).toBe('1')
    expect(upsertedVars.STACK_RUNNER_URL).toBe('https://blood-stack-demo.up.railway.app')
    expect(upsertedVars.STACK_AUTH_TOKEN).toBe('smoke-bearer')
    expect(res.smoke?.healthOk).toBe(true)
    expect(res.smoke?.assetsOk).toBe(true)
    expect(res.smoke?.syncOk).toBe(true)
    expect(syncedSubId).toContain('/__deploy_smoke_')
    expect(calls).toEqual([
      'railway:project',
      'railway:create-service',
      'railway:update-service',
      'railway:domains',
      'railway:create-domain',
      'railway:upsert-vars',
      'railway:deploy',
      'railway:status:1',
      'railway:status:2',
      'rivet:datacenters',
      'rivet:put-runner',
    ])
  } finally {
    appServer.stop(true)
    rivetServer.stop(true)
    railwayServer.stop(true)
  }
}, 60_000)

test('deploy --target rivet-managed provisions namespace, mints token, and upserts managed pool', async () => {
  snapshotEnv()
  const calls: string[] = []
  let poolPayload: any = null

  const cloudServer = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (request.method === 'GET' && url.pathname === '/projects/blood-proj/namespaces') {
        calls.push('list-ns')
        return Response.json({ namespaces: [] })
      }
      if (request.method === 'POST' && url.pathname === '/projects/blood-proj/namespaces') {
        calls.push('create-ns')
        return Response.json({
          namespace: {
            name: 'blood-stack-ab12',
            displayName: 'blood-stack',
            access: { engineNamespaceName: 'blood-proj-blood-stack-ab12' },
          },
        })
      }
      if (request.method === 'POST' && url.pathname === '/projects/blood-proj/namespaces/blood-stack-ab12/tokens/secret') {
        calls.push('mint-token')
        return Response.json({ token: 'sk_minted_test_token' })
      }
      if (request.method === 'PUT' && url.pathname === '/projects/blood-proj/namespaces/blood-stack-ab12/managed-pools/default') {
        calls.push('put-pool')
        poolPayload = await request.json()
        return Response.json({ ok: true })
      }
      if (request.method === 'GET' && url.pathname === '/projects/blood-proj/namespaces/blood-stack-ab12/managed-pools/default') {
        calls.push('get-pool')
        return Response.json({ managedPool: { name: 'default', status: 'ready' } })
      }
      if (url.pathname === '/datacenters') {
        return Response.json({ datacenters: [{ name: 'default' }] })
      }
      if (url.pathname === '/runner-configs/default' && request.method === 'PUT') {
        return Response.json({ ok: true })
      }
      return new Response('not found', { status: 404 })
    },
  })

  try {
    process.env.RIVET_CLOUD_TOKEN = 'cloud_api_test'
    process.env.RIVET_CLOUD_PROJECT = 'blood-proj'
    process.env.RIVET_CLOUD_API_URL = `http://127.0.0.1:${cloudServer.port}`
    process.env.RIVET_ACTOR_API_URL = `http://127.0.0.1:${cloudServer.port}`
    process.env.STACK_RUNNER_URL = 'https://managed.example.com'
    process.env.STACK_AUTH_TOKEN = 'pool-bearer'
    process.env.STACK_DEPLOY_POLL_MS = '10'

    const res = await runDeploy(
      ['--target', 'rivet-managed', '--image', 'docker.io/mail0/blood-stack:v2', '--no-build-image', '--skip-smoke'],
      true,
    )
    expect(res.ok).toBe(true)
    expect(res.target).toBe('rivet-managed')
    expect(res.namespace).toBe('blood-proj-blood-stack-ab12')
    expect(poolPayload?.image).toEqual({ repository: 'docker.io/mail0/blood-stack', tag: 'v2' })
    expect(poolPayload?.environment?.STACK_PROD).toBe('1')
    expect(poolPayload?.environment?.STACK_RUNNER_URL).toBe('https://managed.example.com')
    expect(poolPayload?.environment?.RIVET_ENDPOINT).toContain('sk_minted_test_token')
    expect(calls).toEqual(['list-ns', 'create-ns', 'mint-token', 'put-pool', 'get-pool'])
  } finally {
    cloudServer.stop(true)
  }
}, 60_000)

test('runSmokeCheck reports structured diagnostics on failed health check', async () => {
  const res = await runSmokeCheck({
    runnerUrl: 'http://127.0.0.1:1',
    timeoutMs: 600,
  })
  expect(res.ok).toBe(false)
  if (!res.ok) {
    expect(res.diagnostic.code).toBe('smoke_health_failed')
  }
})

test('deploy rejects insecure STACK_SMOKE_URL without --allow-local', async () => {
  snapshotEnv()
  process.env.RIVET_ENDPOINT = 'https://prod:sk_test_123456@api.rivet.dev'
  process.env.STACK_RUNNER_URL = 'https://app.example.com'
  process.env.STACK_SMOKE_URL = 'http://insecure.example.com'
  process.env.STACK_AUTH_TOKEN = 'secret-token'

  const res = await runDeploy(['--dry-run'], true)
  expect(res.ok).toBe(false)
  expect(res.diagnostics.some((d) => d.code === 'insecure_smoke_url')).toBe(true)
}, 60_000)

test('deploy to Railway clears retired auth vars, passes environmentId, and supports project tokens', async () => {
  snapshotEnv()
  let createServiceInput: any = null
  let upsertedVars: Record<string, string> = {}
  let usedProjectHeader = false

  const railwayServer = Bun.serve({
    port: 0,
    async fetch(request) {
      if (request.headers.get('project-access-token') === 'rail_project_tok') {
        usedProjectHeader = true
      } else {
        return Response.json({ errors: [{ message: 'Not Authorized' }] })
      }
      const { query, variables } = (await request.json()) as { query: string; variables: any }
      if (query.includes('ProjectInfo')) {
        return Response.json({
          data: {
            project: {
              id: 'proj_1',
              environments: { edges: [{ node: { id: 'env_fork', name: 'fork' } }] },
              services: { edges: [] },
            },
          },
        })
      }
      if (query.includes('CreateService')) {
        createServiceInput = variables.input
        return Response.json({ data: { serviceCreate: { id: 'svc_new' } } })
      }
      if (query.includes('UpdateService')) {
        return Response.json({ data: { serviceInstanceUpdate: true } })
      }
      if (query.includes('UpsertVars')) {
        upsertedVars = variables.input.variables
        return Response.json({ data: { variableCollectionUpsert: true } })
      }
      if (query.includes('TriggerDeploy')) {
        return Response.json({ data: { serviceInstanceDeployV2: 'dep_2' } })
      }
      if (query.includes('DeploymentStatus')) {
        return Response.json({ data: { deployment: { id: 'dep_2', status: 'SUCCESS' } } })
      }
      return Response.json({ errors: [{ message: `unexpected query: ${query}` }] })
    },
  })

  try {
    process.env.RIVET_ENDPOINT = 'http://prod:sk_test_123456@127.0.0.1:1'
    process.env.STACK_RUNNER_URL = 'https://app.example.com'
    process.env.RAILWAY_API_TOKEN = 'rail_project_tok'
    process.env.RAILWAY_PROJECT_ID = 'proj_1'
    process.env.RAILWAY_ENVIRONMENT_ID = 'env_fork'
    process.env.RAILWAY_API_URL = `http://127.0.0.1:${railwayServer.port}`
    process.env.STACK_AUTH_SECRET = 'session-secret'
    process.env.STACK_USERS = JSON.stringify([{ id: 'u1', username: 'admin', password: 'pw', roles: ['admin'] }])
    process.env.STACK_DEPLOY_POLL_MS = '10'

    const res = await runDeploy(
      ['--target', 'railway', '--image', 'ghcr.io/mail-0/blood-stack:test', '--no-build-image', '--skip-smoke', '--allow-local'],
      true,
    )
    expect(usedProjectHeader).toBe(true)
    expect(createServiceInput?.environmentId).toBe('env_fork')
    expect(upsertedVars.STACK_AUTH_TOKEN).toBe('')
    expect(upsertedVars.STACK_AUTH_SECRET).toBe('session-secret')
    expect(res.ok).toBe(false)
  } finally {
    railwayServer.stop(true)
  }
}, 60_000)

test('deploy to Rivet Cloud managed pool rejects mismatched RIVET_ENDPOINT namespace', async () => {
  snapshotEnv()
  const cloudServer = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (request.method === 'GET' && url.pathname === '/projects/blood-proj/namespaces') {
        return Response.json({
          namespaces: [
            { name: 'blood-stack-ab12', displayName: 'blood-stack', access: { engineNamespaceName: 'blood-proj-blood-stack-ab12' } },
          ],
        })
      }
      if (request.method === 'GET' && url.pathname === '/projects/blood-proj/namespaces/blood-stack-ab12') {
        return Response.json({
          namespace: {
            name: 'blood-stack-ab12',
            displayName: 'blood-stack',
            access: { engineNamespaceName: 'blood-proj-blood-stack-ab12' },
          },
        })
      }
      return new Response('not found', { status: 404 })
    },
  })

  try {
    process.env.RIVET_CLOUD_TOKEN = 'cloud_api_test'
    process.env.RIVET_CLOUD_PROJECT = 'blood-proj'
    process.env.RIVET_CLOUD_API_URL = `http://127.0.0.1:${cloudServer.port}`
    process.env.RIVET_ENDPOINT = 'https://other-ns:sk_other@api.rivet.dev'
    process.env.STACK_AUTH_TOKEN = 'pool-bearer'

    const res = await runDeploy(
      ['--target', 'rivet-managed', '--image', 'docker.io/mail0/blood-stack:v2', '--no-build-image', '--skip-smoke'],
      true,
    )
    expect(res.ok).toBe(false)
    expect(res.diagnostics.some((d) => d.code === 'rivet_namespace_mismatch')).toBe(true)
  } finally {
    cloudServer.stop(true)
  }
}, 60_000)

test('deploy --target cloudflare --dry-run --json emits wrangler artifacts without leaking secrets', async () => {
  snapshotEnv()
  const proc = Bun.spawn(['bun', 'cli/stack.ts', 'deploy', '--dry-run', '--json', '--target', 'cloudflare'], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      CLOUDFLARE_API_TOKEN: 'cf-secret-token-999',
      CLOUDFLARE_ACCOUNT_ID: '397b3b4fac213b9b382d0f1fafdbb215',
      RIVET_CLOUD_TOKEN: 'cloud_api_secret_888',
      STACK_AUTH_TOKEN: 'bearer-secret-777',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  expect(code).toBe(0)
  const parsed = JSON.parse(stdout.trim()) as {
    ok: boolean
    stage: string
    dryRun: boolean
    target: string
    artifacts: string[]
    diagnostics: unknown[]
  }
  expect(parsed.ok).toBe(true)
  expect(parsed.dryRun).toBe(true)
  expect(parsed.target).toBe('cloudflare')
  expect(parsed.artifacts).toContain('gen/deploy/worker.ts')
  expect(parsed.artifacts).toContain('gen/deploy/wrangler.jsonc')
  expect(parsed.diagnostics).toEqual([])
  const wranglerText = readFileSync(join(root, 'gen/deploy/wrangler.jsonc'), 'utf8')
  const deployText = readFileSync(join(root, 'gen/deploy/deploy.json'), 'utf8')
  expect(wranglerText).not.toContain('cf-secret-token-999')
  expect(wranglerText).not.toContain('cloud_api_secret_888')
  expect(wranglerText).not.toContain('bearer-secret-777')
  expect(deployText).not.toContain('cf-secret-token-999')
  expect(deployText).not.toContain('cloud_api_secret_888')
  expect(deployText).not.toContain('bearer-secret-777')
}, 60_000)

test('deploy --target cloudflare provisions Rivet namespace, invokes wrangler, registers runner, and runs smoke check', async () => {
  snapshotEnv()
  const calls: string[] = []
  const deletedSecrets: string[] = []
  let registeredRunnerUrl = ''
  let uploadedSecrets: Record<string, string> = {}

  const appServer = Bun.serve({
    port: 0,
    fetch(request, server) {
      const url = new URL(request.url)
      if (url.pathname === '/health') return new Response('ok')
      if (url.pathname === '/') return new Response('<!doctype html><html></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } })
      if (url.pathname === '/client.wasm') return new Response(new Uint8Array([0, 97, 115, 109]), { headers: { 'content-type': 'application/wasm' } })
      if (url.pathname === '/api/sync') {
        if (url.searchParams.get('token') !== 'cf-smoke-token') return new Response('unauthorized', { status: 401 })
        return server.upgrade(request, { data: {} }) ? undefined : new Response(null, { status: 400 })
      }
      return new Response('not found', { status: 404 })
    },
    websocket: {
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as { op: string; add?: Array<{ id: string }> }
        if (msg.op === 'modify' && msg.add?.[0]) {
          ws.send(JSON.stringify({ op: 'transition', version: 1, updates: [{ id: msg.add[0].id, data: '0', error: '' }] }))
        }
      },
    },
  })

  const cfAndRivetServer = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/accounts/acct-cf/workers/subdomain') {
        calls.push('cf:subdomain')
        return Response.json({ success: true, result: { subdomain: 'demo-sub' } })
      }
      if (request.method === 'GET' && url.pathname === '/accounts/acct-cf/workers/scripts/blood-stack/secrets') {
        calls.push('cf:list-secrets')
        return Response.json({
          success: true,
          result: [
            { name: 'STACK_AUTH_TOKEN', type: 'secret_text' },
            { name: 'STACK_AUTH_SECRET', type: 'secret_text' },
            { name: 'STACK_USERS', type: 'secret_text' },
            { name: 'AWS_ACCESS_KEY_ID', type: 'secret_text' },
            { name: 'CUSTOM_USER_SECRET', type: 'secret_text' },
          ],
        })
      }
      if (request.method === 'DELETE' && url.pathname.startsWith('/accounts/acct-cf/workers/scripts/blood-stack/secrets/')) {
        const secretName = decodeURIComponent(url.pathname.split('/').pop() ?? '')
        deletedSecrets.push(secretName)
        return Response.json({ success: true })
      }
      if (request.method === 'GET' && url.pathname === '/projects/default/namespaces') {
        calls.push('rivet:list-ns')
        return Response.json({ namespaces: [] })
      }
      if (request.method === 'POST' && url.pathname === '/projects/default/namespaces') {
        calls.push('rivet:create-ns')
        return Response.json({
          namespace: {
            name: 'blood-stack-cf12',
            displayName: 'blood-stack',
            access: { engineNamespaceName: 'blood-stack-cf12' },
          },
        })
      }
      if (request.method === 'POST' && url.pathname === '/projects/default/namespaces/blood-stack-cf12/tokens/secret') {
        calls.push('rivet:mint-token')
        return Response.json({ token: 'sk_cf_minted' })
      }
      if (url.pathname === '/datacenters') {
        calls.push('rivet:datacenters')
        return Response.json({ datacenters: [{ name: 'us-east' }] })
      }
      if (url.pathname === '/runner-configs/default' && request.method === 'PUT') {
        calls.push('rivet:put-runner')
        const body = (await request.json()) as { datacenters: Record<string, { serverless: { url: string } }> }
        registeredRunnerUrl = body.datacenters['us-east'].serverless.url
        return Response.json({ ok: true })
      }
      return new Response('not found', { status: 404 })
    },
  })

  const fakeWranglerPath = join(root, 'gen/deploy/fake-wrangler.sh')
  const capturedSecretsPath = join(root, 'gen/deploy/captured-secrets.json')
  await Bun.write(
    fakeWranglerPath,
    `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--secrets-file" ]; then
    cp "$2" "${capturedSecretsPath}"
    shift 2
  else
    shift
  fi
done
echo "Deployed https://blood-stack.demo-sub.workers.dev"
`,
  )
  Bun.spawnSync(['chmod', '+x', fakeWranglerPath])

  try {
    process.env.CLOUDFLARE_API_TOKEN = 'cf-api-tok'
    process.env.CLOUDFLARE_ACCOUNT_ID = 'acct-cf'
    process.env.CLOUDFLARE_API_URL = `http://127.0.0.1:${cfAndRivetServer.port}`
    process.env.RIVET_CLOUD_TOKEN = 'cloud_api_cf_test'
    process.env.RIVET_CLOUD_API_URL = `http://127.0.0.1:${cfAndRivetServer.port}`
    process.env.RIVET_ACTOR_API_URL = `http://127.0.0.1:${cfAndRivetServer.port}`
    process.env.STACK_AUTH_TOKEN = 'cf-smoke-token'
    process.env.STACK_SMOKE_URL = `http://127.0.0.1:${appServer.port}`
    process.env.STACK_WRANGLER_BIN = fakeWranglerPath

    const res = await runDeploy(['--target', 'cloudflare', '--allow-local'], true)
    expect(res.ok).toBe(true)
    expect(res.target).toBe('cloudflare')
    expect(res.runnerUrl).toBe('https://blood-stack.demo-sub.workers.dev')
    expect(registeredRunnerUrl).toBe('https://blood-stack.demo-sub.workers.dev/api/rivet')
    expect(res.smoke?.healthOk).toBe(true)
    expect(res.smoke?.assetsOk).toBe(true)
    expect(res.smoke?.syncOk).toBe(true)
    uploadedSecrets = JSON.parse(readFileSync(capturedSecretsPath, 'utf8'))
    expect(uploadedSecrets.STACK_PROD).toBe('1')
    expect(uploadedSecrets.STACK_SKIP_RUNNER_REGISTRATION).toBe('1')
    expect(uploadedSecrets.STACK_RUNNER_URL).toBe('https://blood-stack.demo-sub.workers.dev')
    expect(uploadedSecrets.RIVET_ENDPOINT).toContain('sk_cf_minted')
    expect(deletedSecrets).toEqual(['STACK_AUTH_SECRET', 'STACK_USERS', 'AWS_ACCESS_KEY_ID'])
    expect(calls).toEqual([
      'rivet:list-ns',
      'rivet:create-ns',
      'rivet:mint-token',
      'cf:subdomain',
      'cf:list-secrets',
      'rivet:datacenters',
      'rivet:put-runner',
    ])
  } finally {
    appServer.stop(true)
    cfAndRivetServer.stop(true)
    Bun.spawnSync(['rm', '-f', fakeWranglerPath, capturedSecretsPath])
  }
}, 60_000)

test('generateCloudflareWorker incorporates releaseId into Durable Object instance name', () => {
  const workerA = generateCloudflareWorker('aaa111')
  const workerB = generateCloudflareWorker('bbb222')
  expect(workerA).toContain('const RELEASE_ID = "aaa111"')
  expect(workerB).toContain('const RELEASE_ID = "bbb222"')
  expect(workerA).toContain('JSON.stringify([RELEASE_ID, sorted])')
  expect(workerA).not.toBe(workerB)
})
