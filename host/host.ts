import { createHmac, randomBytes } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { join, resolve } from 'node:path'
import { actor, setup, UserError } from 'rivetkit'
import { createClient } from 'rivetkit/client'
import { db } from 'rivetkit/db'
import { loadWasm } from '../web/abi.js'
import {
  authenticateUser,
  buildOAuthAuthorizeUrl,
  createPkcePair,
  exchangeOAuthCodeForUser,
  loadConfiguredUsers,
  loadOAuthProviders,
  safeEqual,
  sanitizeReturnTo,
  signOAuthState,
  signSession as signSessionToken,
  verifyOAuthState,
  verifySession as verifySessionToken,
  type SessionClaims,
  type SessionSubject,
} from './auth'
import {
  extractReadAccess,
  extractWriteEffects,
  isQueryAffectedByWrites,
  type ReadAccess,
  type WriteEffect,
} from './invalidation'
import { DashboardTracker, sanitizeScheduledJobRows, validateReadOnlySql } from './dashboard'
import { PresenceHub, type PresenceSocketIdentity } from './presence'

const frameworkRoot = resolve(import.meta.dir, '..')

function resolveHostProjectRoot(): string {
  const envDir = process.env.STACK_PROJECT_DIR
  if (envDir) {
    const fromCwd = resolve(process.cwd(), envDir)
    if (existsSync(fromCwd)) return fromCwd
    return resolve(frameworkRoot, envDir)
  }
  const cwd = process.cwd()
  if (existsSync(join(cwd, 'gen/manifest.json'))) return cwd
  return frameworkRoot
}

const root = resolveHostProjectRoot()
const manifest = JSON.parse(readFileSync(join(root, 'gen/manifest.json'), 'utf8')) as {
  actors: string[]
  routes: string[]
  routePatterns?: string[]
  envKeys: string[]
  queries?: Record<string, string[]>
  queryMeta?: Record<string, Record<string, { readsState: boolean }>>
  schema?: {
    tables?: Record<string, string[]>
    ftsTables?: Record<string, { columns: string[]; contentTable: string }>
  }
  actions?: Record<string, string[]>
  hasCrons?: boolean
}
const ftsContentMap: Record<string, string> = Object.fromEntries(
  Object.entries(manifest.schema?.ftsTables ?? {})
    .filter(([, meta]) => Boolean(meta.contentTable))
    .map(([ftsName, meta]) => [ftsName.toLowerCase(), meta.contentTable.toLowerCase()]),
)
const reduce = await loadWasm(readFileSync(join(root, 'gen/server.wasm')), 'stack_server')

function loadSecretStore(): Record<string, string> {
  const out: Record<string, string> = {}
  const secretsDir = process.env.STACK_SECRETS_DIR
  if (secretsDir && existsSync(secretsDir)) {
    for (const file of readdirSync(secretsDir)) {
      if (!/^[A-Z0-9_]+$/.test(file)) continue
      try {
        out[file] = readFileSync(join(secretsDir, file), 'utf8').trim()
      } catch {
        continue
      }
    }
  }
  const secretsFile = process.env.STACK_SECRETS_FILE
  if (secretsFile && existsSync(secretsFile)) {
    const raw = readFileSync(secretsFile, 'utf8').trim()
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as Record<string, unknown>
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string') out[k] = v
      }
    } else {
      for (const line of raw.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith('#')) continue
        const eq = trimmed.indexOf('=')
        if (eq > 0) {
          const k = trimmed.slice(0, eq).trim()
          const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
          out[k] = v
        }
      }
    }
  }
  return out
}

const secretStore = loadSecretStore()
const resolvedEnv = Object.fromEntries(
  manifest.envKeys.map((key) => [key, process.env[key] ?? secretStore[key] ?? '']),
)

const isProd = process.env.STACK_PROD === '1' || process.env.NODE_ENV === 'production'
const dashboardEnabled = process.env.STACK_DASHBOARD === '0' ? false : !isProd || process.env.STACK_DASHBOARD === '1'
const dashboard = new DashboardTracker()
const getHostEnv = (key: string) => process.env[key] ?? secretStore[key] ?? ''
const configuredUsers = loadConfiguredUsers(resolvedEnv.STACK_USERS)
const oauthProviders = loadOAuthProviders(getHostEnv)
const oauthDefaultRoles = (getHostEnv('STACK_OAUTH_DEFAULT_ROLES') || 'user')
  .split(',')
  .map((r) => r.trim())
  .filter(Boolean)
const sessionSecret =
  resolvedEnv.STACK_AUTH_SECRET ||
  ((configuredUsers.length > 0 || oauthProviders.size > 0) && !isProd ? randomBytes(32).toString('hex') : '')
if (!resolvedEnv.STACK_AUTH_SECRET && sessionSecret) {
  resolvedEnv.STACK_AUTH_SECRET = sessionSecret
}
const env = JSON.stringify(resolvedEnv)
const SESSION_TTL_MS = Number(process.env.STACK_SESSION_TTL_MS ?? 24 * 60 * 60 * 1000)
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000
const revokedSessions = new Map<string, number>()
const LOGIN_MAX_ATTEMPTS = Number(process.env.STACK_LOGIN_MAX_ATTEMPTS ?? 5)
const LOGIN_WINDOW_MS = Number(process.env.STACK_LOGIN_WINDOW_MS ?? 60_000)
const failedLogins = new Map<string, { count: number; resetAt: number }>()

function pruneFailedLogins(now: number) {
  for (const [k, v] of failedLogins) {
    if (now >= v.resetAt) failedLogins.delete(k)
  }
  while (failedLogins.size >= 1000) {
    const oldest = failedLogins.keys().next().value
    if (oldest === undefined) break
    failedLogins.delete(oldest)
  }
}

function isLoginRateLimited(key: string): boolean {
  const entry = failedLogins.get(key)
  if (!entry) return false
  if (Date.now() >= entry.resetAt) {
    failedLogins.delete(key)
    return false
  }
  return entry.count >= LOGIN_MAX_ATTEMPTS
}

function recordFailedLogin(key: string) {
  const now = Date.now()
  pruneFailedLogins(now)
  const entry = failedLogins.get(key)
  if (!entry || now >= entry.resetAt) {
    failedLogins.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS })
  } else {
    entry.count += 1
  }
}

function signSession(subject: SessionSubject): { token: string; claims: SessionClaims } {
  return signSessionToken(subject, sessionSecret, SESSION_TTL_MS)
}

function verifySession(credential: string): SessionClaims | null {
  return verifySessionToken(credential, sessionSecret, revokedSessions, configuredUsers)
}

function parseCookie(header: string | null, name: string): string {
  if (!header) return ''
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim())
  }
  return ''
}

function extractCredential(request: Request, url: URL): string {
  const bearer = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? ''
  if (bearer) return bearer
  const cookie = parseCookie(request.headers.get('cookie'), 'stack_session')
  if (cookie) return cookie
  return url.searchParams.get('token') ?? ''
}

function sessionCookieHeader(value: string, maxAgeSeconds: number): string {
  const secure = isProd ? '; Secure' : ''
  return `stack_session=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}${secure}`
}

function oauthStateCookieHeader(value: string, maxAgeSeconds: number): string {
  const secure = isProd ? '; Secure' : ''
  return `stack_oauth_state=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/api/auth/oauth; Max-Age=${maxAgeSeconds}${secure}`
}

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
const hostname = process.env.STACK_HOST ?? (isProd ? '0.0.0.0' : '127.0.0.1')
const runnerPort = Number(process.env.STACK_RUNNER_PORT ?? 6421)
const endpoint = new URL(process.env.RIVET_ENDPOINT ?? 'http://default:admin@127.0.0.1:6420')
const namespace = decodeURIComponent(endpoint.username) || 'default'
const token = decodeURIComponent(endpoint.password)
const engine = endpoint.origin
const allowedOrigins = (process.env.STACK_ALLOWED_ORIGINS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
if (process.env.STACK_RUNNER_URL) {
  try {
    const runnerOrigin = new URL(process.env.STACK_RUNNER_URL).origin
    if (!allowedOrigins.includes(runnerOrigin)) allowedOrigins.push(runnerOrigin)
  } catch {}
}

if (isProd && token === 'admin' && process.env.STACK_DEV !== '1') {
  throw new Error('refusing to start in production mode with default dev Rivet token')
}

type Sql = { sql: string; params: string[] }
type ActorCall = { actor: string; key: string; action: string; query_name?: string; query_args?: string }
type CallResult = { ok: boolean; state: string; error: string }
type ScheduledJob = { delay_ms: number; actor: string; key: string; action: string }
type CronJob = { name: string; interval_ms: number; actor: string; key: string; action: string }
type HttpHeader = { name: string; value: string }
type HttpRequest = { method: string; url: string; headers?: HttpHeader[]; body?: string }
type HttpResponse = { ok: boolean; status: number; body: string; headers: HttpHeader[]; error: string }
type StorageOp = { op: string; id?: string; content_type?: string; data?: string }
type StorageResult = {
  ok: boolean
  found: boolean
  id: string
  url: string
  content_type: string
  data_base64: string
  size: number
  error: string
}
type Reduced = {
  ok: boolean
  error: string
  state: string
  writes: Sql[]
  pending_query: Sql | null
  pending_call: ActorCall | null
  diagnostic: Diagnostic | null
  scheduled?: ScheduledJob[]
  pending_http?: HttpRequest | null
  pending_storage?: StorageOp | null
}

const MAX_EFFECT_STEPS = 32
const MAX_CALL_DEPTH = 8
const HTTP_ACTION_TIMEOUT_MS = Number(process.env.STACK_HTTP_TIMEOUT_MS ?? 15_000)
const STORAGE_MAX_BYTES = Number(process.env.STACK_STORAGE_MAX_BYTES ?? 10 * 1024 * 1024)
const STORAGE_PUBLIC_URL = (process.env.STACK_STORAGE_PUBLIC_URL ?? '').replace(/\/+$/, '')

type StoredBlobMeta = { id: string; contentType: string; size: number; createdAt: number; owner?: string }

interface StorageBackend {
  mode: 'local' | 's3'
  put(contentType: string, bytes: Uint8Array, owner?: string): Promise<{ id: string; url: string; contentType: string; size: number }>
  get(id: string): Promise<{ bytes: Uint8Array; contentType: string; size: number } | null>
  getMeta(id: string): Promise<StoredBlobMeta | null>
  getUrl(id: string): Promise<{ url: string; contentType: string; size: number } | null>
  delete(id: string): Promise<boolean>
}

function isValidBlobId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{8,128}$/.test(id)
}

function blobPublicUrl(id: string): string {
  return STORAGE_PUBLIC_URL ? `${STORAGE_PUBLIC_URL}/${id}` : `/api/storage/${id}`
}

