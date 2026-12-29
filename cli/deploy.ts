import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import { signSession } from '../host/auth'
import type { Diagnostic } from './stack'

const root = resolve(import.meta.dir, '..')

export type DeployTarget = 'rivet' | 'docker' | 'railway' | 'rivet-managed' | 'cloudflare'

export type SmokeResult = {
  url: string
  healthOk: boolean
  assetsOk: boolean
  syncOk: boolean
  latencyMs: number
}

export type DeployResult = {
  ok: boolean
  stage: 'deploy'
  dryRun: boolean
  target?: DeployTarget
  endpoint?: string
  namespace?: string
  runnerUrl?: string
  image?: string
  artifacts?: string[]
  smoke?: SmokeResult
  diagnostics: Diagnostic[]
}

export type DeployDeps = {
  runBloodCheck: (jsonMode: boolean, quiet?: boolean) => Promise<{ ok: boolean; diagnostics: Diagnostic[] }>
  buildWasm: (jsonMode?: boolean, emitSuccess?: boolean, quiet?: boolean) => Promise<{ ok: boolean; diagnostics: Diagnostic[] }>
  verifyEnvSeparation: (checkWasm?: boolean) => Diagnostic[]
  checkProjectSql?: () => Diagnostic[]
  projectRoot?: string
}

type Manifest = {
  actors: string[]
  routes: string[]
  routePatterns: string[]
  envKeys: string[]
  migrations: string[]
  queries?: Record<string, string[]>
}

type ConfiguredUser = {
  id?: string
  username: string
  password?: string
  password_hash?: string
  roles?: string[]
}

function flagValue(args: string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === name && i + 1 < args.length && !args[i + 1].startsWith('-')) {
      return args[i + 1]
    }
    if (arg.startsWith(`${name}=`)) {
      return arg.slice(name.length + 1)
    }
  }
  return undefined
}

const STORAGE_ENV_KEYS = [
  'STACK_S3_BUCKET',
  'S3_BUCKET',
  'STACK_S3_ENDPOINT',
  'S3_ENDPOINT',
  'STACK_S3_REGION',
  'AWS_REGION',
  'STACK_S3_ACCESS_KEY_ID',
  'S3_ACCESS_KEY_ID',
  'AWS_ACCESS_KEY_ID',
  'STACK_S3_SECRET_ACCESS_KEY',
  'S3_SECRET_ACCESS_KEY',
  'AWS_SECRET_ACCESS_KEY',
  'STACK_S3_PREFIX',
  'STACK_STORAGE_DIR',
]

const OAUTH_ENV_KEYS = [
  'STACK_OAUTH_GITHUB_CLIENT_ID',
  'STACK_OAUTH_GITHUB_CLIENT_SECRET',
  'STACK_OAUTH_GITHUB_AUTH_URL',
  'STACK_OAUTH_GITHUB_TOKEN_URL',
  'STACK_OAUTH_GITHUB_USER_URL',
  'STACK_OAUTH_GITHUB_SCOPES',
  'STACK_OAUTH_GOOGLE_CLIENT_ID',
  'STACK_OAUTH_GOOGLE_CLIENT_SECRET',
  'STACK_OAUTH_GOOGLE_AUTH_URL',
  'STACK_OAUTH_GOOGLE_TOKEN_URL',
  'STACK_OAUTH_GOOGLE_USER_URL',
  'STACK_OAUTH_GOOGLE_SCOPES',
  'STACK_OAUTH_OIDC_ISSUER',
  'STACK_OAUTH_OIDC_CLIENT_ID',
  'STACK_OAUTH_OIDC_CLIENT_SECRET',
  'STACK_OAUTH_OIDC_NAME',
  'STACK_OAUTH_OIDC_AUTH_URL',
  'STACK_OAUTH_OIDC_TOKEN_URL',
  'STACK_OAUTH_OIDC_USER_URL',
  'STACK_OAUTH_OIDC_SCOPES',
  'STACK_OAUTH_REDIRECT_BASE',
  'STACK_OAUTH_DEFAULT_ROLES',
]

const MANAGED_CLOUDFLARE_SECRET_KEYS = new Set([
  'STACK_AUTH_TOKEN',
  'STACK_AUTH_SECRET',
  'STACK_USERS',
  ...OAUTH_ENV_KEYS,
  ...STORAGE_ENV_KEYS,
])

function makeDiag(code: string, message: string): Diagnostic {
  return { source: 'cli', severity: 'error', code, message }
}

function loadDeploySecrets(): Record<string, string> {
  const deploySecrets: Record<string, string> = {}
  const secretsDir = process.env.STACK_SECRETS_DIR
  if (secretsDir && existsSync(secretsDir)) {
    for (const entry of readdirSync(secretsDir)) {
      if (!/^[A-Z0-9_]+$/.test(entry)) continue
      const full = join(secretsDir, entry)
      if (!statSync(full).isFile()) continue
      deploySecrets[entry] = readFileSync(full, 'utf8').trim()
    }
  }
  const secretsFile = process.env.STACK_SECRETS_FILE
  if (secretsFile && existsSync(secretsFile)) {
    const raw = readFileSync(secretsFile, 'utf8').trim()
    if (raw.startsWith('{')) {
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string') deploySecrets[k] = v
        }
      } catch {}
    } else {
      for (const line of raw.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith('#')) continue
        const eq = trimmed.indexOf('=')
        if (eq === -1) continue
        const k = trimmed.slice(0, eq).trim()
        const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
        if (k) deploySecrets[k] = v
      }
    }
  }
  return deploySecrets
}

function parseUsers(raw: string): ConfiguredUser[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((u): u is ConfiguredUser => {
      if (!u || typeof u !== 'object') return false
      const rec = u as ConfiguredUser
      const hasSecret =
        (typeof rec.password_hash === 'string' && Boolean(rec.password_hash)) ||
        (typeof rec.password === 'string' && Boolean(rec.password))
      return typeof rec.username === 'string' && Boolean(rec.username) && hasSecret
    })
  } catch {
    return []
  }
}

function hasConfiguredOAuth(getEnv: (key: string) => string): boolean {
  return (
    Boolean(getEnv('STACK_OAUTH_GITHUB_CLIENT_ID') && getEnv('STACK_OAUTH_GITHUB_CLIENT_SECRET')) ||
    Boolean(getEnv('STACK_OAUTH_GOOGLE_CLIENT_ID') && getEnv('STACK_OAUTH_GOOGLE_CLIENT_SECRET')) ||
    Boolean(
      getEnv('STACK_OAUTH_OIDC_ISSUER') &&
        getEnv('STACK_OAUTH_OIDC_CLIENT_ID') &&
        getEnv('STACK_OAUTH_OIDC_CLIENT_SECRET'),
    )
  )
}

export function resolveDeployTarget(args: string[]): { target: DeployTarget | null; error?: Diagnostic } {
  const raw = flagValue(args, '--target') ?? process.env.STACK_DEPLOY_TARGET
  if (raw) {
    if (raw === 'rivet' || raw === 'docker' || raw === 'railway' || raw === 'rivet-managed' || raw === 'cloudflare') {
      return { target: raw }
    }
    return {
      target: null,
      error: makeDiag('invalid_deploy_target', `unsupported deploy target "${raw}" (expected rivet, docker, railway, rivet-managed, or cloudflare)`),
    }
  }
  const image = flagValue(args, '--image') ?? process.env.STACK_IMAGE ?? ''
  if (process.env.CLOUDFLARE_API_TOKEN && process.env.CLOUDFLARE_ACCOUNT_ID) {
    return { target: 'cloudflare' }
  }
  if ((process.env.RAILWAY_API_TOKEN || process.env.RAILWAY_PROJECT_TOKEN) && (process.env.RAILWAY_SERVICE_ID || process.env.RAILWAY_PROJECT_ID)) {
    return { target: 'railway' }
  }
  if (process.env.RIVET_CLOUD_TOKEN && process.env.RIVET_CLOUD_PROJECT && image) {
    return { target: 'rivet-managed' }
  }
  if (image) {
    return { target: 'docker' }
  }
  return { target: 'rivet' }
}

export function parseImageRef(image: string): { repository: string; tag: string } {
  const lastSlash = image.lastIndexOf('/')
  const lastColon = image.lastIndexOf(':')
  if (lastColon > lastSlash) {
    return { repository: image.slice(0, lastColon), tag: image.slice(lastColon + 1) }
  }
  return { repository: image, tag: 'latest' }
}

function isExternalProject(projectRoot: string): boolean {
  if (projectRoot === root) return false
  const rel = relative(root, projectRoot).replaceAll('\\', '/')
  return rel.startsWith('..') || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)
}

function findOutOfContextBloodStackSpec(projectRoot: string): string | null {
  const pkgPath = join(projectRoot, 'package.json')
  if (!existsSync(pkgPath)) return null
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    const spec = pkg.dependencies?.['blood-stack'] ?? pkg.devDependencies?.['blood-stack']
    if (typeof spec !== 'string') return null
    const rawPath = spec.startsWith('file:')
      ? spec.slice('file:'.length)
      : spec.startsWith('link:')
        ? spec.slice('link:'.length)
        : spec.startsWith('.') || spec.startsWith('/')
          ? spec
          : null
    if (!rawPath) return null
    const resolvedTarget = resolve(projectRoot, rawPath)
    const rel = relative(projectRoot, resolvedTarget).replaceAll('\\', '/')
    if (rel.startsWith('..') || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) {
      return spec
    }
  } catch {}
  return null
}

export function generateDockerfile(projectRoot = root): string {
  if (isExternalProject(projectRoot)) {
    const hasLockfile = existsSync(join(projectRoot, 'bun.lock'))
    const hasMigrations = existsSync(join(projectRoot, 'app/db/migrations'))
    const copyPkg = hasLockfile ? 'COPY package.json bun.lock ./' : 'COPY package.json ./'
    const copyMigrationsLine = hasMigrations ? 'COPY app/db/migrations ./app/db/migrations\n' : ''
    const installFlags = hasLockfile
      ? '--frozen-lockfile --production --ignore-scripts --no-cache'
      : '--production --ignore-scripts --no-cache'
    return `FROM oven/bun:1-slim
WORKDIR /app
${copyPkg}
RUN bun install ${installFlags} \\
  && rm -rf /root/.bun/install/cache \\
    node_modules/@rivet-dev/agentos-* \\
    node_modules/@agentos-software \\
    node_modules/@rivetkit/engine-cli-* \\
    node_modules/googleapis \\
    node_modules/pyodide
${copyMigrationsLine}COPY gen/server.wasm gen/client.wasm gen/manifest.json ./gen/
ENV STACK_PROJECT_DIR=/app
ENV STACK_PROD=1
ENV STACK_HOST=0.0.0.0
ENV STACK_PORT=8787
ENV STACK_RUNNER_PORT=6421
EXPOSE 8787 6421
CMD ["sh", "-c", "export STACK_PORT=\${PORT:-\${STACK_PORT:-8787}}; exec bun node_modules/blood-stack/host/host.ts"]
`
  }
  const relProject = projectRoot === root ? '' : relative(root, projectRoot).replaceAll('\\', '/')
  const projectPrefix = relProject && !relProject.startsWith('..') ? `${relProject}/` : ''
  const hasSpaces = /\s/.test(projectPrefix)
  const projectEnvLine = projectPrefix
    ? `ENV STACK_PROJECT_DIR=${hasSpaces ? JSON.stringify(`/app/${relProject}`) : `/app/${relProject}`}\n`
    : ''
  const copyMigrations = hasSpaces
    ? `COPY ${JSON.stringify([`${projectPrefix}app/db/migrations`, `./${projectPrefix}app/db/migrations`])}`
    : `COPY ${projectPrefix}app/db/migrations ./${projectPrefix}app/db/migrations`
  const copyGen = hasSpaces
    ? `COPY ${JSON.stringify([
        `${projectPrefix}gen/server.wasm`,
        `${projectPrefix}gen/client.wasm`,
        `${projectPrefix}gen/manifest.json`,
        `./${projectPrefix}gen/`,
      ])}`
    : `COPY ${projectPrefix}gen/server.wasm ${projectPrefix}gen/client.wasm ${projectPrefix}gen/manifest.json ./${projectPrefix}gen/`
  return `FROM oven/bun:1-slim
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts --no-cache \\
  && rm -rf /root/.bun/install/cache \\
    node_modules/@rivet-dev/agentos-* \\
    node_modules/@agentos-software \\
    node_modules/@rivetkit/engine-cli-* \\
    node_modules/googleapis \\
    node_modules/pyodide
COPY host ./host
COPY web ./web
${copyMigrations}
${copyGen}
${projectEnvLine}ENV STACK_PROD=1
ENV STACK_HOST=0.0.0.0
ENV STACK_PORT=8787
ENV STACK_RUNNER_PORT=6421
EXPOSE 8787 6421
CMD ["sh", "-c", "export STACK_PORT=\${PORT:-\${STACK_PORT:-8787}}; exec bun host/host.ts"]
`
}

export function deriveCloudflareWorkerName(args: string[], projectRoot = root): string {
  const explicit = flagValue(args, '--name') ?? process.env.CLOUDFLARE_WORKER_NAME
  if (explicit) {
    return explicit.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'blood-stack'
  }
  if (projectRoot !== root) {
    const slug = basename(projectRoot).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
    if (slug) return `blood-stack-${slug}`
  }
  return 'blood-stack'
}

export function generateCloudflareWorker(releaseId = ''): string {
  return `import { DurableObject } from 'cloudflare:workers'

const PORT = 8787
const INACTIVITY_TIMEOUT_MS = 5 * 60 * 1000
const RELEASE_ID = ${JSON.stringify(releaseId)}

type ContainerHandle = {
  running: boolean
  start: (opts: { enableInternet?: boolean; env?: Record<string, string> }) => void
  monitor: () => Promise<void>
  setInactivityTimeout?: (ms: number) => Promise<void>
  getTcpPort: (port: number) => { fetch: (input: Request | string, init?: RequestInit) => Promise<Response> }
}

type Env = Record<string, unknown> & {
  BLOOD_STACK_CONTAINER: DurableObjectNamespace<BloodStackContainer>
}

function collectContainerEnv(env: Env): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string' && v.length > 0) out[k] = v
  }
  return out
}

let cachedEnvKey: string | undefined
let cachedInstanceName: string | undefined

async function instanceNameForEnv(env: Env): Promise<string> {
  const containerEnv = collectContainerEnv(env)
  const sorted = Object.keys(containerEnv)
    .sort()
    .map((k) => [k, containerEnv[k]])
  const envKey = JSON.stringify([RELEASE_ID, sorted])
  if (cachedInstanceName && cachedEnvKey === envKey) return cachedInstanceName
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(envKey))
  const hex = Array.from(new Uint8Array(digest))
    .slice(0, 6)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
  cachedEnvKey = envKey
  cachedInstanceName = \`v-\${hex}\`
  return cachedInstanceName
}

export class BloodStackContainer extends DurableObject<Env> {
  private starting: Promise<void> | undefined
  private monitoring: Promise<void> | undefined

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    const container = (ctx as unknown as { container?: ContainerHandle }).container
    if (container?.running) {
      if (container.setInactivityTimeout) {
        void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout!(INACTIVITY_TIMEOUT_MS))
      }
      this.observeExit()
    }
  }

  async fetch(request: Request): Promise<Response> {
    this.starting ??= this.startAndWaitForPort().finally(() => {
      this.starting = undefined
    })
    await this.starting

    const url = new URL(request.url)
    url.protocol = 'http:'
    url.host = 'container'
    const forwarded = new Request(url, request)
    forwarded.headers.delete('host')
    const container = (this.ctx as unknown as { container: ContainerHandle }).container
    return container.getTcpPort(PORT).fetch(forwarded)
  }

  private async startAndWaitForPort(): Promise<void> {
    const container = (this.ctx as unknown as { container: ContainerHandle }).container
    if (!container.running) {
      container.start({
        enableInternet: true,
        env: collectContainerEnv(this.env),
      })
    }
    this.observeExit()
    if (container.setInactivityTimeout) {
      await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS)
    }

    const port = container.getTcpPort(PORT)
    for (let attempt = 0; attempt < 200; attempt++) {
      try {
        const response = await port.fetch('http://container/health', {
          signal: AbortSignal.timeout(1000),
        })
        await response.body?.cancel()
        if (response.ok) return
      } catch {}
      await new Promise((r) => setTimeout(r, 250))
    }
    throw new Error('blood-stack container did not become ready on port 8787')
  }

  private observeExit(): void {
    if (this.monitoring) return
    const container = (this.ctx as unknown as { container: ContainerHandle }).container
    this.monitoring = container
      .monitor()
      .catch((err: unknown) => console.error('container exited:', err))
      .finally(() => {
        this.monitoring = undefined
      })
    this.ctx.waitUntil(this.monitoring)
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const name = await instanceNameForEnv(env)
    return env.BLOOD_STACK_CONTAINER.getByName(name).fetch(request)
  },
}
`
}

export function generateWranglerConfig(opts: {
  workerName: string
  accountId?: string
  projectRoot?: string
  instanceType?: string
  maxInstances?: number
}): string {
  const projectRoot = opts.projectRoot ?? root
  const deployDir = join(projectRoot, 'gen/deploy')
  const contextTarget = isExternalProject(projectRoot) ? projectRoot : root
  const buildContext = relative(deployDir, contextTarget).replaceAll('\\', '/') || '.'
  const config: Record<string, unknown> = {
    name: opts.workerName,
    ...(opts.accountId ? { account_id: opts.accountId } : {}),
    main: './worker.ts',
    compatibility_date: '2025-10-08',
    compatibility_flags: ['nodejs_compat'],
    workers_dev: true,
    observability: { enabled: true },
    containers: [
      {
        class_name: 'BloodStackContainer',
        image: './Dockerfile',
        image_build_context: buildContext,
        instance_type: opts.instanceType ?? process.env.CLOUDFLARE_INSTANCE_TYPE ?? 'basic',
        max_instances: opts.maxInstances ?? Number(process.env.STACK_MAX_RUNNERS ?? 5),
        rollout_step_percentage: 100,
      },
    ],
    durable_objects: {
      bindings: [
        {
          class_name: 'BloodStackContainer',
          name: 'BLOOD_STACK_CONTAINER',
        },
      ],
    },
    migrations: [
      {
        tag: 'v1',
        new_sqlite_classes: ['BloodStackContainer'],
      },
    ],
  }
  return `${JSON.stringify(config, null, 2)}\n`
}

async function runCommand(
  cmd: string[],
  opts: { quiet: boolean; stdinText?: string; cwd?: string; env?: Record<string, string> } = { quiet: false },
): Promise<{ ok: boolean; stdout: string; stderr: string; code: number }> {
  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd ?? root,
    env: opts.env ?? (process.env as Record<string, string>),
    stdin: opts.stdinText !== undefined ? new Response(opts.stdinText) : 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (!opts.quiet) {
    if (stdout) process.stdout.write(stdout)
    if (stderr) process.stderr.write(stderr)
  }
  return { ok: code === 0, stdout, stderr, code }
}