function createLocalStorageBackend(dir: string): StorageBackend {
  mkdirSync(dir, { recursive: true })
  const dataPath = (id: string) => join(dir, `${id}.bin`)
  const metaPath = (id: string) => join(dir, `${id}.meta.json`)
  return {
    mode: 'local',
    async put(contentType: string, bytes: Uint8Array, owner = '') {
      if (bytes.byteLength > STORAGE_MAX_BYTES) {
        throw new Error(`blob exceeds max size of ${STORAGE_MAX_BYTES} bytes`)
      }
      const id = randomBytes(16).toString('hex')
      const ct = contentType || 'application/octet-stream'
      const meta: StoredBlobMeta = { id, contentType: ct, size: bytes.byteLength, createdAt: Date.now(), owner }
      mkdirSync(dir, { recursive: true })
      writeFileSync(dataPath(id), bytes)
      writeFileSync(metaPath(id), JSON.stringify(meta))
      return { id, url: blobPublicUrl(id), contentType: ct, size: bytes.byteLength }
    },
    async get(id: string) {
      if (!isValidBlobId(id)) return null
      const dp = dataPath(id)
      const mp = metaPath(id)
      if (!existsSync(dp) || !existsSync(mp)) return null
      const meta = JSON.parse(readFileSync(mp, 'utf8')) as StoredBlobMeta
      const bytes = new Uint8Array(readFileSync(dp))
      return { bytes, contentType: meta.contentType || 'application/octet-stream', size: bytes.byteLength }
    },
    async getMeta(id: string) {
      if (!isValidBlobId(id)) return null
      const mp = metaPath(id)
      if (!existsSync(mp)) return null
      return JSON.parse(readFileSync(mp, 'utf8')) as StoredBlobMeta
    },
    async getUrl(id: string) {
      if (!isValidBlobId(id)) return null
      const mp = metaPath(id)
      if (!existsSync(mp)) return null
      const meta = JSON.parse(readFileSync(mp, 'utf8')) as StoredBlobMeta
      return { url: blobPublicUrl(id), contentType: meta.contentType || 'application/octet-stream', size: meta.size }
    },
    async delete(id: string) {
      if (!isValidBlobId(id)) return false
      const dp = dataPath(id)
      const mp = metaPath(id)
      const existed = existsSync(dp) || existsSync(mp)
      if (existsSync(dp)) rmSync(dp, { force: true })
      if (existsSync(mp)) rmSync(mp, { force: true })
      return existed
    },
  }
}

function createS3StorageBackend(): StorageBackend {
  const bucket = process.env.STACK_S3_BUCKET ?? process.env.S3_BUCKET ?? ''
  const endpointUrl = process.env.STACK_S3_ENDPOINT ?? process.env.S3_ENDPOINT
  const region = process.env.STACK_S3_REGION ?? process.env.AWS_REGION ?? 'auto'
  const accessKeyId = process.env.STACK_S3_ACCESS_KEY_ID ?? process.env.S3_ACCESS_KEY_ID ?? process.env.AWS_ACCESS_KEY_ID
  const secretAccessKey =
    process.env.STACK_S3_SECRET_ACCESS_KEY ?? process.env.S3_SECRET_ACCESS_KEY ?? process.env.AWS_SECRET_ACCESS_KEY
  const prefix = (process.env.STACK_S3_PREFIX ?? 'blobs').replace(/^\/+|\/+$/g, '')
  const s3 = new Bun.S3Client({
    bucket,
    endpoint: endpointUrl,
    region,
    accessKeyId,
    secretAccessKey,
  })
  const objectKey = (id: string) => (prefix ? `${prefix}/${id}` : id)
  const metaKey = (id: string) => (prefix ? `${prefix}/${id}.meta.json` : `${id}.meta.json`)
  return {
    mode: 's3',
    async put(contentType: string, bytes: Uint8Array, owner = '') {
      if (bytes.byteLength > STORAGE_MAX_BYTES) {
        throw new Error(`blob exceeds max size of ${STORAGE_MAX_BYTES} bytes`)
      }
      const id = randomBytes(16).toString('hex')
      const ct = contentType || 'application/octet-stream'
      const meta: StoredBlobMeta = { id, contentType: ct, size: bytes.byteLength, createdAt: Date.now(), owner }
      await s3.file(objectKey(id)).write(bytes, { type: ct })
      await s3.file(metaKey(id)).write(JSON.stringify(meta), { type: 'application/json' })
      return { id, url: blobPublicUrl(id), contentType: ct, size: bytes.byteLength }
    },
    async get(id: string) {
      if (!isValidBlobId(id)) return null
      const file = s3.file(objectKey(id))
      if (!(await file.exists())) return null
      const bytes = new Uint8Array(await file.arrayBuffer())
      let contentType = 'application/octet-stream'
      const mf = s3.file(metaKey(id))
      if (await mf.exists()) {
        const meta = (await mf.json()) as StoredBlobMeta
        if (meta.contentType) contentType = meta.contentType
      }
      return { bytes, contentType, size: bytes.byteLength }
    },
    async getMeta(id: string) {
      if (!isValidBlobId(id)) return null
      const mf = s3.file(metaKey(id))
      if (!(await mf.exists())) return null
      return (await mf.json()) as StoredBlobMeta
    },
    async getUrl(id: string) {
      if (!isValidBlobId(id)) return null
      const file = s3.file(objectKey(id))
      if (!(await file.exists())) return null
      const stat = await file.stat()
      let contentType = 'application/octet-stream'
      const mf = s3.file(metaKey(id))
      if (await mf.exists()) {
        const meta = (await mf.json()) as StoredBlobMeta
        if (meta.contentType) contentType = meta.contentType
      }
      return { url: blobPublicUrl(id), contentType, size: stat.size }
    },
    async delete(id: string) {
      if (!isValidBlobId(id)) return false
      const file = s3.file(objectKey(id))
      const existed = await file.exists()
      if (existed) await file.delete()
      const mf = s3.file(metaKey(id))
      if (await mf.exists()) await mf.delete()
      return existed
    },
  }
}

const storageBackend: StorageBackend =
  process.env.STACK_S3_BUCKET || process.env.S3_BUCKET
    ? createS3StorageBackend()
    : createLocalStorageBackend(process.env.STACK_STORAGE_DIR ?? join(root, '.stack-storage'))