async function buildAndPushDockerImage(
  image: string,
  opts: { build: boolean; push: boolean; quiet: boolean; projectRoot?: string },
): Promise<{ ok: boolean; diagnostic?: Diagnostic }> {
  if (opts.build) {
    const projectRoot = opts.projectRoot ?? root
    const buildCwd = isExternalProject(projectRoot) ? projectRoot : root
    const dockerfilePath = relative(buildCwd, join(projectRoot, 'gen/deploy/Dockerfile')).replaceAll('\\', '/')
    const buildRes = await runCommand(['docker', 'build', '-f', dockerfilePath, '-t', image, '.'], {
      quiet: opts.quiet,
      cwd: buildCwd,
    })
    if (!buildRes.ok) {
      return {
        ok: false,
        diagnostic: makeDiag('docker_build_failed', `docker build failed: ${(buildRes.stderr || buildRes.stdout).trim().slice(-500)}`),
      }
    }
  }
  if (!opts.push) return { ok: true }

  const registryUser = process.env.STACK_REGISTRY_USERNAME ?? process.env.DOCKERHUB_USERNAME ?? ''
  const registryPass = process.env.STACK_REGISTRY_PASSWORD ?? process.env.DOCKERHUB_TOKEN ?? ''
  const registryHost = process.env.STACK_REGISTRY_HOST ?? ''
  if (registryUser && registryPass) {
    const loginCmd = ['docker', 'login', ...(registryHost ? [registryHost] : []), '-u', registryUser, '--password-stdin']
    const loginRes = await runCommand(loginCmd, { quiet: true, stdinText: `${registryPass}\n` })
    if (!loginRes.ok) {
      return {
        ok: false,
        diagnostic: makeDiag('docker_login_failed', `docker login failed: ${(loginRes.stderr || loginRes.stdout).trim().slice(0, 300)}`),
      }
    }
  }

  const pushRes = await runCommand(['docker', 'push', image], { quiet: opts.quiet })
  if (!pushRes.ok) {
    return {
      ok: false,
      diagnostic: makeDiag('docker_push_failed', `docker push failed: ${(pushRes.stderr || pushRes.stdout).trim().slice(-500)}`),
    }
  }
  return { ok: true }
}

async function railwayGraphql<T>(
  token: string,
  query: string,
  variables: Record<string, unknown> = {},
  useProjectHeader = false,
): Promise<{ ok: true; data: T } | { ok: false; diagnostic: Diagnostic }> {
  const apiUrl = process.env.RAILWAY_API_URL ?? 'https://backboard.railway.com/graphql/v2'
  const send = async (asProject: boolean) => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(asProject ? { 'Project-Access-Token': token } : { authorization: `Bearer ${token}` }),
    }
    return fetch(apiUrl, { method: 'POST', headers, body: JSON.stringify({ query, variables }) })
  }
  let res: Response
  try {
    res = await send(useProjectHeader)
  } catch (err) {
    return {
      ok: false,
      diagnostic: makeDiag('railway_api_failed', `failed to reach Railway API: ${err instanceof Error ? err.message : String(err)}`),
    }
  }
  if (!res.ok) {
    if (!useProjectHeader && (res.status === 401 || res.status === 403)) {
      return railwayGraphql(token, query, variables, true)
    }
    return {
      ok: false,
      diagnostic: makeDiag('railway_api_failed', `Railway API returned HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`),
    }
  }
  const body = (await res.json()) as { data?: T; errors?: Array<{ message?: string }> }
  if (body.errors && body.errors.length > 0) {
    const msg = body.errors.map((e) => e.message).join('; ')
    if (!useProjectHeader && /not authorized|unauthorized/i.test(msg)) {
      return railwayGraphql(token, query, variables, true)
    }
    return {
      ok: false,
      diagnostic: makeDiag('railway_api_failed', `Railway API error: ${msg}`),
    }
  }
  if (!body.data) {
    return { ok: false, diagnostic: makeDiag('railway_api_failed', 'Railway API returned empty data') }
  }
  return { ok: true, data: body.data }
}

async function deployToRailway(opts: {
  token: string
  useProjectHeader: boolean
  projectId: string
  environmentId: string
  serviceId: string
  serviceName: string
  image: string
  runnerUrl: string
  runtimeEnv: Record<string, string>
}): Promise<{ ok: true; runnerUrl: string; serviceId: string; deploymentId: string } | { ok: false; diagnostic: Diagnostic }> {
  let { projectId, environmentId, serviceId } = opts
  const gql = <T,>(query: string, variables: Record<string, unknown> = {}) =>
    railwayGraphql<T>(opts.token, query, variables, opts.useProjectHeader)

  if (!environmentId || !serviceId) {
    const projectRes = await gql<{
      project?: {
        id: string
        environments?: { edges?: Array<{ node: { id: string; name: string } }> }
        services?: { edges?: Array<{ node: { id: string; name: string } }> }
      }
    }>(
      `query ProjectInfo($id: String!) {
        project(id: $id) {
          id
          environments { edges { node { id name } } }
          services { edges { node { id name } } }
        }
      }`,
      { id: projectId },
    )
    if (!projectRes.ok) return projectRes
    const project = projectRes.data.project
    if (!project) {
      return { ok: false, diagnostic: makeDiag('railway_project_not_found', `Railway project not found: ${projectId}`) }
    }
    if (!environmentId) {
      const envs = project.environments?.edges?.map((e) => e.node) ?? []
      const prod = envs.find((e) => e.name.toLowerCase() === 'production') ?? envs[0]
      if (!prod) {
        return { ok: false, diagnostic: makeDiag('railway_env_not_found', `no environments found in Railway project ${projectId}`) }
      }
      environmentId = prod.id
    }
    if (!serviceId) {
      const services = project.services?.edges?.map((e) => e.node) ?? []
      const existing = services.find((s) => s.name === opts.serviceName)
      if (existing) {
        serviceId = existing.id
      } else {
        const created = await gql<{ serviceCreate?: { id: string } }>(
          `mutation CreateService($input: ServiceCreateInput!) {
            serviceCreate(input: $input) { id }
          }`,
          {
            input: {
              projectId,
              environmentId,
              name: opts.serviceName,
              ...(opts.image ? { source: { image: opts.image } } : {}),
            },
          },
        )
        if (!created.ok) return created
        if (!created.data.serviceCreate?.id) {
          return { ok: false, diagnostic: makeDiag('railway_service_create_failed', 'Railway serviceCreate returned no service id') }
        }
        serviceId = created.data.serviceCreate.id
      }
    }
  }

  if (opts.image) {
    const updateRes = await gql<{ serviceInstanceUpdate?: boolean }>(
      `mutation UpdateService($serviceId: String!, $environmentId: String!, $input: ServiceInstanceUpdateInput!) {
        serviceInstanceUpdate(serviceId: $serviceId, environmentId: $environmentId, input: $input)
      }`,
      {
        serviceId,
        environmentId,
        input: { source: { image: opts.image } },
      },
    )
    if (!updateRes.ok) return updateRes
  }

  let effectiveRunnerUrl = opts.runnerUrl
  if (!effectiveRunnerUrl) {
    const domainsRes = await gql<{
      domains?: {
        serviceDomains?: Array<{ domain: string }>
        customDomains?: Array<{ domain: string }>
      }
    }>(
      `query ServiceDomains($projectId: String!, $environmentId: String!, $serviceId: String!) {
        domains(projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId) {
          serviceDomains { domain }
          customDomains { domain }
        }
      }`,
      { projectId, environmentId, serviceId },
    )
    if (!domainsRes.ok) return domainsRes
    const existingDomain =
      domainsRes.data.domains?.customDomains?.[0]?.domain ??
      domainsRes.data.domains?.serviceDomains?.[0]?.domain
    if (existingDomain) {
      effectiveRunnerUrl = `https://${existingDomain}`
    } else {
      const createdDomain = await gql<{ serviceDomainCreate?: { domain: string } }>(
        `mutation CreateDomain($input: ServiceDomainCreateInput!) {
          serviceDomainCreate(input: $input) { domain }
        }`,
        { input: { environmentId, serviceId } },
      )
      if (!createdDomain.ok) return createdDomain
      const domain = createdDomain.data.serviceDomainCreate?.domain
      if (!domain) {
        return { ok: false, diagnostic: makeDiag('railway_domain_failed', 'failed to provision Railway public domain') }
      }
      effectiveRunnerUrl = `https://${domain}`
    }
  }

  const variables = {
    STACK_AUTH_TOKEN: '',
    STACK_AUTH_SECRET: '',
    STACK_USERS: '',
    ...opts.runtimeEnv,
    STACK_PROD: '1',
    STACK_HOST: '0.0.0.0',
    STACK_RUNNER_URL: effectiveRunnerUrl,
  }
  const varsRes = await gql<{ variableCollectionUpsert?: boolean }>(
    `mutation UpsertVars($input: VariableCollectionUpsertInput!) {
      variableCollectionUpsert(input: $input)
    }`,
    {
      input: {
        projectId,
        environmentId,
        serviceId,
        variables,
        skipDeploys: true,
      },
    },
  )
  if (!varsRes.ok) return varsRes

  const deployRes = await gql<{ serviceInstanceDeployV2?: string }>(
    `mutation TriggerDeploy($serviceId: String!, $environmentId: String!) {
      serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId)
    }`,
    { serviceId, environmentId },
  )
  if (!deployRes.ok) return deployRes
  const deploymentId = deployRes.data.serviceInstanceDeployV2 ?? ''
  if (!deploymentId) {
    return { ok: false, diagnostic: makeDiag('railway_deploy_failed', 'Railway deploy returned no deployment id') }
  }

  const timeoutMs = Number(process.env.STACK_DEPLOY_TIMEOUT_MS ?? 300_000)
  const pollMs = Number(process.env.STACK_DEPLOY_POLL_MS ?? 3_000)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const statusRes = await gql<{ deployment?: { id: string; status: string } }>(
      `query DeploymentStatus($id: String!) {
        deployment(id: $id) { id status }
      }`,
      { id: deploymentId },
    )
    if (!statusRes.ok) return statusRes
    const status = statusRes.data.deployment?.status ?? ''
    if (status === 'SUCCESS') {
      return { ok: true, runnerUrl: effectiveRunnerUrl, serviceId, deploymentId }
    }
    if (status === 'FAILED' || status === 'CRASHED' || status === 'REMOVED' || status === 'CANCELLED') {
      return {
        ok: false,
        diagnostic: makeDiag('railway_deploy_failed', `Railway deployment ${deploymentId} ended with status ${status}`),
      }
    }
    await Bun.sleep(pollMs)
  }
  return {
    ok: false,
    diagnostic: makeDiag('railway_deploy_timeout', `timed out waiting for Railway deployment ${deploymentId}`),
  }
}

async function rivetCloudFetch<T>(
  token: string,
  project: string,
  org: string | null,
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  body?: unknown,
): Promise<{ ok: true; data: T } | { ok: false; status: number; message: string }> {
  const cloudApi = process.env.RIVET_CLOUD_API_URL ?? 'https://cloud-api.rivet.dev'
  const url = new URL(`${cloudApi}/projects/${encodeURIComponent(project)}${path}`)
  if (org) url.searchParams.set('org', org)
  const maxAttempts = 3
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let res: Response
    try {
      res = await fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
    } catch (err) {
      if (attempt < maxAttempts) {
        await Bun.sleep(250 * attempt)
        continue
      }
      return { ok: false, status: 0, message: err instanceof Error ? err.message : String(err) }
    }
    const text = await res.text()
    if (!res.ok) {
      if ((res.status === 429 || res.status >= 500) && attempt < maxAttempts) {
        await Bun.sleep(250 * attempt)
        continue
      }
      return { ok: false, status: res.status, message: text.slice(0, 400) }
    }
    return { ok: true, data: (text ? JSON.parse(text) : {}) as T }
  }
  return { ok: false, status: 0, message: 'exhausted retries' }
}

async function ensureRivetCloudEndpoint(opts: {
  cloudToken: string
  project: string
  org: string | null
  displayName: string
  existingEndpoint: string
}): Promise<
  | { ok: true; nsName: string; endpoint: string; namespace: string; origin: string; token: string; accessToken: string }
  | { ok: false; diagnostic: Diagnostic }
> {
  const actorApi = process.env.RIVET_ACTOR_API_URL ?? 'https://api.rivet.dev'
  const existingList: Array<{ name?: string; displayName?: string; access?: { engineNamespaceName?: string } }> = []
  const seenCursors = new Set<string>()
  let cursor: string | null = null
  do {
    const query = new URLSearchParams({ limit: '100' })
    if (cursor) query.set('cursor', cursor)
    const listRes = await rivetCloudFetch<{
      namespaces?: Array<{ name?: string; displayName?: string; access?: { engineNamespaceName?: string } }>
      pagination?: { cursor?: string | null }
    }>(opts.cloudToken, opts.project, opts.org, 'GET', `/namespaces?${query}`)
    if (!listRes.ok) {
      return {
        ok: false,
        diagnostic: makeDiag('rivet_cloud_failed', `failed to list Rivet Cloud namespaces (HTTP ${listRes.status}): ${listRes.message}`),
      }
    }
    existingList.push(...(listRes.data.namespaces ?? []))
    const nextCursor = listRes.data.pagination?.cursor ?? null
    if (!nextCursor || seenCursors.has(nextCursor)) break
    seenCursors.add(nextCursor)
    cursor = nextCursor
  } while (cursor)
  let effectiveProject = opts.project
  if (effectiveProject === 'default' && existingList.length > 0 && existingList[0]?.name) {
    const probe = await rivetCloudFetch<{
      namespace?: { name: string; access?: { engineNamespaceName?: string } }
      name?: string
      access?: { engineNamespaceName?: string }
    }>(opts.cloudToken, effectiveProject, opts.org, 'GET', `/namespaces/${encodeURIComponent(existingList[0].name)}`)
    if (probe.ok) {
      const probeNs = probe.data.namespace ?? probe.data
      const eng = probeNs?.access?.engineNamespaceName ?? ''
      const suffix = `-${existingList[0].name}`
      if (eng && eng.endsWith(suffix) && eng.length > suffix.length) {
        effectiveProject = eng.slice(0, -suffix.length)
      }
    }
  }
  let nsRecord = existingList.find((n) => n.displayName === opts.displayName || n.name === opts.displayName)
  if (nsRecord?.name) {
    const single = await rivetCloudFetch<{
      namespace?: { name: string; displayName: string; access?: { engineNamespaceName?: string } }
      name?: string
      access?: { engineNamespaceName?: string }
    }>(opts.cloudToken, effectiveProject, opts.org, 'GET', `/namespaces/${encodeURIComponent(nsRecord.name)}`)
    if (single.ok) {
      nsRecord = single.data.namespace ?? (single.data.name ? single.data : nsRecord)
    }
  } else {
    const created = await rivetCloudFetch<{
      namespace?: { name: string; displayName: string; access?: { engineNamespaceName?: string } }
      name?: string
      access?: { engineNamespaceName?: string }
    }>(opts.cloudToken, effectiveProject, opts.org, 'POST', '/namespaces', { displayName: opts.displayName })
    if (!created.ok) {
      return {
        ok: false,
        diagnostic: makeDiag('rivet_cloud_failed', `failed to create Rivet Cloud namespace (HTTP ${created.status}): ${created.message}`),
      }
    }
    nsRecord = created.data.namespace ?? created.data
  }

  const nsName = nsRecord?.name
  if (!nsName) {
    return { ok: false, diagnostic: makeDiag('rivet_cloud_failed', 'Rivet Cloud did not return a namespace name') }
  }
  const engineNamespace =
    nsRecord?.access?.engineNamespaceName ?? (effectiveProject === 'default' ? nsName : `${effectiveProject}-${nsName}`)

  let endpoint = opts.existingEndpoint
  let runnerToken = ''
  let origin = actorApi
  if (endpoint) {
    const parsed = new URL(endpoint)
    const endpointNamespace = decodeURIComponent(parsed.username)
    if (endpointNamespace && endpointNamespace !== engineNamespace && endpointNamespace !== nsName) {
      return {
        ok: false,
        diagnostic: makeDiag(
          'rivet_namespace_mismatch',
          `RIVET_ENDPOINT namespace "${endpointNamespace}" does not match managed pool namespace "${engineNamespace}"`,
        ),
      }
    }
    if (endpointNamespace !== engineNamespace) {
      parsed.username = engineNamespace
      endpoint = parsed.toString().replace(/\/$/, '')
    }
    origin = parsed.origin
    runnerToken = decodeURIComponent(parsed.password)
  } else {
    const minted = await rivetCloudFetch<{ token?: string; value?: string; secret?: { token?: string } }>(
      opts.cloudToken,
      effectiveProject,
      opts.org,
      'POST',
      `/namespaces/${encodeURIComponent(nsName)}/tokens/secret`,
      {},
    )
    if (!minted.ok) {
      return {
        ok: false,
        diagnostic: makeDiag('rivet_cloud_failed', `failed to mint Rivet Cloud secret token (HTTP ${minted.status}): ${minted.message}`),
      }
    }
    runnerToken = minted.data.token ?? minted.data.value ?? minted.data.secret?.token ?? ''
    if (!runnerToken) {
      return { ok: false, diagnostic: makeDiag('rivet_cloud_failed', 'Rivet Cloud token response missing token') }
    }
    const parsedApi = new URL(actorApi)
    parsedApi.username = engineNamespace
    parsedApi.password = runnerToken
    endpoint = parsedApi.toString().replace(/\/$/, '')
    origin = parsedApi.origin
  }
  let accessToken = ''
  const mintedAccess = await rivetCloudFetch<{ token?: string; value?: string }>(
    opts.cloudToken,
    effectiveProject,
    opts.org,
    'POST',
    `/namespaces/${encodeURIComponent(nsName)}/tokens/access`,
    {},
  )
  if (mintedAccess.ok) {
    accessToken = mintedAccess.data.token ?? mintedAccess.data.value ?? ''
  }
  return { ok: true, nsName, endpoint, namespace: engineNamespace, origin, token: runnerToken, accessToken }
}