async function executeStorageOp(op: StorageOp, readOnly: boolean): Promise<StorageResult> {
  try {
    if (op.op === 'put_base64' || op.op === 'put_text') {
      if (readOnly) {
        return {
          ok: false,
          found: false,
          id: '',
          url: '',
          content_type: '',
          data_base64: '',
          size: 0,
          error: 'storage write not allowed in read-only query',
        }
      }
      const bytes =
        op.op === 'put_base64'
          ? new Uint8Array(Buffer.from(op.data ?? '', 'base64'))
          : new TextEncoder().encode(op.data ?? '')
      const stored = await storageBackend.put(op.content_type || 'application/octet-stream', bytes)
      return {
        ok: true,
        found: true,
        id: stored.id,
        url: stored.url,
        content_type: stored.contentType,
        data_base64: '',
        size: stored.size,
        error: '',
      }
    }
    if (op.op === 'get') {
      const id = op.id ?? ''
      const blob = await storageBackend.get(id)
      if (!blob) {
        return { ok: true, found: false, id, url: '', content_type: '', data_base64: '', size: 0, error: '' }
      }
      return {
        ok: true,
        found: true,
        id,
        url: blobPublicUrl(id),
        content_type: blob.contentType,
        data_base64: Buffer.from(blob.bytes).toString('base64'),
        size: blob.size,
        error: '',
      }
    }
    if (op.op === 'get_url') {
      const id = op.id ?? ''
      const info = await storageBackend.getUrl(id)
      if (!info) {
        return { ok: true, found: false, id, url: '', content_type: '', data_base64: '', size: 0, error: '' }
      }
      return {
        ok: true,
        found: true,
        id,
        url: info.url,
        content_type: info.contentType,
        data_base64: '',
        size: info.size,
        error: '',
      }
    }
    if (op.op === 'delete') {
      if (readOnly) {
        return {
          ok: false,
          found: false,
          id: op.id ?? '',
          url: '',
          content_type: '',
          data_base64: '',
          size: 0,
          error: 'storage delete not allowed in read-only query',
        }
      }
      const id = op.id ?? ''
      const existed = await storageBackend.delete(id)
      return { ok: true, found: existed, id, url: '', content_type: '', data_base64: '', size: 0, error: '' }
    }
    return {
      ok: false,
      found: false,
      id: '',
      url: '',
      content_type: '',
      data_base64: '',
      size: 0,
      error: `unknown storage op: ${op.op}`,
    }
  } catch (err) {
    return {
      ok: false,
      found: false,
      id: op.id ?? '',
      url: '',
      content_type: '',
      data_base64: '',
      size: 0,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

function isPrivateIp(ip: string): boolean {
  const normalized = ip.toLowerCase().replace(/^::ffff:/, '')
  if (isIP(normalized) === 4) {
    const parts = normalized.split('.').map(Number)
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true
    const [a, b] = parts
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    if (a >= 224) return true
    return false
  }
  if (normalized === '::' || normalized === '::1') return true
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true
  if (normalized.startsWith('fe8') || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb')) {
    return true
  }
  return false
}

async function assertAllowedHttpTarget(parsed: URL): Promise<string | null> {
  if (!isProd || process.env.STACK_ALLOW_PRIVATE_HTTP === '1') return null
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) {
    return `blocked private http target: ${host}`
  }
  if (isIP(host)) {
    return isPrivateIp(host) ? `blocked private http target: ${host}` : null
  }
  try {
    const records = await lookup(host, { all: true })
    if (!records.length || records.some((r) => isPrivateIp(r.address))) {
      return `blocked private http target: ${host}`
    }
    return null
  } catch {
    return `failed to resolve http target: ${host}`
  }
}

async function executeHttpRequest(req: HttpRequest): Promise<HttpResponse> {
  let parsed: URL
  try {
    parsed = new URL(req.url)
  } catch {
    return { ok: false, status: 0, body: '', headers: [], error: `invalid url: ${req.url}` }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, status: 0, body: '', headers: [], error: `unsupported protocol: ${parsed.protocol}` }
  }
  const blocked = await assertAllowedHttpTarget(parsed)
  if (blocked) {
    return { ok: false, status: 0, body: '', headers: [], error: blocked }
  }
  const headers = new Headers()
  for (const h of req.headers ?? []) {
    if (h.name) headers.set(h.name, h.value)
  }
  const method = (req.method || 'GET').toUpperCase()
  const init: RequestInit = {
    method,
    headers,
    redirect: isProd && process.env.STACK_ALLOW_PRIVATE_HTTP !== '1' ? 'manual' : 'follow',
    signal: AbortSignal.timeout(HTTP_ACTION_TIMEOUT_MS),
  }
  if (method !== 'GET' && method !== 'HEAD' && req.body) {
    init.body = req.body
  }
  try {
    let currentUrl = parsed
    let response = await fetch(currentUrl.toString(), init)
    if (init.redirect === 'manual') {
      for (let hops = 0; hops < 5 && response.status >= 300 && response.status < 400; hops++) {
        const location = response.headers.get('location')
        if (!location) break
        currentUrl = new URL(location, currentUrl)
        if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') {
          return { ok: false, status: 0, body: '', headers: [], error: `unsupported redirect protocol: ${currentUrl.protocol}` }
        }
        const redirectBlocked = await assertAllowedHttpTarget(currentUrl)
        if (redirectBlocked) {
          return { ok: false, status: 0, body: '', headers: [], error: redirectBlocked }
        }
        response = await fetch(currentUrl.toString(), { ...init, method: response.status === 307 || response.status === 308 ? method : 'GET', body: response.status === 307 || response.status === 308 ? init.body : undefined })
      }
    }
    const body = await response.text()
    const outHeaders: HttpHeader[] = []
    response.headers.forEach((value, name) => outHeaders.push({ name, value }))
    return {
      ok: response.ok,
      status: response.status,
      body,
      headers: outHeaders,
      error: '',
    }
  } catch (err) {
    return {
      ok: false,
      status: 0,
      body: '',
      headers: [],
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

let client: any = null
const remoteActorKeys = new Set<string>()

function isActorKeyReservedInAnotherDatacenter(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '')
  return /already reserved in the datacenter/i.test(msg)
}

function isActorNotFound(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '')
  return /not found|actor_not_found|does not exist/i.test(msg)
}

async function withActorHandle<T>(name: string, key: string, fn: (handle: any) => Promise<T>): Promise<T> {
  const actorId = `${name}:${key}`
  if (remoteActorKeys.has(actorId)) {
    try {
      return await fn(client[name].get([key]))
    } catch (err) {
      if (!isActorNotFound(err)) throw err
      remoteActorKeys.delete(actorId)
    }
  }
  try {
    return await fn(client[name].getOrCreate([key]))
  } catch (err) {
    if (isActorKeyReservedInAnotherDatacenter(err)) {
      remoteActorKeys.add(actorId)
      return await fn(client[name].get([key]))
    }
    throw err
  }
}

function connectActor(name: string, key: string) {
  const actorId = `${name}:${key}`
  return remoteActorKeys.has(actorId) ? client[name].get([key]).connect() : client[name].getOrCreate([key]).connect()
}

function authorizeCredential(credential: string): Response | null {
  const checkActor = manifest.actors[0]
  if (!checkActor) return null
  const session = verifySession(credential)
  const res = reduce({
    actor: checkActor,
    key: '__auth',
    state: '',
    action: '',
    query_name: '',
    query_args: '',
    action_name: '',
    action_args: '',
    token: credential,
    env,
    query_results: [],
    call_results: [],
    http_results: [],
    storage_results: [],
    session,
  }) as Reduced
  if (!res.ok) {
    const diagnostic = res.diagnostic ?? makeDiag('wasm', res.error, res.error, checkActor, '__auth')
    const status = statuses[res.error] ?? 401
    return errorResponse(status, diagnostic)
  }
  return null
}

function extractReadTables(sql: string): string[] {
  const tables = new Set<string>()
  const re = /\b(?:FROM|JOIN)\s+(?:["`[]?([a-zA-Z_][a-zA-Z0-9_]*)["`\]]?)/gi
  for (const m of sql.matchAll(re)) {
    const tbl = m[1]?.toLowerCase()
    if (tbl) tables.add(tbl)
  }
  if (tables.size === 0 || /\bWITH\b/i.test(sql)) return ['*']
  return [...tables]
}

function extractWriteTables(writes: Sql[]): string[] {
  const tables = new Set<string>()
  for (const write of writes) {
    const sql = write.sql
    let matched = false
    const insertRe = /\b(?:INSERT(?:\s+OR\s+\w+)?|REPLACE)\s+INTO\s+["`[]?([a-zA-Z_][a-zA-Z0-9_]*)["`\]]?/gi
    const updateRe = /\bUPDATE(?:\s+OR\s+\w+)?\s+["`[]?([a-zA-Z_][a-zA-Z0-9_]*)["`\]]?/gi
    const deleteRe = /\bDELETE\s+FROM\s+["`[]?([a-zA-Z_][a-zA-Z0-9_]*)["`\]]?/gi
    for (const re of [insertRe, updateRe, deleteRe]) {
      for (const m of sql.matchAll(re)) {
        const tbl = m[1]?.toLowerCase()
        if (tbl) {
          tables.add(tbl)
          matched = true
        }
      }
    }
    if (!matched) tables.add('*')
  }
  return [...tables]
}

async function loadActorState(c: any): Promise<string> {
  if (c.vars.stateJson !== null) return c.vars.stateJson
  const rows = (await c.db.execute('SELECT json FROM _stack_state WHERE id = 1')) as { json: string }[]
  const loaded = rows?.[0]?.json ?? c.state.json ?? ''
  c.vars.stateJson = loaded
  return loaded
}

const stackActor = (name: string) =>
  actor({
    state: { json: '' },
    db: db({
      onMigrate: async (database) => {
        await database.execute(
          'CREATE TABLE IF NOT EXISTS _stack_migrations (name TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at INTEGER NOT NULL)',
        )
        await database.execute(
          'CREATE TABLE IF NOT EXISTS _stack_state (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL, updated_at INTEGER NOT NULL)',
        )
        await database.execute(
          'CREATE TABLE IF NOT EXISTS _stack_scheduled_jobs (id TEXT PRIMARY KEY, run_at INTEGER NOT NULL, actor TEXT NOT NULL, actor_key TEXT NOT NULL, action TEXT NOT NULL, credential TEXT NOT NULL, status TEXT NOT NULL DEFAULT \'pending\', attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT \'\', created_at INTEGER NOT NULL)',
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
    createVars: () => ({
      queue: Promise.resolve() as Promise<unknown>,
      stateJson: null as string | null,
      queryExecCounts: new Map<string, number>(),
    }),
    onWake: async (c) => {
      const pending = (await c.db.execute(
        "SELECT id, run_at FROM _stack_scheduled_jobs WHERE status = 'pending'",
      )) as { id: string; run_at: number }[]
      const now = Date.now()
      for (const row of pending ?? []) {
        await c.schedule.after(Math.max(0, row.run_at - now), 'runScheduledJob', row.id)
      }
    },
    actions: {
      dispatch: (c, action: string, credential: string, callChain: string[] = []) => {
        const run = c.vars.queue.then(async () => {
          const startedAt = Date.now()
          const actorKey = c.key.join('/')
          dashboard.recordActorKey(name, actorKey)
          const selfId = `${name}:${actorKey}`
          const currentState = await loadActorState(c)
          const session = verifySession(credential)
          const queryResults: string[] = []
          const callResults: CallResult[] = []
          const storageResults: StorageResult[] = []

          for (let step = 0; step < MAX_EFFECT_STEPS; step++) {
            const res = reduce({
              actor: name,
              key: actorKey,
              state: currentState,
              action,
              query_name: '',
              query_args: '',
              action_name: '',
              action_args: '',
              token: credential,
              env,
              query_results: queryResults,
              call_results: callResults,
              http_results: [],
              storage_results: storageResults,
              session,
            }) as Reduced

            if (!res.ok) {
              const diagnostic = res.diagnostic ?? makeDiag('wasm', res.error, res.error, name, actorKey)
              if (action !== '') {
                dashboard.recordMutation({
                  actor: name,
                  key: actorKey,
                  action,
                  ok: false,
                  error: res.error,
                  stateChanged: false,
                  tables: [],
                  durationMs: Date.now() - startedAt,
                })
              }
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

            if (res.pending_storage) {
              storageResults.push(await executeStorageOp(res.pending_storage, false))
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
                if (call.query_name && call.query_name !== '') {
                  const nested = (await withActorHandle(call.actor, call.key, (h) =>
                    h.runQuery(call.query_name, call.query_args ?? '', credential, [...callChain, selfId]),
                  )) as {
                    data: string
                  }
                  callResults.push({ ok: true, state: nested.data, error: '' })
                } else {
                  const targetState = await withActorHandle(call.actor, call.key, (h) =>
                    h.dispatch(call.action, credential, [...callChain, selfId]),
                  )
                  callResults.push({ ok: true, state: targetState, error: '' })
                }
              } catch (err) {
                const errCode = (err as { code?: string }).code ?? 'actor_call_failed'
                callResults.push({ ok: false, state: '', error: errCode })
              }
              continue
            }

            if (action !== '') {
              const scheduled = res.scheduled ?? []
              const scheduledRows: { id: string; delayMs: number }[] = []
              const now = Date.now()
              await c.db.execute('BEGIN')
              try {
                for (const write of res.writes) await c.db.execute(write.sql, ...write.params)
                await c.db.execute(
                  'INSERT INTO _stack_state (id, json, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at',
                  res.state,
                  now,
                )
                for (const job of scheduled) {
                  if (!manifest.actors.includes(job.actor)) {
                    throw new Error(`scheduled job targets unknown actor: ${job.actor}`)
                  }
                  const jobId = randomBytes(16).toString('hex')
                  const delayMs = Math.max(0, Math.floor(job.delay_ms))
                  await c.db.execute(
                    'INSERT INTO _stack_scheduled_jobs (id, run_at, actor, actor_key, action, credential, status, attempts, last_error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)',
                    jobId,
                    now + delayMs,
                    job.actor,
                    job.key,
                    job.action,
                    credential,
                    'pending',
                    '',
                    now,
                  )
                  scheduledRows.push({ id: jobId, delayMs })
                }
                await c.db.execute('COMMIT')
              } catch (err) {
                await c.db.execute('ROLLBACK').catch(() => {})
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
              const stateChanged = res.state !== currentState
              for (const row of scheduledRows) {
                await c.schedule.after(row.delayMs, 'runScheduledJob', row.id)
              }
              c.vars.stateJson = res.state
              c.state.json = res.state
              const writeTables = extractWriteTables(res.writes)
              dashboard.recordMutation({
                actor: name,
                key: actorKey,
                action,
                ok: true,
                error: '',
                stateChanged,
                tables: writeTables,
                durationMs: Date.now() - startedAt,
              })
              c.broadcast('state', res.state)
              c.broadcast('changed', {
                stateChanged,
                tables: writeTables,
                writes: extractWriteEffects(res.writes, manifest.schema?.tables ?? {}),
              })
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
      runScheduledJob: async (c, jobId: string) => {
        const actorKey = c.key.join('/')
        const rows = (await c.db.execute(
          "SELECT id, actor, actor_key, action, credential FROM _stack_scheduled_jobs WHERE id = ? AND status = 'pending'",
          jobId,
        )) as { id: string; actor: string; actor_key: string; action: string; credential: string }[]
        const job = rows?.[0]
        if (!job) return
        await c.db.execute(
          "UPDATE _stack_scheduled_jobs SET status = 'running', attempts = attempts + 1 WHERE id = ?",
          job.id,
        )
        try {
          if (!manifest.actors.includes(job.actor)) {
            throw new Error(`unknown actor: ${job.actor}`)
          }
          await withActorHandle(job.actor, job.actor_key, (h) => h.dispatch(job.action, job.credential, []))
          await c.db.execute("UPDATE _stack_scheduled_jobs SET status = 'completed' WHERE id = ?", job.id)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          await c.db.execute(
            "UPDATE _stack_scheduled_jobs SET status = 'failed', last_error = ? WHERE id = ?",
            msg,
            job.id,
          )
          logDiagnostic(makeDiag('host', 'scheduled_job_failed', msg, name, actorKey))
        }
      },
      runQuery: (c, queryName: string, queryArgs: string, credential: string, callChain: string[] = []) => {
        const run = c.vars.queue.then(async () => {
          const actorKey = c.key.join('/')
          dashboard.recordActorKey(name, actorKey)
          const selfId = `${name}:${actorKey}`
          const currentState = await loadActorState(c)
          const session = verifySession(credential)
          const queryResults: string[] = []
          const callResults: CallResult[] = []
          const storageResults: StorageResult[] = []
          const tablesRead = new Set<string>()
          const reads: ReadAccess[] = []
          const actorsRead = new Set<string>()
          const readsState = manifest.queryMeta?.[name]?.[queryName]?.readsState ?? true
          if (process.env.STACK_INSPECT === '1') {
            const execKey = `${queryName}:${queryArgs}`
            c.vars.queryExecCounts.set(execKey, (c.vars.queryExecCounts.get(execKey) ?? 0) + 1)
          }

          for (let step = 0; step < MAX_EFFECT_STEPS; step++) {
            const res = reduce({
              actor: name,
              key: actorKey,
              state: currentState,
              action: '',
              query_name: queryName,
              query_args: queryArgs,
              action_name: '',
              action_args: '',
              token: credential,
              env,
              query_results: queryResults,
              call_results: callResults,
              http_results: [],
              storage_results: storageResults,
              session,
            }) as Reduced

            if (!res.ok) {
              const diagnostic = res.diagnostic ?? makeDiag('wasm', res.error, res.error, name, actorKey)
              throw new UserError(res.error, { code: res.error, metadata: { diagnostic } })
            }

            if (res.pending_query) {
              for (const tbl of extractReadTables(res.pending_query.sql)) tablesRead.add(tbl)
              for (const access of extractReadAccess(res.pending_query.sql, res.pending_query.params)) {
                reads.push(access)
              }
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

            if (res.pending_storage) {
              storageResults.push(await executeStorageOp(res.pending_storage, true))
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
              actorsRead.add(targetId)
              try {
                if (call.query_name && call.query_name !== '') {
                  const nested = (await withActorHandle(call.actor, call.key, (h) =>
                    h.runQuery(call.query_name, call.query_args ?? '', credential, [...callChain, selfId]),
                  )) as {
                    data: string
                    tables: string[]
                    actors: string[]
                  }
                  for (const dep of nested.actors ?? []) actorsRead.add(dep)
                  callResults.push({ ok: true, state: nested.data, error: '' })
                } else {
                  const targetState = await withActorHandle(call.actor, call.key, (h) =>
                    h.dispatch('', credential, [...callChain, selfId]),
                  )
                  callResults.push({ ok: true, state: targetState, error: '' })
                }
              } catch (err) {
                const errCode = (err as { code?: string }).code ?? 'actor_call_failed'
                callResults.push({ ok: false, state: '', error: errCode })
              }
              continue
            }

            return { data: res.state, tables: [...tablesRead], reads, readsState, actors: [...actorsRead] }
          }

          const diagnostic = makeDiag('host', 'effect_limit_exceeded', `exceeded ${MAX_EFFECT_STEPS} effect steps`, name, actorKey)
          logDiagnostic(diagnostic)
          throw new UserError('effect_limit_exceeded', { code: 'effect_limit_exceeded', metadata: { diagnostic } })
        })
        c.vars.queue = run.catch(() => {})
        return run
      },
      ...(dashboardEnabled && {
        dashboardInspect: async (c: any) => {
          const actorKey = c.key.join('/')
          dashboard.recordActorKey(name, actorKey)
          const stateJson = await loadActorState(c)
          const appliedMigrations = (await c.db.execute(
            'SELECT name, checksum, applied_at FROM _stack_migrations ORDER BY name',
          )) as { name: string; checksum: string; applied_at: number }[]
          const rawTables = (await c.db.execute(
            "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
          )) as { name: string; sql: string }[]
          const tables: { name: string; sql: string; rowCount: number }[] = []
          for (const tbl of rawTables ?? []) {
            if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tbl.name)) continue
            const cntRows = (await c.db.execute(`SELECT COUNT(*) AS count FROM "${tbl.name}"`)) as { count: number }[]
            tables.push({ name: tbl.name, sql: tbl.sql ?? '', rowCount: Number(cntRows?.[0]?.count ?? 0) })
          }
          const scheduledJobs = (await c.db.execute(
            'SELECT id, run_at, actor, actor_key, action, status, attempts, last_error, created_at FROM _stack_scheduled_jobs ORDER BY created_at DESC LIMIT 100',
          )) as Record<string, unknown>[]
          return {
            actor: name,
            key: actorKey,
            stateJson,
            migrations: appliedMigrations ?? [],
            tables,
            scheduledJobs: scheduledJobs ?? [],
          }
        },
        dashboardTableRows: async (c: any, table: string, limit = 100, offset = 0) => {
          if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table)) {
            throw new UserError('invalid table name', { code: 'invalid_request' })
          }
          const existing = (await c.db.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
            table,
          )) as { name: string }[]
          if (!existing || existing.length === 0) {
            throw new UserError(`unknown table: ${table}`, { code: 'not_found' })
          }
          const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)))
          const safeOffset = Math.max(0, Math.floor(Number(offset) || 0))
          const info = (await c.db.execute(`PRAGMA table_info("${table}")`)) as { name: string }[]
          const allCols = (info ?? []).map((col) => col.name).filter((col) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(col))
          const columns = table === '_stack_scheduled_jobs' ? allCols.filter((col) => col !== 'credential') : allCols
          const selectList = columns.length > 0 ? columns.map((col) => `"${col}"`).join(', ') : '*'
          const rows = (await c.db.execute(
            `SELECT ${selectList} FROM "${table}" LIMIT ? OFFSET ?`,
            safeLimit,
            safeOffset,
          )) as Record<string, unknown>[]
          const cntRows = (await c.db.execute(`SELECT COUNT(*) AS count FROM "${table}"`)) as { count: number }[]
          return {
            table,
            columns,
            rows: rows ?? [],
            total: Number(cntRows?.[0]?.count ?? 0),
            limit: safeLimit,
            offset: safeOffset,
          }
        },
        dashboardQuery: async (c: any, sql: string, params: string[] = []) => {
          const validated = validateReadOnlySql(sql, splitSqlStatements)
          if (!validated.ok) {
            throw new UserError(validated.error, { code: 'invalid_request' })
          }
          const startedAt = Date.now()
          try {
            const rawRows = (await c.db.execute(validated.sql, ...(Array.isArray(params) ? params : []))) as Record<
              string,
              unknown
            >[]
            const rows = sanitizeScheduledJobRows(Array.isArray(rawRows) ? rawRows : [])
            const columns = rows.length > 0 && rows[0] && typeof rows[0] === 'object' ? Object.keys(rows[0]) : []
            return {
              columns,
              rows,
              rowCount: rows.length,
              durationMs: Date.now() - startedAt,
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            throw new UserError(msg, { code: 'db_query_failed' })
          }
        },
      }),
      ...(process.env.STACK_INSPECT === '1' && {
        inspectRows: async (c: any, table: string) => {
          if (!/^[a-z_]+$/.test(table)) throw new UserError('invalid table', { code: 'invalid_table' })
          return await c.db.execute(`SELECT * FROM ${table}`)
        },
        inspectQueryCount: (c: any, queryName: string, queryArgs = '') => {
          return c.vars.queryExecCounts.get(`${queryName}:${queryArgs}`) ?? 0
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
  const runnerHeaders = process.env.STACK_RUNNER_HEADERS
    ? (JSON.parse(process.env.STACK_RUNNER_HEADERS) as Record<string, string>)
    : {}
  const maxConcurrent = Number(process.env.STACK_MAX_CONCURRENT_ACTORS ?? 100)
  const minRunners = Number(process.env.STACK_MIN_RUNNERS ?? (isProd ? 1 : 0))
  const maxRunners = Number(process.env.STACK_MAX_RUNNERS ?? (isProd ? 10 : 1))
  const serverless = {
    url: `${process.env.STACK_RUNNER_URL ?? `http://host.docker.internal:${runnerPort}`}/api/rivet`,
    headers: runnerHeaders,
    request_lifespan: 900,
    drain_grace_period: 60,
    max_concurrent_actors: maxConcurrent,
    slots_per_runner: maxConcurrent,
    min_runners: minRunners,
    max_runners: maxRunners,
    runners_margin: 0,
  }
  const response = await fetch(`${engine}/runner-configs/default?namespace=${namespace}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ datacenters: Object.fromEntries(names.map((dc) => [dc, { serverless }])) }),
  })
  if (!response.ok) throw new Error(`runner registration failed: ${response.status} ${await response.text()}`)
}

async function waitForRunner() {
  const url = `http://127.0.0.1:${runnerPort}/api/rivet/metadata`
  const signal = AbortSignal.timeout(30_000)
  while (!signal.aborted) {
    const response = await fetch(url, { signal }).catch(() => null)
    await response?.body?.cancel()
    if (response?.ok) return
    await Bun.sleep(50)
  }
  throw new Error(`Rivet runner did not become ready at ${url}`)
}

registry.listen({ port: runnerPort })
await waitForRunner()
if (process.env.STACK_SKIP_RUNNER_REGISTRATION !== '1') {
  await registerRunner()
}

client = createClient({ endpoint: engine, token, namespace }) as any

const statuses: Record<string, number> = {
  unauthorized: 401,
  invalid_action: 400,
  action_rejected: 400,
  invalid_request: 400,
  invalid_query_args: 400,
  invalid_action_args: 400,
  http_not_allowed: 400,
  db_not_allowed: 400,
  unknown_actor: 404,
  unknown_query: 404,
  unknown_action: 404,
  storage_not_found: 404,
  payload_too_large: 413,
  db_decode_error: 500,
  db_query_failed: 500,
  db_write_failed: 500,
  storage_error: 500,
  actor_call_failed: 502,
  http_fetch_failed: 502,
  effect_limit_exceeded: 500,
}

function errorResponse(status: number, diagnostic: Diagnostic) {
  return Response.json({ error: diagnostic.code, diagnostic }, { status })
}

function errorFromCaught(err: unknown, name: string, key: string) {
  const typed = err as { code?: string; metadata?: { diagnostic?: Diagnostic }; message?: string }
  const code = typed.code ?? ''
  const status = statuses[code] ?? 500
  const diagnostic =
    typed.metadata?.diagnostic ??
    makeDiag('host', statuses[code] ? code : 'internal', typed.message ?? 'internal error', name, key)
  if (!statuses[code]) logDiagnostic(diagnostic)
  return { status, diagnostic }
}

async function dispatch(name: string, key: string, action: string, credential: string) {
  if (!manifest.actors.includes(name)) {
    return errorResponse(404, makeDiag('host', 'unknown_actor', `unknown actor: ${name}`, name, key))
  }
  try {
    return Response.json({ state: await withActorHandle(name, key, (h) => h.dispatch(action, credential, [])) })
  } catch (err) {
    const { status, diagnostic } = errorFromCaught(err, name, key)
    return errorResponse(status, diagnostic)
  }
}

async function runQueryHttp(name: string, key: string, queryName: string, queryArgs: string, credential: string) {
  if (!manifest.actors.includes(name)) {
    return errorResponse(404, makeDiag('host', 'unknown_actor', `unknown actor: ${name}`, name, key))
  }
  try {
    const result = (await withActorHandle(name, key, (h) => h.runQuery(queryName, queryArgs, credential))) as { data: string }
    return Response.json({ data: result.data })
  } catch (err) {
    const { status, diagnostic } = errorFromCaught(err, name, key)
    return errorResponse(status, diagnostic)
  }
}

async function runActionHttp(name: string, key: string, actionName: string, actionArgs: string, credential: string) {
  if (!manifest.actors.includes(name)) {
    return errorResponse(404, makeDiag('host', 'unknown_actor', `unknown actor: ${name}`, name, key))
  }
  const session = verifySession(credential)
  const callResults: CallResult[] = []
  const httpResults: HttpResponse[] = []
  const storageResults: StorageResult[] = []

  for (let step = 0; step < MAX_EFFECT_STEPS; step++) {
    const res = reduce({
      actor: name,
      key,
      state: '',
      action: '',
      query_name: '',
      query_args: '',
      action_name: actionName,
      action_args: actionArgs,
      token: credential,
      env,
      query_results: [],
      call_results: callResults,
      http_results: httpResults,
      storage_results: storageResults,
      session,
    }) as Reduced

    if (!res.ok) {
      const diagnostic = res.diagnostic ?? makeDiag('wasm', res.error, res.error, name, key)
      const status = statuses[diagnostic.code] ?? statuses[res.error] ?? 500
      return errorResponse(status, diagnostic)
    }

    if (res.pending_http) {
      httpResults.push(await executeHttpRequest(res.pending_http))
      continue
    }

    if (res.pending_storage) {
      storageResults.push(await executeStorageOp(res.pending_storage, false))
      continue
    }

    if (res.pending_call) {
      const call = res.pending_call
      if (!manifest.actors.includes(call.actor)) {
        callResults.push({ ok: false, state: '', error: 'unknown_actor' })
        continue
      }
      try {
        if (call.query_name && call.query_name !== '') {
          const nested = (await withActorHandle(call.actor, call.key, (h) =>
            h.runQuery(call.query_name, call.query_args ?? '', credential, []),
          )) as { data: string }
          callResults.push({ ok: true, state: nested.data, error: '' })
        } else {
          const targetState = await withActorHandle(call.actor, call.key, (h) =>
            h.dispatch(call.action, credential, []),
          )
          callResults.push({ ok: true, state: targetState, error: '' })
        }
      } catch (err) {
        const errCode = (err as { code?: string }).code ?? 'actor_call_failed'
        callResults.push({ ok: false, state: '', error: errCode })
      }
      continue
    }

    return Response.json({ data: res.state })
  }

  const diagnostic = makeDiag('host', 'effect_limit_exceeded', `exceeded ${MAX_EFFECT_STEPS} effect steps`, name, key)
  logDiagnostic(diagnostic)
  return errorResponse(500, diagnostic)
}

function internalCronCredential(): string {
  if (resolvedEnv.STACK_AUTH_TOKEN) return resolvedEnv.STACK_AUTH_TOKEN
  if (sessionSecret && configuredUsers.length > 0) {
    const admin = configuredUsers.find((u) => u.roles.includes('admin')) ?? configuredUsers[0]
    return signSession(admin).token
  }
  if (sessionSecret) {
    return signSession({ id: 'cron', username: 'cron', roles: ['admin', 'dev'], provider: 'cron' }).token
  }
  return ''
}

type CronStatus = CronJob & {
  enabled: boolean
  runCount: number
  lastRunAt: number | null
  lastError: string
}

const registeredCrons: CronStatus[] = []
const cronTimers: ReturnType<typeof setInterval>[] = []
let shuttingDown = false

function stopCrons() {
  shuttingDown = true
  for (const timer of cronTimers) clearInterval(timer)
  cronTimers.length = 0
}

function startCrons() {
  const cronsEnabled = process.env.STACK_DISABLE_CRONS !== '1'
  const res = reduce({
    actor: '__crons',
    key: '',
    state: '',
    action: '',
    query_name: '',
    query_args: '',
    action_name: '',
    action_args: '',
    token: '',
    env,
    query_results: [],
    call_results: [],
    http_results: [],
    storage_results: [],
    session: null,
  }) as Reduced
  if (!res.ok) {
    logDiagnostic(res.diagnostic ?? makeDiag('wasm', res.error, res.error, '__crons'))
    return
  }
  let jobs: CronJob[] = []
  try {
    jobs = JSON.parse(res.state || '[]') as CronJob[]
  } catch {
    return
  }
  for (const job of jobs) {
    if (!job || !job.actor || !job.key || !job.action || typeof job.interval_ms !== 'number' || job.interval_ms <= 0) {
      continue
    }
    if (!manifest.actors.includes(job.actor)) {
      logDiagnostic(makeDiag('host', 'unknown_actor', `cron ${job.name} targets unknown actor: ${job.actor}`, job.actor, job.key))
      continue
    }
    const statusEntry: CronStatus = {
      ...job,
      enabled: cronsEnabled,
      runCount: 0,
      lastRunAt: null,
      lastError: '',
    }
    registeredCrons.push(statusEntry)
    if (!cronsEnabled) continue
    let running = false
    const timer = setInterval(async () => {
      if (running || shuttingDown) return
      running = true
      try {
        await withActorHandle(job.actor, job.key, (h) => h.dispatch(job.action, internalCronCredential(), []))
        statusEntry.runCount += 1
        statusEntry.lastRunAt = Date.now()
        statusEntry.lastError = ''
      } catch (err) {
        if (!shuttingDown) {
          const msg = err instanceof Error ? err.message : String(err)
          statusEntry.lastError = msg
          logDiagnostic(makeDiag('host', 'cron_job_failed', `cron ${job.name}: ${msg}`, job.actor, job.key))
        }
      } finally {
        running = false
      }
    }, Math.max(50, Math.floor(job.interval_ms)))
    if (typeof timer.unref === 'function') timer.unref()
    cronTimers.push(timer)
  }
}

type QuerySub = { id: string; actor: string; key: string; query: string; args: string }
type ActiveSub = {
  sub: QuerySub
  tables: Set<string>
  reads: ReadAccess[]
  readsState: boolean
  actors: Set<string>
  lastData: string | null
  lastError: string | null
}
type ChangedEvent = { stateChanged: boolean; tables: string[]; writes?: WriteEffect[] }

type SyncSocketData = {
  kind: 'sync'
  socketId: string
  connectedAt: number
  token: string
  user: string
  userId: string
  version: number
  subs: Map<string, ActiveSub>
  dirty: Set<string>
  flushing: boolean
  flushScheduled: boolean
  actorListeners: Map<string, { dispose: () => Promise<void> }>
  closed: boolean
}

let nextSyncSocketId = 1
const activeSyncSockets = new Map<string, SyncSocketData>()
const activeSyncWs = new Map<string, Bun.ServerWebSocket<WsData>>()
const presenceTtlMs = Math.max(50, Number(process.env.STACK_PRESENCE_TTL_MS ?? 30_000))
const presenceHeartbeatMs = Math.max(50, Math.min(10_000, Math.floor(presenceTtlMs / 3)))
const presenceHub = new PresenceHub(presenceTtlMs)

function resolvePresenceIdentity(socketId: string, credential: string): PresenceSocketIdentity {
  const claims = verifySession(credential)
  if (claims && claims.user) {
    return { socketId, user: claims.user, userId: claims.user_id }
  }
  if (resolvedEnv.STACK_AUTH_TOKEN && credential && safeEqual(credential, resolvedEnv.STACK_AUTH_TOKEN)) {
    return { socketId, user: 'token', userId: 'service:token' }
  }
  return { socketId, user: 'anonymous', userId: '' }
}

function broadcastPresence(room: string) {
  const payload = JSON.stringify({
    op: 'presence',
    room,
    peers: presenceHub.getPeers(room),
    heartbeat_ms: presenceHeartbeatMs,
  })
  for (const subscriberId of presenceHub.getSubscribers(room)) {
    const ws = activeSyncWs.get(subscriberId)
    const sockData = activeSyncSockets.get(subscriberId)
    if (!ws || !sockData || sockData.closed) continue
    try {
      ws.send(payload)
    } catch {}
  }
}

const presenceSweepTimer = setInterval(() => {
  const expiredRooms = presenceHub.sweepExpired()
  for (const room of expiredRooms) broadcastPresence(room)
}, Math.min(5_000, Math.max(25, Math.floor(presenceTtlMs / 3))))
if (typeof presenceSweepTimer.unref === 'function') presenceSweepTimer.unref()

type LiveSocketData = {
  kind: 'live'
  name: string
  key: string
  connection?: { dispose: () => Promise<void> }
}

type WsData = SyncSocketData | LiveSocketData

function ensureActorListener(socket: Bun.ServerWebSocket<WsData>, data: SyncSocketData, actorId: string): boolean {
  if (data.closed || data.actorListeners.has(actorId)) return false
  const sep = actorId.indexOf(':')
  if (sep === -1) return false
  const actorName = actorId.slice(0, sep)
  const actorKey = actorId.slice(sep + 1)
  if (!manifest.actors.includes(actorName)) return false
  const connection = connectActor(actorName, actorKey)
  connection.on('changed', (event: ChangedEvent) => {
    if (data.closed) return
    let invalidated = false
    for (const [id, active] of data.subs) {
      const isPrimary = active.sub.actor === actorName && active.sub.key === actorKey
      if (isPrimary) {
        const stateHit = event.stateChanged && active.readsState
        const dbHit = isQueryAffectedByWrites(active.reads, event.writes, event.tables, ftsContentMap)
        if (stateHit || dbHit) {
          data.dirty.add(id)
          invalidated = true
          dashboard.recordInvalidation({
            socketId: data.socketId,
            actor: actorName,
            key: actorKey,
            subscriptionId: id,
            query: active.sub.query,
            stateHit,
            dbHit,
            depHit: false,
            tables: event.tables,
          })
        }
      } else if (active.actors.has(actorId)) {
        data.dirty.add(id)
        invalidated = true
        dashboard.recordInvalidation({
          socketId: data.socketId,
          actor: actorName,
          key: actorKey,
          subscriptionId: id,
          query: active.sub.query,
          stateHit: false,
          dbHit: false,
          depHit: true,
          tables: event.tables,
        })
      }
    }
    if (invalidated) scheduleSyncFlush(socket, data)
  })
  data.actorListeners.set(actorId, connection)
  return true
}

function reconcileListeners(data: SyncSocketData) {
  const needed = new Set<string>()
  for (const active of data.subs.values()) {
    needed.add(`${active.sub.actor}:${active.sub.key}`)
    for (const dep of active.actors) needed.add(dep)
  }
  for (const [actorId, conn] of data.actorListeners) {
    if (!needed.has(actorId)) {
      data.actorListeners.delete(actorId)
      void conn.dispose()
    }
  }
}

function scheduleSyncFlush(socket: Bun.ServerWebSocket<WsData>, data: SyncSocketData) {
  if (data.closed || data.flushing || data.flushScheduled) return
  data.flushScheduled = true
  queueMicrotask(() => {
    data.flushScheduled = false
    void flushSync(socket, data)
  })
}

async function flushSync(socket: Bun.ServerWebSocket<WsData>, data: SyncSocketData) {
  if (data.closed || data.flushing) return
  data.flushing = true
  try {
    while (!data.closed && data.dirty.size > 0) {
      const batchIds = [...data.dirty]
      data.dirty.clear()
      const updates: { id: string; data: string; error: string }[] = []

      await Promise.all(
        batchIds.map(async (id) => {
          const active = data.subs.get(id)
          if (!active || data.closed) return
          const { sub } = active
          if (!manifest.actors.includes(sub.actor)) {
            const errMsg = `unknown actor: ${sub.actor}`
            if (active.lastError !== errMsg) {
              active.lastData = ''
              active.lastError = errMsg
              updates.push({ id, data: '', error: errMsg })
            }
            return
          }
          try {
            const result = (await withActorHandle(sub.actor, sub.key, (h) =>
              h.runQuery(sub.query, sub.args, data.token),
            )) as {
              data: string
              tables: string[]
              reads?: ReadAccess[]
              readsState?: boolean
              actors: string[]
            }
            if (data.closed || !data.subs.has(id)) return
            active.tables = new Set(result.tables)
            active.reads = result.reads ?? []
            active.readsState = result.readsState ?? true
            active.actors = new Set(result.actors)
            let newListener = ensureActorListener(socket, data, `${sub.actor}:${sub.key}`)
            for (const dep of active.actors) {
              if (ensureActorListener(socket, data, dep)) newListener = true
            }
            if (newListener) data.dirty.add(id)
            if (active.lastData !== result.data || active.lastError !== '') {
              active.lastData = result.data
              active.lastError = ''
              updates.push({ id, data: result.data, error: '' })
            }
          } catch (err) {
            if (data.closed || !data.subs.has(id)) return
            const { diagnostic } = errorFromCaught(err, sub.actor, sub.key)
            if (active.lastError !== diagnostic.message) {
              active.lastData = ''
              active.lastError = diagnostic.message
              updates.push({ id, data: '', error: diagnostic.message })
            }
          }
        }),
      )

      reconcileListeners(data)
      if (!data.closed && updates.length > 0) {
        data.version += 1
        socket.send(JSON.stringify({ op: 'transition', version: data.version, updates }))
      }
    }
  } finally {
    data.flushing = false
    if (!data.closed && data.dirty.size > 0) scheduleSyncFlush(socket, data)
  }
}

const assets: Record<string, [string, string, string]> = {
  '/': [frameworkRoot, 'web/index.html', 'text/html; charset=utf-8'],
  '/client.js': [frameworkRoot, 'web/client.js', 'text/javascript'],
  '/abi.js': [frameworkRoot, 'web/abi.js', 'text/javascript'],
  '/client.wasm': [root, 'gen/client.wasm', 'application/wasm'],
}

function matchRoutePattern(pattern: string, pathname: string): boolean {
  const patSegs = pattern.split('/').filter(Boolean)
  const pathSegs = pathname.split('/').filter(Boolean)
  if (patSegs.length !== pathSegs.length) return false
  for (let i = 0; i < patSegs.length; i++) {
    if (patSegs[i].startsWith(':')) continue
    if (patSegs[i] !== pathSegs[i]) return false
  }
  return true
}

function isPageRoute(pathname: string): boolean {
  if (pathname === '/index.html') return true
  const patterns = manifest.routePatterns ?? manifest.routes.map((r) => (r === 'index' ? '/' : `/${r}`))
  return patterns.some((pattern) => matchRoutePattern(pattern, pathname))
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '')
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1'
}

function authorizeDashboard(credential: string): Response | null {
  if (!dashboardEnabled) {
    return errorResponse(404, makeDiag('host', 'not_found', 'dashboard is disabled in production'))
  }
  if (!isProd && isLoopbackHost(hostname)) return null
  if (resolvedEnv.STACK_AUTH_TOKEN && credential && safeEqual(credential, resolvedEnv.STACK_AUTH_TOKEN)) {
    return null
  }
  const claims = verifySession(credential)
  if (claims) {
    if (claims.roles.includes('admin')) return null
    return errorResponse(403, makeDiag('host', 'forbidden', 'admin role required for dashboard'))
  }
  return errorResponse(401, makeDiag('host', 'unauthorized', 'admin authentication required for dashboard'))
}

function decodeRivetActorKey(keyString: string): string | null {
  if (!keyString || keyString === '\0') return null
  const parts: string[] = []
  let current = ''
  let escaping = false
  for (let i = 0; i < keyString.length; i++) {
    const ch = keyString[i]
    if (escaping) {
      if (ch !== '0') current += ch
      escaping = false
    } else if (ch === '\\') {
      escaping = true
    } else if (ch === '/') {
      parts.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  parts.push(current)
  if (parts.length !== 1 || !parts[0]) return null
  return parts[0]
}

async function discoverActorKeys(): Promise<Map<string, string[]>> {
  const byActor = new Map<string, Set<string>>()
  for (const entry of dashboard.getKnownKeys()) {
    byActor.set(entry.actor, new Set(entry.keys))
  }
  const headers = { authorization: `Bearer ${token}` }
  await Promise.all(
    manifest.actors.map(async (name) => {
      try {
        const res = await fetch(
          `${engine}/actors?namespace=${encodeURIComponent(namespace)}&name=${encodeURIComponent(name)}`,
          { headers },
        )
        if (!res.ok) return
        const body = (await res.json()) as { actors?: { key?: string; destroy_ts?: number | null }[] }
        for (const actor of body.actors ?? []) {
          if (actor.destroy_ts) continue
          const key = typeof actor.key === 'string' ? decodeRivetActorKey(actor.key) : null
          if (!key || key === '__auth') continue
          let set = byActor.get(name)
          if (!set) {
            set = new Set()
            byActor.set(name, set)
          }
          set.add(key)
        }
      } catch {}
    }),
  )
  const result = new Map<string, string[]>()
  for (const [name, set] of byActor) result.set(name, [...set].sort())
  return result
}

async function handleDashboardRequest(request: Request, url: URL, credential: string): Promise<Response> {
  const denied = authorizeDashboard(credential)
  if (denied) return denied

  if (url.pathname === '/_stack' || url.pathname === '/_stack/') {
    if (request.method !== 'GET') {
      return errorResponse(405, makeDiag('host', 'method_not_allowed', `method ${request.method} not allowed`))
    }
    return new Response(Bun.file(join(frameworkRoot, 'web/dashboard.html')), {
      headers: { 'content-type': 'text/html; charset=utf-8' },
    })
  }

  if (url.pathname === '/_stack/api/overview') {
    if (request.method !== 'GET') {
      return errorResponse(405, makeDiag('host', 'method_not_allowed', `method ${request.method} not allowed`))
    }
    let activeSubscriptions = 0
    for (const sock of activeSyncSockets.values()) activeSubscriptions += sock.subs.size
    const presenceStats = presenceHub.stats()
    return Response.json({
      prod: isProd,
      dashboardEnabled,
      projectRoot: root,
      actors: manifest.actors,
      routes: manifest.routes,
      routePatterns: manifest.routePatterns ?? manifest.routes.map((r) => (r === 'index' ? '/' : `/${r}`)),
      migrations: migrations.map((m) => ({ name: m.name, checksum: m.checksum, statementCount: m.statements.length })),
      schema: manifest.schema ?? { tables: {} },
      crons: registeredCrons,
      activeSyncSockets: activeSyncSockets.size,
      activeSubscriptions,
      activePresenceRooms: presenceStats.rooms,
      activePresencePeers: presenceStats.peers,
      knownActors: dashboard.getKnownKeys(),
      recentMutationsCount: dashboard.getRecentMutations(100).length,
      recentInvalidationsCount: dashboard.getRecentInvalidations(100).length,
    })
  }

  if (url.pathname === '/_stack/api/actors') {
    if (request.method !== 'GET') {
      return errorResponse(405, makeDiag('host', 'method_not_allowed', `method ${request.method} not allowed`))
    }
    const knownMap = await discoverActorKeys()
    return Response.json({
      actors: manifest.actors.map((name) => ({
        name,
        queries: manifest.queries?.[name] ?? [],
        queryMeta: manifest.queryMeta?.[name] ?? {},
        actions: manifest.actions?.[name] ?? [],
        keys: knownMap.get(name) ?? [],
      })),
    })
  }

  if (url.pathname === '/_stack/api/routes') {
    if (request.method !== 'GET') {
      return errorResponse(405, makeDiag('host', 'method_not_allowed', `method ${request.method} not allowed`))
    }
    const patterns = manifest.routePatterns ?? manifest.routes.map((r) => (r === 'index' ? '/' : `/${r}`))
    return Response.json({
      routes: manifest.routes.map((route, i) => ({ route, pattern: patterns[i] ?? (route === 'index' ? '/' : `/${route}`) })),
    })
  }

  if (url.pathname === '/_stack/api/migrations') {
    if (request.method !== 'GET') {
      return errorResponse(405, makeDiag('host', 'method_not_allowed', `method ${request.method} not allowed`))
    }
    const actorParam = url.searchParams.get('actor') ?? ''
    const keyParam = url.searchParams.get('key') ?? ''
    const applied: { actor: string; key: string; migrations: { name: string; checksum: string; applied_at: number }[] }[] = []
    const targets: { actor: string; key: string }[] = []
    if (actorParam && keyParam) {
      if (!manifest.actors.includes(actorParam)) {
        return errorResponse(404, makeDiag('host', 'unknown_actor', `unknown actor: ${actorParam}`, actorParam, keyParam))
      }
      targets.push({ actor: actorParam, key: keyParam })
    } else {
      const discovered = await discoverActorKeys()
      for (const [actorName, keys] of discovered) {
        for (const k of keys) targets.push({ actor: actorName, key: k })
      }
    }
    for (const target of targets.slice(0, 20)) {
      try {
        const info = (await withActorHandle(target.actor, target.key, (h) => h.dashboardInspect())) as {
          migrations: { name: string; checksum: string; applied_at: number }[]
        }
        applied.push({ actor: target.actor, key: target.key, migrations: info.migrations ?? [] })
      } catch {
        continue
      }
    }
    return Response.json({
      defined: migrations.map((m) => ({ name: m.name, checksum: m.checksum, statementCount: m.statements.length })),
      applied,
    })
  }

  if (url.pathname === '/_stack/api/db/tables') {
    if (request.method !== 'GET') {
      return errorResponse(405, makeDiag('host', 'method_not_allowed', `method ${request.method} not allowed`))
    }
    const actorName = url.searchParams.get('actor') ?? ''
    const key = url.searchParams.get('key') ?? 'main'
    if (!manifest.actors.includes(actorName)) {
      return errorResponse(404, makeDiag('host', 'unknown_actor', `unknown actor: ${actorName}`, actorName, key))
    }
    try {
      const info = await withActorHandle(actorName, key, (h) => h.dashboardInspect())
      return Response.json(info)
    } catch (err) {
      const { status, diagnostic } = errorFromCaught(err, actorName, key)
      return errorResponse(status, diagnostic)
    }
  }

  if (url.pathname === '/_stack/api/db/rows') {
    if (request.method !== 'GET') {
      return errorResponse(405, makeDiag('host', 'method_not_allowed', `method ${request.method} not allowed`))
    }
    const actorName = url.searchParams.get('actor') ?? ''
    const key = url.searchParams.get('key') ?? 'main'
    const table = url.searchParams.get('table') ?? ''
    const limit = Number(url.searchParams.get('limit') ?? 100)
    const offset = Number(url.searchParams.get('offset') ?? 0)
    if (!manifest.actors.includes(actorName)) {
      return errorResponse(404, makeDiag('host', 'unknown_actor', `unknown actor: ${actorName}`, actorName, key))
    }
    if (!table) {
      return errorResponse(400, makeDiag('host', 'invalid_request', 'table query parameter is required', actorName, key))
    }
    try {
      const result = await withActorHandle(actorName, key, (h) => h.dashboardTableRows(table, limit, offset))
      return Response.json(result)
    } catch (err) {
      const { status, diagnostic } = errorFromCaught(err, actorName, key)
      return errorResponse(status, diagnostic)
    }
  }

  if (url.pathname === '/_stack/api/db/query') {
    if (request.method !== 'POST') {
      return errorResponse(405, makeDiag('host', 'method_not_allowed', `method ${request.method} not allowed`))
    }
    const body = (await request.json().catch(() => null)) as {
      actor?: string
      key?: string
      sql?: string
      params?: string[]
    } | null
    const actorName = body?.actor ?? ''
    const key = body?.key ?? 'main'
    const sql = body?.sql ?? ''
    const params = Array.isArray(body?.params) ? body.params.map(String) : []
    if (!manifest.actors.includes(actorName)) {
      return errorResponse(404, makeDiag('host', 'unknown_actor', `unknown actor: ${actorName}`, actorName, key))
    }
    const validated = validateReadOnlySql(sql, splitSqlStatements)
    if (!validated.ok) {
      return errorResponse(400, makeDiag('db', 'read_only_violation', validated.error, actorName, key))
    }
    try {
      const result = await withActorHandle(actorName, key, (h) => h.dashboardQuery(validated.sql, params))
      return Response.json(result)
    } catch (err) {
      const { status, diagnostic } = errorFromCaught(err, actorName, key)
      return errorResponse(status, diagnostic)
    }
  }

  if (url.pathname === '/_stack/api/crons') {
    if (request.method !== 'GET') {
      return errorResponse(405, makeDiag('host', 'method_not_allowed', `method ${request.method} not allowed`))
    }
    return Response.json({ crons: registeredCrons })
  }

  if (url.pathname === '/_stack/api/jobs') {
    if (request.method !== 'GET') {
      return errorResponse(405, makeDiag('host', 'method_not_allowed', `method ${request.method} not allowed`))
    }
    const actorParam = url.searchParams.get('actor') ?? ''
    const keyParam = url.searchParams.get('key') ?? ''
    const targets: { actor: string; key: string }[] = []
    if (actorParam && keyParam) {
      if (!manifest.actors.includes(actorParam)) {
        return errorResponse(404, makeDiag('host', 'unknown_actor', `unknown actor: ${actorParam}`, actorParam, keyParam))
      }
      targets.push({ actor: actorParam, key: keyParam })
    } else {
      const discovered = await discoverActorKeys()
      for (const [actorName, keys] of discovered) {
        for (const k of keys) targets.push({ actor: actorName, key: k })
      }
    }
    const scheduledJobs: Record<string, unknown>[] = []
    for (const target of targets.slice(0, 20)) {
      try {
        const info = (await withActorHandle(target.actor, target.key, (h) => h.dashboardInspect())) as {
          scheduledJobs: Record<string, unknown>[]
        }
        for (const job of info.scheduledJobs ?? []) {
          scheduledJobs.push({ sourceActor: target.actor, sourceKey: target.key, ...job })
        }
      } catch {
        continue
      }
    }
    scheduledJobs.sort((a, b) => Number(b.created_at ?? 0) - Number(a.created_at ?? 0))
    return Response.json({ scheduledJobs, crons: registeredCrons })
  }

  if (url.pathname === '/_stack/api/sync') {
    if (request.method !== 'GET') {
      return errorResponse(405, makeDiag('host', 'method_not_allowed', `method ${request.method} not allowed`))
    }
    const sockets = [...activeSyncSockets.values()].map((sock) => ({
      socketId: sock.socketId,
      connectedAt: sock.connectedAt,
      version: sock.version,
      subscriptions: [...sock.subs.values()].map((active) => ({
        id: active.sub.id,
        actor: active.sub.actor,
        key: active.sub.key,
        query: active.sub.query,
        args: active.sub.args,
        readsState: active.readsState,
        tables: [...active.tables],
        reads: active.reads,
        actors: [...active.actors],
        lastError: active.lastError ?? '',
      })),
    }))
    return Response.json({
      sockets,
      presence: presenceHub.listRooms(),
      recentInvalidations: dashboard.getRecentInvalidations(50),
      recentMutations: dashboard.getRecentMutations(50),
    })
  }

  return errorResponse(404, makeDiag('host', 'not_found', `dashboard route not found: ${url.pathname}`))
}

function isAllowedOrigin(origin: string | null, url: URL): boolean {
  if (!origin) return true
  if (allowedOrigins.includes(origin)) return true
  try {
    return new URL(origin).host === url.host
  } catch {
    return false
  }
}

Bun.serve<WsData, never>({
  port,
  hostname,
  async fetch(request, server) {
    const url = new URL(request.url)
    if (url.pathname === '/health') return new Response('ok')
    if (url.pathname === '/api/rivet' || url.pathname.startsWith('/api/rivet/')) {
      const upstream = new URL(`${url.pathname}${url.search}`, `http://127.0.0.1:${runnerPort}`)
      const init: RequestInit = { method: request.method, headers: request.headers }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        init.body = request.body
      }
      return fetch(upstream, init)
    }
    const page = isPageRoute(url.pathname)
    const asset = assets[page ? '/' : url.pathname]
    if (asset) return new Response(Bun.file(join(asset[0], asset[1])), { headers: { 'content-type': asset[2] } })
    const credential = extractCredential(request, url)

    if (url.pathname === '/_stack' || url.pathname === '/_stack/' || url.pathname.startsWith('/_stack/api/')) {
      return handleDashboardRequest(request, url, credential)
    }

    if (url.pathname === '/api/auth/providers') {
      if (request.method !== 'GET') {
        return errorResponse(405, makeDiag('host', 'method_not_allowed', `method ${request.method} not allowed`))
      }
      return Response.json({ providers: [...oauthProviders.keys()] })
    }

    const oauthStartMatch = url.pathname.match(/^\/api\/auth\/oauth\/([^/]+)$/)
    if (oauthStartMatch) {
      if (request.method !== 'GET') {
        return errorResponse(405, makeDiag('host', 'method_not_allowed', `method ${request.method} not allowed`))
      }
      const providerName = decodeURIComponent(oauthStartMatch[1]).toLowerCase()
      const provider = oauthProviders.get(providerName)
      if (!provider) {
        return errorResponse(404, makeDiag('host', 'oauth_provider_not_configured', `OAuth provider "${providerName}" is not configured`))
      }
      if (!sessionSecret) {
        return errorResponse(400, makeDiag('host', 'auth_not_configured', 'STACK_AUTH_SECRET must be configured for OAuth login'))
      }
      const nonce = randomBytes(16).toString('hex')
      const pkce = createPkcePair()
      const returnTo = sanitizeReturnTo(url.searchParams.get('return_to'))
      const state = signOAuthState(
        { nonce, provider: providerName, returnTo, exp: Date.now() + OAUTH_STATE_TTL_MS },
        sessionSecret,
      )
      const redirectBase = (
        getHostEnv('STACK_OAUTH_REDIRECT_BASE') ||
        getHostEnv('STACK_RUNNER_URL') ||
        url.origin
      ).replace(/\/+$/, '')
      const redirectUri = `${redirectBase}/api/auth/oauth/${encodeURIComponent(providerName)}/callback`
      try {
        const authorizeUrl = await buildOAuthAuthorizeUrl(provider, redirectUri, state, pkce.challenge)
        const cookieVal = Buffer.from(JSON.stringify({ nonce, verifier: pkce.verifier })).toString('base64url')
        return new Response(null, {
          status: 302,
          headers: {
            location: authorizeUrl,
            'set-cookie': oauthStateCookieHeader(cookieVal, Math.floor(OAUTH_STATE_TTL_MS / 1000)),
          },
        })
      } catch (err) {
        return errorResponse(502, makeDiag('host', 'oauth_error', err instanceof Error ? err.message : String(err)))
      }
    }

    const oauthCallbackMatch = url.pathname.match(/^\/api\/auth\/oauth\/([^/]+)\/callback$/)
    if (oauthCallbackMatch) {
      if (request.method !== 'GET') {
        return errorResponse(405, makeDiag('host', 'method_not_allowed', `method ${request.method} not allowed`))
      }
      const providerName = decodeURIComponent(oauthCallbackMatch[1]).toLowerCase()
      const provider = oauthProviders.get(providerName)
      if (!provider) {
        return errorResponse(404, makeDiag('host', 'oauth_provider_not_configured', `OAuth provider "${providerName}" is not configured`))
      }
      if (!sessionSecret) {
        return errorResponse(400, makeDiag('host', 'auth_not_configured', 'STACK_AUTH_SECRET must be configured for OAuth login'))
      }
      const oauthError = url.searchParams.get('error')
      if (oauthError) {
        const desc = url.searchParams.get('error_description') ?? oauthError
        return errorResponse(401, makeDiag('host', 'oauth_denied', `OAuth login denied: ${desc}`))
      }
      const code = url.searchParams.get('code') ?? ''
      const rawState = url.searchParams.get('state') ?? ''
      if (!code || !rawState) {
        return errorResponse(400, makeDiag('host', 'invalid_request', 'missing OAuth code or state'))
      }
      const parsedState = verifyOAuthState(rawState, sessionSecret)
      if (!parsedState || parsedState.provider !== providerName) {
        return errorResponse(400, makeDiag('host', 'invalid_oauth_state', 'invalid or expired OAuth state'))
      }
      const rawCookie = parseCookie(request.headers.get('cookie'), 'stack_oauth_state')
      let cookieNonce = ''
      let codeVerifier = ''
      if (rawCookie) {
        try {
          const parsedCookie = JSON.parse(Buffer.from(rawCookie, 'base64url').toString('utf8')) as {
            nonce?: string
            verifier?: string
          }
          cookieNonce = parsedCookie.nonce ?? ''
          codeVerifier = parsedCookie.verifier ?? ''
        } catch {
          cookieNonce = ''
        }
      }
      if (!cookieNonce || !safeEqual(cookieNonce, parsedState.nonce)) {
        return errorResponse(400, makeDiag('host', 'invalid_oauth_state', 'OAuth state cookie mismatch'))
      }
      const redirectBase = (
        getHostEnv('STACK_OAUTH_REDIRECT_BASE') ||
        getHostEnv('STACK_RUNNER_URL') ||
        url.origin
      ).replace(/\/+$/, '')
      const redirectUri = `${redirectBase}/api/auth/oauth/${encodeURIComponent(providerName)}/callback`
      try {
        const subject = await exchangeOAuthCodeForUser(
          provider,
          code,
          redirectUri,
          codeVerifier,
          oauthDefaultRoles,
        )
        const { token: sessionToken, claims } = signSession(subject)
        const headers = new Headers()
        headers.append('set-cookie', sessionCookieHeader(sessionToken, Math.floor(SESSION_TTL_MS / 1000)))
        headers.append('set-cookie', oauthStateCookieHeader('', 0))
        if (url.searchParams.get('format') === 'json') {
          headers.set('content-type', 'application/json')
          return new Response(JSON.stringify({ authenticated: true, ...claims, token: sessionToken }), {
            status: 200,
            headers,
          })
        }
        headers.set('location', parsedState.returnTo)
        return new Response(null, { status: 302, headers })
      } catch (err) {
        return errorResponse(502, makeDiag('host', 'oauth_exchange_failed', err instanceof Error ? err.message : String(err)))
      }
    }

    if (url.pathname === '/api/auth/login') {
      if (request.method !== 'POST') {
        return errorResponse(405, makeDiag('host', 'method_not_allowed', `method ${request.method} not allowed`))
      }
      if (!sessionSecret || configuredUsers.length === 0) {
        return errorResponse(400, makeDiag('host', 'auth_not_configured', 'STACK_USERS and STACK_AUTH_SECRET must be configured for login'))
      }
      const body = (await request.json().catch(() => null)) as { username?: string; password?: string } | null
      if (!body?.username || !body?.password) {
        return errorResponse(400, makeDiag('host', 'invalid_request', 'username and password are required'))
      }
      const clientIp = server.requestIP(request)?.address ?? 'unknown'
      if (isLoginRateLimited(clientIp)) {
        return errorResponse(429, makeDiag('host', 'rate_limited', 'too many failed login attempts, try again later'))
      }
      const matched = await authenticateUser(configuredUsers, body.username, body.password)
      if (!matched) {
        recordFailedLogin(clientIp)
        return errorResponse(401, makeDiag('host', 'unauthorized', 'invalid username or password'))
      }
      const { token: sessionToken, claims } = signSession(matched)
      return Response.json(
        { authenticated: true, ...claims, token: sessionToken },
        { headers: { 'set-cookie': sessionCookieHeader(sessionToken, Math.floor(SESSION_TTL_MS / 1000)) } },
      )
    }

    if (url.pathname === '/api/auth/logout') {
      if (request.method !== 'POST') {
        return errorResponse(405, makeDiag('host', 'method_not_allowed', `method ${request.method} not allowed`))
      }
      const existing = verifySession(credential)
      if (existing?.session_id) {
        revokedSessions.set(existing.session_id, Date.now() + SESSION_TTL_MS)
      }
      return Response.json({ ok: true }, { headers: { 'set-cookie': sessionCookieHeader('', 0) } })
    }

    if (url.pathname === '/api/auth/me') {
      if (request.method !== 'GET') {
        return errorResponse(405, makeDiag('host', 'method_not_allowed', `method ${request.method} not allowed`))
      }
      const claims = verifySession(credential)
      if (claims) return Response.json({ authenticated: true, ...claims })
      if (resolvedEnv.STACK_AUTH_TOKEN && safeEqual(credential, resolvedEnv.STACK_AUTH_TOKEN)) {
        return Response.json({
          authenticated: true,
          user: 'token',
          user_id: 'service:token',
          roles: ['admin'],
          session_id: '',
        })
      }
      if (!resolvedEnv.STACK_AUTH_TOKEN && !resolvedEnv.STACK_AUTH_SECRET && !resolvedEnv.STACK_USERS && oauthProviders.size === 0) {
        return Response.json({
          authenticated: false,
          user: 'anonymous',
          user_id: '',
          roles: ['dev'],
          session_id: '',
        })
      }
      return errorResponse(401, makeDiag('host', 'unauthorized', 'missing or invalid credentials'))
    }

    if (url.pathname === '/api/sync') {
      if (!isAllowedOrigin(request.headers.get('origin'), url)) {
        return errorResponse(403, makeDiag('host', 'forbidden', 'cross-origin websocket rejected'))
      }
      const denied = authorizeCredential(credential)
      if (denied) return denied
      const socketId = `sync-${nextSyncSocketId++}`
      const identity = resolvePresenceIdentity(socketId, credential)
      const upgraded = server.upgrade(request, {
        data: {
          kind: 'sync',
          socketId,
          connectedAt: Date.now(),
          token: credential,
          user: identity.user,
          userId: identity.userId,
          version: 0,
          subs: new Map(),
          dirty: new Set(),
          flushing: false,
          flushScheduled: false,
          actorListeners: new Map(),
          closed: false,
        },
      })
      return upgraded ? undefined : new Response(null, { status: 400 })
    }

    const queryMatch = url.pathname.match(/^\/api\/query\/([a-z][a-z0-9_]*)\/([^/]+)\/([a-z][a-z0-9_]*)$/)
    if (queryMatch) {
      if (request.method !== 'GET' && request.method !== 'POST') {
        return errorResponse(405, makeDiag('host', 'method_not_allowed', `method ${request.method} not allowed`))
      }
      const [, name, rawKey, queryName] = queryMatch
      const args = request.method === 'POST' ? await request.text() : (url.searchParams.get('args') ?? '')
      return runQueryHttp(name, decodeURIComponent(rawKey), queryName, args, credential)
    }

    const actionMatch = url.pathname.match(/^\/api\/action\/([a-z][a-z0-9_]*)\/([^/]+)\/([a-z][a-z0-9_]*)$/)
    if (actionMatch) {
      if (request.method !== 'POST') {
        return errorResponse(405, makeDiag('host', 'method_not_allowed', `method ${request.method} not allowed`))
      }
      const [, name, rawKey, actionName] = actionMatch
      const args = await request.text()
      return runActionHttp(name, decodeURIComponent(rawKey), actionName, args, credential)
    }

    if (url.pathname === '/api/storage') {
      if (request.method !== 'POST') {
        return errorResponse(405, makeDiag('host', 'method_not_allowed', `method ${request.method} not allowed`))
      }
      const denied = authorizeCredential(credential)
      if (denied) return denied
      const contentTypeHeader = request.headers.get('content-type') ?? 'application/octet-stream'
      let bytes: Uint8Array
      let contentType = contentTypeHeader.split(';')[0].trim() || 'application/octet-stream'
      if (contentType === 'multipart/form-data') {
        const form = await request.formData().catch(() => null)
        const file = form?.get('file')
        if (!(file instanceof Blob)) {
          return errorResponse(400, makeDiag('host', 'invalid_request', 'multipart upload requires a file field'))
        }
        bytes = new Uint8Array(await file.arrayBuffer())
        contentType = file.type || 'application/octet-stream'
      } else if (contentType === 'application/json') {
        const body = (await request.json().catch(() => null)) as {
          content_type?: string
          data_base64?: string
          text?: string
        } | null
        if (!body || (typeof body.data_base64 !== 'string' && typeof body.text !== 'string')) {
          return errorResponse(400, makeDiag('host', 'invalid_request', 'JSON upload requires data_base64 or text'))
        }
        contentType = body.content_type || (typeof body.text === 'string' ? 'text/plain; charset=utf-8' : 'application/octet-stream')
        bytes =
          typeof body.data_base64 === 'string'
            ? new Uint8Array(Buffer.from(body.data_base64, 'base64'))
            : new TextEncoder().encode(body.text!)
      } else {
        bytes = new Uint8Array(await request.arrayBuffer())
      }
      if (bytes.byteLength > STORAGE_MAX_BYTES) {
        return errorResponse(
          413,
          makeDiag('host', 'payload_too_large', `blob exceeds max size of ${STORAGE_MAX_BYTES} bytes`),
        )
      }
      try {
        const owner = verifySession(credential)?.user_id ?? ''
        const stored = await storageBackend.put(contentType, bytes, owner)
        return Response.json(
          { id: stored.id, url: stored.url, content_type: stored.contentType, size: stored.size },
          { status: 201 },
        )
      } catch (err) {
        return errorResponse(
          500,
          makeDiag('host', 'storage_error', err instanceof Error ? err.message : String(err)),
        )
      }
    }

    const storageMatch = url.pathname.match(/^\/api\/storage\/([^/]+)$/)
    if (storageMatch) {
      const id = decodeURIComponent(storageMatch[1])
      if (!isValidBlobId(id)) {
        return errorResponse(400, makeDiag('host', 'invalid_request', `invalid storage id: ${id}`))
      }
      if (request.method === 'GET' || request.method === 'HEAD') {
        const blob = await storageBackend.get(id)
        if (!blob) {
          return errorResponse(404, makeDiag('host', 'storage_not_found', `blob not found: ${id}`))
        }
        const mime = blob.contentType.split(';')[0].trim().toLowerCase()
        const safeInline =
          mime === 'image/png' ||
          mime === 'image/jpeg' ||
          mime === 'image/gif' ||
          mime === 'image/webp' ||
          mime === 'image/avif' ||
          mime === 'image/bmp' ||
          mime === 'image/x-icon' ||
          mime === 'text/plain'
        const headers: Record<string, string> = {
          'content-type': blob.contentType,
          'content-length': String(blob.size),
          'cache-control': 'public, max-age=31536000, immutable',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; sandbox",
        }
        if (!safeInline) {
          headers['content-disposition'] = 'attachment'
        }
        return new Response(request.method === 'HEAD' ? null : blob.bytes, {
          status: 200,
          headers,
        })
      }
      if (request.method === 'DELETE') {
        const denied = authorizeCredential(credential)
        if (denied) return denied
        const session = verifySession(credential)
        if (session && !session.roles.includes('admin')) {
          const meta = await storageBackend.getMeta(id)
          if (!meta) {
            return errorResponse(404, makeDiag('host', 'storage_not_found', `blob not found: ${id}`))
          }
          if (!meta.owner || meta.owner !== session.user_id) {
            return errorResponse(403, makeDiag('host', 'forbidden', 'only the blob owner or an admin can delete this blob'))
          }
        }
        const existed = await storageBackend.delete(id)
        if (!existed) {
          return errorResponse(404, makeDiag('host', 'storage_not_found', `blob not found: ${id}`))
        }
        return Response.json({ ok: true, id })
      }
      return errorResponse(405, makeDiag('host', 'method_not_allowed', `method ${request.method} not allowed`))
    }

    const match = url.pathname.match(/^\/api\/actors\/([a-z][a-z0-9_]*)\/([^/]+)(\/live)?$/)
    if (!match) return errorResponse(404, makeDiag('host', 'not_found', `route not found: ${url.pathname}`))
    const [, name, rawKey, live] = match
    const key = decodeURIComponent(rawKey)
    if (live) {
      if (!isAllowedOrigin(request.headers.get('origin'), url)) {
        return errorResponse(403, makeDiag('host', 'forbidden', 'cross-origin websocket rejected', name, key))
      }
      const check = await dispatch(name, key, '', credential)
      if (!check.ok) return check
      return server.upgrade(request, { data: { kind: 'live', name, key } }) ? undefined : new Response(null, { status: 400 })
    }
    if (request.method === 'GET') return dispatch(name, key, '', credential)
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
    return dispatch(name, key, JSON.stringify(body.action), credential)
  },
  websocket: {
    open(socket) {
      if (socket.data.kind === 'live') {
        const connection = connectActor(socket.data.name, socket.data.key)
        connection.on('state', (state: string) => socket.send(JSON.stringify({ state })))
        socket.data.connection = connection
      } else {
        activeSyncSockets.set(socket.data.socketId, socket.data)
        activeSyncWs.set(socket.data.socketId, socket)
      }
    },
    message(socket, raw) {
      if (socket.data.kind !== 'sync') return
      const data = socket.data
      let msg: {
        op?: string
        add?: QuerySub[]
        remove?: string[]
        rooms?: string[]
        room?: string
        data?: unknown
      } | null = null
      try {
        msg = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw))
      } catch {
        return
      }
      if (!msg || !msg.op) return
      if (msg.op === 'presence_sync') {
        const rooms = Array.isArray(msg.rooms) ? msg.rooms.filter((r): r is string => typeof r === 'string') : []
        const { changedRooms, snapshotsForSelf } = presenceHub.syncRooms(
          { socketId: data.socketId, user: data.user, userId: data.userId },
          rooms,
        )
        const changedSet = new Set(changedRooms)
        for (const room of changedRooms) broadcastPresence(room)
        for (const snap of snapshotsForSelf) {
          if (!changedSet.has(snap.room)) {
            try {
              socket.send(
                JSON.stringify({
                  op: 'presence',
                  room: snap.room,
                  peers: snap.peers,
                  heartbeat_ms: presenceHeartbeatMs,
                }),
              )
            } catch {}
          }
        }
        return
      }
      if (msg.op === 'presence_update') {
        if (typeof msg.room !== 'string' || !msg.room.trim()) return
        const payload = typeof msg.data === 'string' ? msg.data : JSON.stringify(msg.data ?? {})
        const updated = presenceHub.update(
          { socketId: data.socketId, user: data.user, userId: data.userId },
          msg.room,
          payload,
        )
        if (updated) broadcastPresence(updated.room)
        return
      }
      if (msg.op === 'presence_leave') {
        if (typeof msg.room !== 'string' || !msg.room.trim()) return
        if (presenceHub.leave(data.socketId, msg.room)) {
          broadcastPresence(msg.room.trim())
        }
        return
      }
      if (msg.op === 'presence_heartbeat') {
        const rooms = Array.isArray(msg.rooms) ? msg.rooms.filter((r): r is string => typeof r === 'string') : undefined
        const { restoredRooms } = presenceHub.heartbeat(
          { socketId: data.socketId, user: data.user, userId: data.userId },
          rooms,
        )
        for (const room of restoredRooms) broadcastPresence(room)
        return
      }
      if (msg.op !== 'modify') return
      for (const id of msg.remove ?? []) {
        data.subs.delete(id)
        data.dirty.delete(id)
      }
      for (const sub of msg.add ?? []) {
        if (!sub?.id || data.subs.has(sub.id)) continue
        data.subs.set(sub.id, {
          sub,
          tables: new Set(),
          reads: [],
          readsState: true,
          actors: new Set(),
          lastData: null,
          lastError: null,
        })
        data.dirty.add(sub.id)
      }
      reconcileListeners(data)
      if (data.dirty.size > 0) scheduleSyncFlush(socket, data)
    },
    close(socket) {
      if (socket.data.kind === 'live') {
        void socket.data.connection?.dispose()
        return
      }
      socket.data.closed = true
      activeSyncSockets.delete(socket.data.socketId)
      activeSyncWs.delete(socket.data.socketId)
      const changedRooms = presenceHub.disconnect(socket.data.socketId)
      for (const room of changedRooms) broadcastPresence(room)
      socket.data.subs.clear()
      socket.data.dirty.clear()
      for (const conn of socket.data.actorListeners.values()) void conn.dispose()
      socket.data.actorListeners.clear()
    },
  },
})

startCrons()

if (process.env.STACK_JSON === '1') {
  console.error(JSON.stringify({ ok: true, stage: 'ready', url: `http://127.0.0.1:${port}` }))
} else {
  console.log(`blood-stack listening on http://127.0.0.1:${port}`)
}