async function deployToCloudflare(opts: {
  apiToken: string
  accountId: string
  workerName: string
  wranglerConfigPath: string
  runnerUrl: string
  rivetEndpoint: string
  runtimeEnv: Record<string, string>
  quiet: boolean
}): Promise<{ ok: true; runnerUrl: string } | { ok: false; diagnostic: Diagnostic }> {
  const cfApiBase = (process.env.CLOUDFLARE_API_URL ?? 'https://api.cloudflare.com/client/v4').replace(/\/$/, '')
  let effectiveRunnerUrl = opts.runnerUrl

  if (!effectiveRunnerUrl) {
    try {
      const subRes = await fetch(`${cfApiBase}/accounts/${encodeURIComponent(opts.accountId)}/workers/subdomain`, {
        headers: { authorization: `Bearer ${opts.apiToken}` },
      })
      if (subRes.ok) {
        const body = (await subRes.json()) as { success?: boolean; result?: { subdomain?: string } }
        const sub = body.result?.subdomain
        if (sub) effectiveRunnerUrl = `https://${opts.workerName}.${sub}.workers.dev`
      }
    } catch {}
  }

  const secretPayload: Record<string, string> = {}
  const mergedEnv: Record<string, string> = {
    ...opts.runtimeEnv,
    STACK_PROD: '1',
    STACK_HOST: '0.0.0.0',
    STACK_PORT: '8787',
    STACK_RUNNER_PORT: '6421',
    STACK_SKIP_RUNNER_REGISTRATION: '1',
    ...(opts.rivetEndpoint ? { RIVET_ENDPOINT: opts.rivetEndpoint } : {}),
    ...(effectiveRunnerUrl ? { STACK_RUNNER_URL: effectiveRunnerUrl } : {}),
  }
  for (const [k, v] of Object.entries(mergedEnv)) {
    if (v !== '') secretPayload[k] = v
  }

  const secretsDir = mkdtempSync(join(tmpdir(), 'blood-stack-cf-'))
  const secretsFilePath = join(secretsDir, 'secrets.json')
  writeFileSync(secretsFilePath, JSON.stringify(secretPayload), { mode: 0o600, flag: 'wx' })

  const wranglerBin = process.env.STACK_WRANGLER_BIN
    ? [process.env.STACK_WRANGLER_BIN]
    : Bun.which('wrangler')
      ? ['wrangler']
      : ['bunx', 'wrangler']

  try {
    const res = await runCommand(
      [...wranglerBin, 'deploy', '-c', opts.wranglerConfigPath, '--secrets-file', secretsFilePath],
      {
        quiet: opts.quiet,
        cwd: root,
        env: {
          ...(process.env as Record<string, string>),
          CLOUDFLARE_API_TOKEN: opts.apiToken,
          CLOUDFLARE_ACCOUNT_ID: opts.accountId,
        },
      },
    )
    if (!res.ok) {
      return {
        ok: false,
        diagnostic: makeDiag(
          'cloudflare_deploy_failed',
          `wrangler deploy failed (exit ${res.code}): ${(res.stderr || res.stdout).trim().slice(-600)}`,
        ),
      }
    }
    try {
      const secretsUrl = `${cfApiBase}/accounts/${encodeURIComponent(opts.accountId)}/workers/scripts/${encodeURIComponent(opts.workerName)}/secrets`
      const listRes = await fetch(secretsUrl, {
        headers: { authorization: `Bearer ${opts.apiToken}` },
      })
      if (!listRes.ok && listRes.status !== 404) {
        return {
          ok: false,
          diagnostic: makeDiag(
            'cloudflare_secret_failed',
            `failed to list Cloudflare secrets (HTTP ${listRes.status})`,
          ),
        }
      }
      if (listRes.ok) {
        const body = (await listRes.json()) as { result?: Array<{ name?: string }> }
        const staleNames = (body.result ?? [])
          .map((s) => s.name ?? '')
          .filter((name) => name && MANAGED_CLOUDFLARE_SECRET_KEYS.has(name) && !(name in secretPayload))
        for (const name of staleNames) {
          const delRes = await fetch(`${secretsUrl}/${encodeURIComponent(name)}`, {
            method: 'DELETE',
            headers: { authorization: `Bearer ${opts.apiToken}` },
          })
          if (!delRes.ok && delRes.status !== 404) {
            return {
              ok: false,
              diagnostic: makeDiag(
                'cloudflare_secret_failed',
                `failed to delete stale Cloudflare secret ${name} (HTTP ${delRes.status})`,
              ),
            }
          }
        }
      }
    } catch (err) {
      return {
        ok: false,
        diagnostic: makeDiag(
          'cloudflare_secret_failed',
          `failed to sync Cloudflare secrets: ${err instanceof Error ? err.message : String(err)}`,
        ),
      }
    }
    if (!effectiveRunnerUrl) {
      const combined = `${res.stdout}\n${res.stderr}`
      const match = combined.match(/https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev/i)
      if (match) {
        effectiveRunnerUrl = match[0]
        const secretRes = await runCommand(
          [...wranglerBin, 'secret', 'put', 'STACK_RUNNER_URL', '-c', opts.wranglerConfigPath],
          {
            quiet: true,
            cwd: root,
            stdinText: `${effectiveRunnerUrl}\n`,
            env: {
              ...(process.env as Record<string, string>),
              CLOUDFLARE_API_TOKEN: opts.apiToken,
              CLOUDFLARE_ACCOUNT_ID: opts.accountId,
            },
          },
        )
        if (!secretRes.ok) {
          return {
            ok: false,
            diagnostic: makeDiag(
              'cloudflare_secret_failed',
              `wrangler secret put STACK_RUNNER_URL failed (exit ${secretRes.code}): ${(secretRes.stderr || secretRes.stdout).trim().slice(-400)}`,
            ),
          }
        }
      }
    }
    if (!effectiveRunnerUrl) {
      return {
        ok: false,
        diagnostic: makeDiag('cloudflare_url_missing', 'could not determine deployed Cloudflare Worker URL; set STACK_RUNNER_URL'),
      }
    }
    return { ok: true, runnerUrl: effectiveRunnerUrl }
  } finally {
    try {
      rmSync(secretsDir, { recursive: true, force: true })
    } catch {}
  }
}

async function deployToRivetManaged(opts: {
  cloudToken: string
  project: string
  org: string | null
  displayName: string
  image: string
  existingEndpoint: string
  runnerUrl: string
  runtimeEnv: Record<string, string>
}): Promise<{ ok: true; endpoint: string; namespace: string; origin: string; token: string } | { ok: false; diagnostic: Diagnostic }> {
  const provisioned = await ensureRivetCloudEndpoint({
    cloudToken: opts.cloudToken,
    project: opts.project,
    org: opts.org,
    displayName: opts.displayName,
    existingEndpoint: opts.existingEndpoint,
  })
  if (!provisioned.ok) return provisioned
  const { nsName, endpoint, namespace: engineNamespace, origin, token: runnerToken } = provisioned

  const imageRef = parseImageRef(opts.image)
  const poolEnv = {
    ...opts.runtimeEnv,
    STACK_PROD: '1',
    STACK_HOST: '0.0.0.0',
    RIVET_ENDPOINT: endpoint,
    ...(opts.runnerUrl ? { STACK_RUNNER_URL: opts.runnerUrl } : { STACK_SKIP_RUNNER_REGISTRATION: '1' }),
  }
  const putPool = await rivetCloudFetch(
    opts.cloudToken,
    opts.project,
    opts.org,
    'PUT',
    `/namespaces/${encodeURIComponent(nsName)}/managed-pools/default`,
    {
      displayName: 'Default',
      image: imageRef,
      environment: poolEnv,
      resources: {
        memory: process.env.RIVET_POOL_MEMORY ?? '512Mi',
        minScale: Number(process.env.STACK_MIN_RUNNERS ?? 0),
        maxScale: Number(process.env.STACK_MAX_RUNNERS ?? 1),
      },
    },
  )
  if (!putPool.ok) {
    return {
      ok: false,
      diagnostic: makeDiag('rivet_pool_failed', `failed to upsert Rivet Cloud managed pool (HTTP ${putPool.status}): ${putPool.message}`),
    }
  }

  const timeoutMs = Number(process.env.STACK_DEPLOY_TIMEOUT_MS ?? 180_000)
  const pollMs = Number(process.env.STACK_DEPLOY_POLL_MS ?? 2_000)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const poolRes = await rivetCloudFetch<{ managedPool?: { status?: string; error?: unknown }; status?: string; error?: unknown }>(
      opts.cloudToken,
      opts.project,
      opts.org,
      'GET',
      `/namespaces/${encodeURIComponent(nsName)}/managed-pools/default`,
    )
    if (poolRes.ok) {
      const pool = poolRes.data.managedPool ?? poolRes.data
      const status = (pool.status ?? '').toLowerCase()
      if (status === 'ready' || status === 'running' || status === 'active' || status === 'deployed') {
        return { ok: true, endpoint, namespace: engineNamespace, origin, token: runnerToken }
      }
      if (status === 'failed' || status === 'error') {
        return {
          ok: false,
          diagnostic: makeDiag('rivet_pool_failed', `Rivet Cloud managed pool failed: ${JSON.stringify(pool.error ?? status)}`),
        }
      }
    }
    await Bun.sleep(pollMs)
  }
  return {
    ok: false,
    diagnostic: makeDiag('rivet_pool_timeout', `timed out waiting for Rivet Cloud managed pool in namespace ${nsName}`),
  }
}

async function registerRivetRunner(opts: {
  origin: string
  namespace: string
  token: string
  adminToken?: string
  serverless: Record<string, unknown>
}): Promise<{ ok: true } | { ok: false; diagnostic: Diagnostic }> {
  const authToken = opts.adminToken || opts.token
  const headers = { authorization: `Bearer ${authToken}`, 'content-type': 'application/json' }
  let dcRes: Response
  try {
    dcRes = await fetch(`${opts.origin}/datacenters?namespace=${encodeURIComponent(opts.namespace)}`, { headers })
  } catch (err) {
    return {
      ok: false,
      diagnostic: makeDiag('rivet_connect_failed', `failed to reach Rivet endpoint ${opts.origin}: ${err instanceof Error ? err.message : String(err)}`),
    }
  }
  if (!dcRes.ok) {
    return {
      ok: false,
      diagnostic: makeDiag('rivet_connect_failed', `failed to reach Rivet endpoint ${opts.origin}: HTTP ${dcRes.status}`),
    }
  }
  const listed = (await dcRes.json()) as { datacenters?: { name: string }[] }
  const dcNames = listed.datacenters?.map((dc) => dc.name) ?? ['default']
  const existingHeaders = (opts.serverless.headers as Record<string, string> | undefined) ?? {}
  const serverlessPayload = {
    ...opts.serverless,
    headers: {
      ...(opts.token ? { 'x-rivet-token': opts.token } : {}),
      ...existingHeaders,
    },
  }
  const putRes = await fetch(`${opts.origin}/runner-configs/default?namespace=${encodeURIComponent(opts.namespace)}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ datacenters: Object.fromEntries(dcNames.map((dc) => [dc, { serverless: serverlessPayload }])) }),
  })
  if (!putRes.ok) {
    return {
      ok: false,
      diagnostic: makeDiag('runner_registration_failed', `runner registration failed: HTTP ${putRes.status} ${await putRes.text()}`),
    }
  }
  return { ok: true }
}

export async function runSmokeCheck(opts: {
  runnerUrl: string
  authToken?: string
  authSecret?: string
  users?: ConfiguredUser[]
  hasSessionAuth?: boolean
  manifest?: Manifest
  timeoutMs?: number
}): Promise<{ ok: true; smoke: SmokeResult } | { ok: false; diagnostic: Diagnostic }> {
  const started = Date.now()
  const baseUrl = opts.runnerUrl.replace(/\/$/, '')
  const timeoutMs = opts.timeoutMs ?? Number(process.env.STACK_SMOKE_TIMEOUT_MS ?? 30_000)
  const deadline = started + timeoutMs

  let healthOk = false
  let lastHealthErr = 'no response'
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`)
      if (res.ok) {
        healthOk = true
        break
      }
      lastHealthErr = `HTTP ${res.status}`
    } catch (err) {
      lastHealthErr = err instanceof Error ? err.message : String(err)
    }
    await Bun.sleep(500)
  }
  if (!healthOk) {
    return {
      ok: false,
      diagnostic: makeDiag('smoke_health_failed', `live health check failed for ${baseUrl}/health: ${lastHealthErr}`),
    }
  }

  let assetsOk = false
  try {
    const [pageRes, wasmRes] = await Promise.all([fetch(`${baseUrl}/`), fetch(`${baseUrl}/client.wasm`)])
    const pageType = pageRes.headers.get('content-type') ?? ''
    const wasmType = wasmRes.headers.get('content-type') ?? ''
    assetsOk = pageRes.ok && pageType.includes('text/html') && wasmRes.ok && wasmType.includes('application/wasm')
    if (!assetsOk) {
      return {
        ok: false,
        diagnostic: makeDiag(
          'smoke_assets_failed',
          `live asset check failed (/ status=${pageRes.status} type=${pageType}, /client.wasm status=${wasmRes.status} type=${wasmType})`,
        ),
      }
    }
  } catch (err) {
    return {
      ok: false,
      diagnostic: makeDiag('smoke_assets_failed', `live asset check failed: ${err instanceof Error ? err.message : String(err)}`),
    }
  }

  let wsToken = opts.authToken ?? ''
  let wsCookie = ''
  const plaintextUser = opts.users?.find(
    (u) =>
      u.password &&
      !u.password.startsWith('$argon2') &&
      !u.password.startsWith('$2') &&
      !u.password.startsWith('scrypt$'),
  )
  if (!wsToken && opts.hasSessionAuth && plaintextUser) {
    const firstUser = plaintextUser
    try {
      const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: firstUser.username, password: firstUser.password }),
      })
      if (!loginRes.ok) {
        return {
          ok: false,
          diagnostic: makeDiag('smoke_auth_failed', `smoke login failed on ${baseUrl}/api/auth/login: HTTP ${loginRes.status}`),
        }
      }
      const rawCookie = loginRes.headers.get('set-cookie') ?? ''
      if (rawCookie) wsCookie = rawCookie.split(';')[0]?.trim() ?? ''
      const loginBody = (await loginRes.json()) as { token?: string }
      wsToken = loginBody.token ?? ''
    } catch (err) {
      return {
        ok: false,
        diagnostic: makeDiag('smoke_auth_failed', `smoke login failed: ${err instanceof Error ? err.message : String(err)}`),
      }
    }
  } else if (!wsToken && opts.hasSessionAuth && opts.authSecret) {
    const firstUser = opts.users?.[0]
    const subject = firstUser
      ? { id: firstUser.id ?? firstUser.username, username: firstUser.username, roles: firstUser.roles ?? ['user'] }
      : { id: 'smoke', username: 'smoke', roles: ['dev'], provider: 'smoke' }
    wsToken = signSession(subject, opts.authSecret, 60_000).token
  }

  const wsBase = baseUrl.replace(/^http:\/\//, 'ws://').replace(/^https:\/\//, 'wss://')
  const wsUrl = `${wsBase}/api/sync${wsToken ? `?token=${encodeURIComponent(wsToken)}` : ''}`

  let smokeSub: { id: string; actor: string; key: string; query: string; args: string } | null = null
  const firstActor = opts.manifest?.actors[0]
  const firstQueries = firstActor ? opts.manifest?.queries?.[firstActor] ?? [] : []
  if (firstActor && firstQueries.length > 0) {
    const qName = firstQueries.includes('count') ? 'count' : firstQueries.includes('total') ? 'total' : firstQueries[0]
    const smokeKey = `__deploy_smoke_${Date.now()}`
    smokeSub = { id: `${firstActor}/${smokeKey}/${qName}/`, actor: firstActor, key: smokeKey, query: qName, args: '' }
  }

  const attemptSync = (attemptTimeoutMs: number) =>
    new Promise<{ ok: true } | { ok: false; reason: string }>((resolvePromise) => {
      let settled = false
      const finish = (result: { ok: true } | { ok: false; reason: string }) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try {
          ws.close()
        } catch {}
        resolvePromise(result)
      }
      const timer = setTimeout(() => finish({ ok: false, reason: 'timed out waiting for /api/sync transition' }), attemptTimeoutMs)
      const ws = wsCookie
        ? new (WebSocket as unknown as new (url: string, opts: { headers: Record<string, string> }) => WebSocket)(wsUrl, {
            headers: { cookie: wsCookie },
          })
        : new WebSocket(wsUrl)
      ws.onopen = () => {
        if (!smokeSub) {
          finish({ ok: true })
          return
        }
        ws.send(JSON.stringify({ op: 'modify', add: [smokeSub], remove: [] }))
      }
      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as {
            op?: string
            updates?: Array<{ id?: string; data?: string; error?: string }>
          }
          if (msg.op === 'transition' && Array.isArray(msg.updates) && msg.updates.length > 0) {
            const matched = smokeSub ? msg.updates.find((u) => u.id === smokeSub.id) : msg.updates[0]
            if (matched) {
              if (matched.error && matched.error !== 'invalid_query_args') {
                finish({ ok: false, reason: `query returned error: ${matched.error}` })
              } else {
                finish({ ok: true })
              }
            }
          }
        } catch {}
      }
      ws.onerror = () => finish({ ok: false, reason: 'websocket connection error' })
      ws.onclose = (ev) => {
        if (!settled) finish({ ok: false, reason: `websocket closed before transition (code=${ev.code})` })
      }
    })

  let syncResult: { ok: true } | { ok: false; reason: string } = { ok: false, reason: 'no attempts' }
  for (let attempt = 0; attempt < 3; attempt++) {
    const remainingMs = Math.max(5_000, deadline - Date.now())
    syncResult = await attemptSync(Math.min(remainingMs, 15_000))
    if (syncResult.ok || Date.now() >= deadline) break
    await Bun.sleep(1_000)
  }

  if (!syncResult.ok) {
    return {
      ok: false,
      diagnostic: makeDiag('smoke_sync_failed', `live /api/sync check failed for ${baseUrl}/api/sync: ${syncResult.reason}`),
    }
  }

  return {
    ok: true,
    smoke: {
      url: baseUrl,
      healthOk,
      assetsOk,
      syncOk: true,
      latencyMs: Date.now() - started,
    },
  }
}

function emitResult(result: DeployResult, jsonMode: boolean) {
  if (jsonMode) {
    console.log(JSON.stringify(result))
    return
  }
  if (!result.ok) {
    for (const d of result.diagnostics) {
      console.error(`[${d.source}:${d.code}] ${d.message}`)
    }
    return
  }
  const parts = [
    `${result.dryRun ? 'dry-run deploy ready' : 'deployed'} (target=${result.target}, endpoint=${result.endpoint ?? 'auto'}, namespace=${result.namespace ?? 'auto'})`,
  ]
  if (result.runnerUrl) parts.push(`url:       ${result.runnerUrl}`)
  if (result.image) parts.push(`image:     ${result.image}`)
  if (result.smoke) {
    parts.push(`smoke:     health=${result.smoke.healthOk} assets=${result.smoke.assetsOk} sync=${result.smoke.syncOk} (${result.smoke.latencyMs}ms)`)
  }
  if (result.artifacts) parts.push(`artifacts: ${result.artifacts.join(', ')}`)
  console.log(parts.join('\n'))
}

export async function runDeployPipeline(args: string[], jsonMode: boolean, deps: DeployDeps): Promise<DeployResult> {
  const dryRun = args.includes('--dry-run')
  const allowLocal = args.includes('--allow-local')
  const allowAnonymous = args.includes('--allow-anonymous')
  const noPush = args.includes('--no-push')
  const noBuildImage = args.includes('--no-build-image')
  const skipSmoke = args.includes('--skip-smoke')
  const image = flagValue(args, '--image') ?? process.env.STACK_IMAGE ?? ''
  const diagnostics: Diagnostic[] = []

  const targetRes = resolveDeployTarget(args)
  if (!targetRes.target) {
    const result: DeployResult = { ok: false, stage: 'deploy', dryRun, diagnostics: [targetRes.error!] }
    emitResult(result, jsonMode)
    return result
  }
  const target = targetRes.target

  if (deps.checkProjectSql) {
    const sqlDiags = deps.checkProjectSql()
    if (sqlDiags.length > 0) {
      diagnostics.push(...sqlDiags)
    }
  }

  const checked = await deps.runBloodCheck(false, jsonMode)
  if (!checked.ok) {
    diagnostics.push(...checked.diagnostics)
  }

  const built = await deps.buildWasm(false, false, jsonMode)
  if (!built.ok) {
    diagnostics.push(...built.diagnostics)
  }

  diagnostics.push(...deps.verifyEnvSeparation(true))

  const rawEndpoint = process.env.RIVET_ENDPOINT ?? ''
  const hasRivetCloudProvision =
    (target === 'rivet-managed' && Boolean(process.env.RIVET_CLOUD_TOKEN && process.env.RIVET_CLOUD_PROJECT)) ||
    (target === 'cloudflare' && Boolean(process.env.RIVET_CLOUD_TOKEN))
  let parsedEndpoint: URL | null = null
  if (!rawEndpoint) {
    if (!hasRivetCloudProvision) {
      diagnostics.push(
        makeDiag('missing_rivet_endpoint', 'RIVET_ENDPOINT must be set for deploy (e.g. https://<namespace>:<token>@api.rivet.dev)'),
      )
    }
  } else {
    try {
      parsedEndpoint = new URL(rawEndpoint)
      const isLocal = parsedEndpoint.hostname === '127.0.0.1' || parsedEndpoint.hostname === 'localhost'
      if (isLocal && !allowLocal) {
        diagnostics.push(makeDiag('local_rivet_endpoint', 'RIVET_ENDPOINT points to localhost; pass --allow-local to override'))
      }
      if (decodeURIComponent(parsedEndpoint.password) === 'admin' && !allowLocal) {
        diagnostics.push(
          makeDiag('default_rivet_token', 'RIVET_ENDPOINT uses the default dev token; configure a production Rivet Cloud token'),
        )
      }
    } catch {
      diagnostics.push(makeDiag('invalid_rivet_endpoint', 'RIVET_ENDPOINT is not a valid URL'))
    }
  }

  let runnerUrl = process.env.STACK_RUNNER_URL ?? ''
  const runnerUrlOptional = target === 'railway' || target === 'rivet-managed' || target === 'cloudflare'
  if (!runnerUrl) {
    if (!runnerUrlOptional) {
      diagnostics.push(
        makeDiag('missing_runner_url', 'STACK_RUNNER_URL must be set to the public URL of your host (e.g. https://app.example.com)'),
      )
    }
  } else if (!runnerUrl.startsWith('https://') && !allowLocal) {
    diagnostics.push(
      makeDiag('insecure_runner_url', 'STACK_RUNNER_URL must use https:// in production (pass --allow-local to override)'),
    )
  }

  const rawSmokeUrl = process.env.STACK_SMOKE_URL ?? ''
  if (rawSmokeUrl && !skipSmoke) {
    try {
      new URL(rawSmokeUrl)
    } catch {
      diagnostics.push(makeDiag('invalid_smoke_url', 'STACK_SMOKE_URL is not a valid URL'))
    }
    if (!rawSmokeUrl.startsWith('https://') && !allowLocal) {
      diagnostics.push(
        makeDiag('insecure_smoke_url', 'STACK_SMOKE_URL must use https:// in production (pass --allow-local to override)'),
      )
    }
  }

  if (target === 'docker' && !image) {
    diagnostics.push(makeDiag('missing_image', 'STACK_IMAGE or --image <repo:tag> is required for --target docker'))
  }

  if ((target === 'cloudflare' || (target === 'docker' && !noBuildImage)) && !allowLocal) {
    const deployProjectRoot = deps.projectRoot ?? root
    if (isExternalProject(deployProjectRoot)) {
      const localSpec = findOutOfContextBloodStackSpec(deployProjectRoot)
      if (localSpec) {
        diagnostics.push(
          makeDiag(
            'local_blood_stack_dependency',
            `package.json depends on local blood-stack "${localSpec}" outside the container build context; switch to a published version or pass --allow-local for local dry-runs`,
          ),
        )
      }
    }
  }

  if (target === 'cloudflare') {
    const cfProjectRoot = deps.projectRoot ?? root
    const relProject = relative(root, cfProjectRoot).replaceAll('\\', '/')
    if (relProject.startsWith('..') && !existsSync(join(cfProjectRoot, 'package.json'))) {
      diagnostics.push(
        makeDiag(
          'external_project_dir',
          `--dir "${cfProjectRoot}" is outside the blood-stack checkout "${root}" and has no package.json; add a package.json depending on blood-stack to deploy standalone`,
        ),
      )
    }
    if (!process.env.CLOUDFLARE_API_TOKEN) {
      diagnostics.push(makeDiag('missing_cloudflare_token', 'CLOUDFLARE_API_TOKEN is required for --target cloudflare'))
    }
    if (!process.env.CLOUDFLARE_ACCOUNT_ID) {
      diagnostics.push(makeDiag('missing_cloudflare_account', 'CLOUDFLARE_ACCOUNT_ID is required for --target cloudflare'))
    }
  }

  if (target === 'railway') {
    if (!process.env.RAILWAY_API_TOKEN && !process.env.RAILWAY_PROJECT_TOKEN) {
      diagnostics.push(makeDiag('missing_railway_token', 'RAILWAY_API_TOKEN or RAILWAY_PROJECT_TOKEN is required for --target railway'))
    }
    if (!process.env.RAILWAY_PROJECT_ID) {
      diagnostics.push(makeDiag('missing_railway_project', 'RAILWAY_PROJECT_ID is required for --target railway'))
    }
    if (!image && !process.env.RAILWAY_SERVICE_ID) {
      diagnostics.push(
        makeDiag('missing_railway_source', 'set STACK_IMAGE/--image or an existing RAILWAY_SERVICE_ID for --target railway'),
      )
    }
  }

  if (target === 'rivet-managed') {
    if (!process.env.RIVET_CLOUD_TOKEN) {
      diagnostics.push(makeDiag('missing_rivet_cloud_token', 'RIVET_CLOUD_TOKEN is required for --target rivet-managed'))
    }
    if (!process.env.RIVET_CLOUD_PROJECT) {
      diagnostics.push(makeDiag('missing_rivet_cloud_project', 'RIVET_CLOUD_PROJECT is required for --target rivet-managed'))
    }
    if (!image) {
      diagnostics.push(makeDiag('missing_image', 'STACK_IMAGE or --image <repo:tag> is required for --target rivet-managed'))
    }
  }

  const deploySecrets = loadDeploySecrets()
  const effectiveEnv = (key: string) => process.env[key] || deploySecrets[key] || ''
  const effectiveToken = effectiveEnv('STACK_AUTH_TOKEN')
  const effectiveSecret = effectiveEnv('STACK_AUTH_SECRET')
  const effectiveUsersRaw = effectiveEnv('STACK_USERS')
  const configuredUsers = parseUsers(effectiveUsersRaw)
  const hasSessionAuth = Boolean(effectiveSecret) && configuredUsers.length > 0
  const hasOAuthAuth = Boolean(effectiveSecret) && hasConfiguredOAuth(effectiveEnv)
  const hasAuth = Boolean(effectiveToken) || hasSessionAuth || hasOAuthAuth
  if (!hasAuth && !allowAnonymous) {
    diagnostics.push(
      makeDiag(
        'missing_auth_config',
        'configure STACK_AUTH_TOKEN, STACK_AUTH_SECRET with STACK_USERS, or STACK_AUTH_SECRET with an OAuth/OIDC provider before deploying, or pass --allow-anonymous',
      ),
    )
  }

  if (diagnostics.length > 0) {
    const result: DeployResult = { ok: false, stage: 'deploy', dryRun, target, diagnostics }
    emitResult(result, jsonMode)
    return result
  }

  const projectRoot = deps.projectRoot ?? root
  const manifest = JSON.parse(readFileSync(join(projectRoot, 'gen/manifest.json'), 'utf8')) as Manifest
  let namespace = parsedEndpoint ? decodeURIComponent(parsedEndpoint.username) || 'default' : process.env.RIVET_CLOUD_NAMESPACE ?? 'blood-stack'
  let token = parsedEndpoint ? decodeURIComponent(parsedEndpoint.password) : ''
  let origin = parsedEndpoint ? parsedEndpoint.origin : process.env.RIVET_ACTOR_API_URL ?? 'https://api.rivet.dev'
  const maxConcurrent = Number(process.env.STACK_MAX_CONCURRENT_ACTORS ?? 100)
  const minRunners = Number(process.env.STACK_MIN_RUNNERS ?? 1)
  const maxRunners = Number(process.env.STACK_MAX_RUNNERS ?? 10)
  const runnerHeaders = process.env.STACK_RUNNER_HEADERS
    ? (JSON.parse(process.env.STACK_RUNNER_HEADERS) as Record<string, string>)
    : {}

  const makeServerless = (url: string) => ({
    url: url ? `${url.replace(/\/$/, '')}/api/rivet` : '',
    headers: runnerHeaders,
    request_lifespan: 900,
    drain_grace_period: 60,
    max_concurrent_actors: maxConcurrent,
    slots_per_runner: maxConcurrent,
    min_runners: minRunners,
    max_runners: maxRunners,
    runners_margin: 0,
  })

  const deployDir = join(projectRoot, 'gen/deploy')
  mkdirSync(deployDir, { recursive: true })
  const serverHash = new Bun.CryptoHasher('sha256').update(readFileSync(join(projectRoot, 'gen/server.wasm'))).digest('hex')
  const clientHash = new Bun.CryptoHasher('sha256').update(readFileSync(join(projectRoot, 'gen/client.wasm'))).digest('hex')
  const releaseHasher = new Bun.CryptoHasher('sha256')
  releaseHasher.update(serverHash)
  releaseHasher.update(clientHash)
  for (const dir of ['host', 'web']) {
    const absDir = join(root, dir)
    if (!existsSync(absDir)) continue
    for (const entry of readdirSync(absDir).sort()) {
      const full = join(absDir, entry)
      if (!statSync(full).isFile()) continue
      releaseHasher.update(entry)
      releaseHasher.update(readFileSync(full))
    }
  }
  const releaseHash = releaseHasher.digest('hex').slice(0, 12)
  const cfWorkerName = target === 'cloudflare' ? deriveCloudflareWorkerName(args, projectRoot) : ''

  const writeArtifacts = () => {
    const serverless = makeServerless(runnerUrl)
    const runnerConfig = {
      namespace,
      endpoint: origin,
      actors: manifest.actors,
      serverless,
    }
    writeFileSync(join(deployDir, 'rivet-runner.json'), JSON.stringify(runnerConfig, null, 2))
    writeFileSync(join(deployDir, 'Dockerfile'), generateDockerfile(projectRoot))
    if (target === 'cloudflare') {
      writeFileSync(join(deployDir, 'worker.ts'), generateCloudflareWorker(releaseHash))
      writeFileSync(
        join(deployDir, 'wrangler.jsonc'),
        generateWranglerConfig({
          workerName: cfWorkerName,
          accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
          projectRoot,
        }),
      )
    }
    const deployManifest = {
      target,
      ...(image ? { image } : {}),
      ...(cfWorkerName ? { workerName: cfWorkerName } : {}),
      endpoint: origin,
      namespace,
      runnerUrl: serverless.url,
      actors: manifest.actors,
      routePatterns: manifest.routePatterns,
      migrations: manifest.migrations,
      checksums: {
        'gen/server.wasm': serverHash,
        'gen/client.wasm': clientHash,
      },
    }
    writeFileSync(join(deployDir, 'deploy.json'), JSON.stringify(deployManifest, null, 2))
  }

  writeArtifacts()
  const artifacts = [
    'gen/deploy/rivet-runner.json',
    'gen/deploy/Dockerfile',
    ...(target === 'cloudflare' ? ['gen/deploy/worker.ts', 'gen/deploy/wrangler.jsonc'] : []),
    'gen/deploy/deploy.json',
  ]

  const runtimeEnv: Record<string, string> = {}
  for (const key of manifest.envKeys ?? []) {
    const val = effectiveEnv(key)
    if (val) runtimeEnv[key] = val
  }
  const hasS3Bucket = Boolean(effectiveEnv('STACK_S3_BUCKET') || effectiveEnv('S3_BUCKET'))
  const storageEnvKeys = hasS3Bucket ? STORAGE_ENV_KEYS : ['STACK_STORAGE_DIR']
  for (const key of storageEnvKeys) {
    const val = effectiveEnv(key)
    if (val) runtimeEnv[key] = val
  }
  if (rawEndpoint) runtimeEnv.RIVET_ENDPOINT = rawEndpoint
  if (effectiveToken) runtimeEnv.STACK_AUTH_TOKEN = effectiveToken
  if (effectiveSecret) runtimeEnv.STACK_AUTH_SECRET = effectiveSecret
  if (effectiveUsersRaw) runtimeEnv.STACK_USERS = effectiveUsersRaw
  for (const key of OAUTH_ENV_KEYS) {
    const val = effectiveEnv(key)
    if (val) runtimeEnv[key] = val
  }

  let smoke: SmokeResult | undefined

  let adminToken = ''
  if (!dryRun) {
    const shouldBuildDocker = Boolean(image) && !noBuildImage && (target === 'docker' || target === 'railway' || target === 'rivet-managed')
    const shouldPushDocker = Boolean(image) && !noPush && (shouldBuildDocker || target === 'docker')
    if (shouldBuildDocker || shouldPushDocker) {
      const dockerRes = await buildAndPushDockerImage(image, { build: shouldBuildDocker, push: shouldPushDocker, quiet: jsonMode, projectRoot })
      if (!dockerRes.ok) {
        const result: DeployResult = {
          ok: false,
          stage: 'deploy',
          dryRun,
          target,
          endpoint: origin,
          namespace,
          image,
          artifacts,
          diagnostics: [dockerRes.diagnostic!],
        }
        emitResult(result, jsonMode)
        return result
      }
    }

    if (target === 'cloudflare') {
      let effectiveRivetEndpoint = rawEndpoint
      if (!effectiveRivetEndpoint && process.env.RIVET_CLOUD_TOKEN) {
        const provisioned = await ensureRivetCloudEndpoint({
          cloudToken: process.env.RIVET_CLOUD_TOKEN,
          project: process.env.RIVET_CLOUD_PROJECT ?? 'default',
          org: process.env.RIVET_CLOUD_ORG ?? null,
          displayName: process.env.RIVET_CLOUD_NAMESPACE ?? cfWorkerName,
          existingEndpoint: '',
        })
        if (!provisioned.ok) {
          const result: DeployResult = {
            ok: false,
            stage: 'deploy',
            dryRun,
            target,
            endpoint: origin,
            namespace,
            artifacts,
            diagnostics: [provisioned.diagnostic],
          }
          emitResult(result, jsonMode)
          return result
        }
        effectiveRivetEndpoint = provisioned.endpoint
        origin = provisioned.origin
        namespace = provisioned.namespace
        token = provisioned.token
        adminToken = provisioned.accessToken
      }
      const cfRes = await deployToCloudflare({
        apiToken: process.env.CLOUDFLARE_API_TOKEN!,
        accountId: process.env.CLOUDFLARE_ACCOUNT_ID!,
        workerName: cfWorkerName,
        wranglerConfigPath: join(deployDir, 'wrangler.jsonc'),
        runnerUrl,
        rivetEndpoint: effectiveRivetEndpoint,
        runtimeEnv,
        quiet: jsonMode,
      })
      if (!cfRes.ok) {
        const result: DeployResult = {
          ok: false,
          stage: 'deploy',
          dryRun,
          target,
          endpoint: origin,
          namespace,
          artifacts,
          diagnostics: [cfRes.diagnostic],
        }
        emitResult(result, jsonMode)
        return result
      }
      runnerUrl = cfRes.runnerUrl
      writeArtifacts()
    }

    if (target === 'railway') {
      const useProjectHeader = Boolean(process.env.RAILWAY_PROJECT_TOKEN && !process.env.RAILWAY_API_TOKEN)
      const railToken = process.env.RAILWAY_API_TOKEN || process.env.RAILWAY_PROJECT_TOKEN || ''
      const railRes = await deployToRailway({
        token: railToken,
        useProjectHeader,
        projectId: process.env.RAILWAY_PROJECT_ID ?? '',
        environmentId: process.env.RAILWAY_ENVIRONMENT_ID ?? '',
        serviceId: process.env.RAILWAY_SERVICE_ID ?? '',
        serviceName: process.env.RAILWAY_SERVICE_NAME ?? 'blood-stack',
        image,
        runnerUrl,
        runtimeEnv,
      })
      if (!railRes.ok) {
        const result: DeployResult = {
          ok: false,
          stage: 'deploy',
          dryRun,
          target,
          endpoint: origin,
          namespace,
          ...(image ? { image } : {}),
          artifacts,
          diagnostics: [railRes.diagnostic],
        }
        emitResult(result, jsonMode)
        return result
      }
      runnerUrl = railRes.runnerUrl
      writeArtifacts()
    }

    if (target === 'rivet-managed') {
      const managedRes = await deployToRivetManaged({
        cloudToken: process.env.RIVET_CLOUD_TOKEN!,
        project: process.env.RIVET_CLOUD_PROJECT!,
        org: process.env.RIVET_CLOUD_ORG ?? null,
        displayName: process.env.RIVET_CLOUD_NAMESPACE ?? 'blood-stack',
        image,
        existingEndpoint: rawEndpoint,
        runnerUrl,
        runtimeEnv,
      })
      if (!managedRes.ok) {
        const result: DeployResult = {
          ok: false,
          stage: 'deploy',
          dryRun,
          target,
          endpoint: origin,
          namespace,
          image,
          artifacts,
          diagnostics: [managedRes.diagnostic],
        }
        emitResult(result, jsonMode)
        return result
      }
      origin = managedRes.origin
      namespace = managedRes.namespace
      token = managedRes.token
      writeArtifacts()
    }

    if (target !== 'docker' && runnerUrl && (token || adminToken)) {
      const regRes = await registerRivetRunner({
        origin,
        namespace,
        token,
        adminToken,
        serverless: makeServerless(runnerUrl),
      })
      if (!regRes.ok) {
        const result: DeployResult = {
          ok: false,
          stage: 'deploy',
          dryRun,
          target,
          endpoint: origin,
          namespace,
          runnerUrl,
          ...(image ? { image } : {}),
          artifacts,
          diagnostics: [regRes.diagnostic],
        }
        emitResult(result, jsonMode)
        return result
      }
    }

    const smokeUrl = rawSmokeUrl || (target === 'docker' ? '' : runnerUrl)
    if (smokeUrl && !skipSmoke) {
      const smokeRes = await runSmokeCheck({
        runnerUrl: smokeUrl,
        authToken: effectiveToken,
        authSecret: effectiveSecret,
        users: configuredUsers,
        hasSessionAuth,
        manifest,
        ...(target === 'cloudflare' && !process.env.STACK_SMOKE_TIMEOUT_MS ? { timeoutMs: 90_000 } : {}),
      })
      if (!smokeRes.ok) {
        const result: DeployResult = {
          ok: false,
          stage: 'deploy',
          dryRun,
          target,
          endpoint: origin,
          namespace,
          runnerUrl,
          ...(image ? { image } : {}),
          artifacts,
          diagnostics: [smokeRes.diagnostic],
        }
        emitResult(result, jsonMode)
        return result
      }
      smoke = smokeRes.smoke
    }
  }

  const result: DeployResult = {
    ok: true,
    stage: 'deploy',
    dryRun,
    target,
    endpoint: origin,
    namespace,
    ...(runnerUrl ? { runnerUrl } : {}),
    ...(image ? { image } : {}),
    artifacts,
    ...(smoke ? { smoke } : {}),
    diagnostics: [],
  }
  emitResult(result, jsonMode)
  return result
}
