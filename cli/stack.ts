#!/usr/bin/env bun
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, watch, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  checkActorSql,
  checkProjectSql,
  diffSchemaMigrations,
  generateDbBlood,
  generateMigrationFile,
  loadSchemaFile,
  parseSchemaSource,
} from './db'

export { checkActorSql, checkProjectSql, diffSchemaMigrations, generateDbBlood, generateMigrationFile, loadSchemaFile, parseSchemaSource }

const root = resolve(import.meta.dir, '..')

export type Diagnostic = {
  source: 'compiler' | 'wasm' | 'host' | 'db' | 'cli'
  severity: 'error' | 'warning' | 'advice'
  code: string
  message: string
  file?: string
  line?: number
  column?: number
  actor?: string
  key?: string
}

function names(dir: string): string[] {
  return readdirSync(join(root, dir))
    .filter((f) => f.endsWith('.blood') && !f.endsWith('_tests.blood'))
    .map((f) => f.slice(0, -'.blood'.length))
    .sort()
}

export function validateMigrations(): string[] {
  const dir = join(root, 'app/db/migrations')
  if (!existsSync(dir)) return []
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()
  const seen = new Set<string>()
  for (const file of files) {
    const match = file.match(/^(\d{4})_[a-z0-9_]+\.sql$/)
    if (!match) throw new Error(`invalid migration filename (expected NNNN_name.sql): ${file}`)
    if (seen.has(match[1])) throw new Error(`duplicate migration prefix ${match[1]}: ${file}`)
    seen.add(match[1])
  }
  return files
}

type QueryDef = {
  name: string
  argType: string | null
  returnType: string
  readsState: boolean
}

const BUILTIN_TYPES = new Set(['Vec', 'Option', 'Result', 'Map', 'Set'])

function qualifyType(raw: string, actor: string): string {
  return raw.trim().replace(/\b([A-Z][A-Za-z0-9_]*)\b/g, (match, ident, offset, source) => {
    if (BUILTIN_TYPES.has(ident)) return match
    if (offset > 0 && source[offset - 1] === '.') return match
    return `actors.${actor}.${ident}`
  })
}

function detectQueryReadsState(src: string, bodyStart: number, ctxParamName: string): boolean {
  const openBrace = src.indexOf('{', bodyStart)
  if (openBrace === -1) return true
  let depth = 0
  let closeBrace = -1
  let inString = false
  for (let i = openBrace; i < src.length; i++) {
    const ch = src[i]
    if (inString) {
      if (ch === '\\') i++
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        closeBrace = i
        break
      }
    }
  }
  if (closeBrace === -1) return true
  const body = src.slice(openBrace + 1, closeBrace)
  const identRe = new RegExp(`\\b${ctxParamName}\\b(?:\\.([a-zA-Z_][a-zA-Z0-9_]*))?`, 'g')
  for (const m of body.matchAll(identRe)) {
    const field = m[1]
    if (!field || field === 'state') return true
  }
  return false
}

function parseActorQueries(actor: string): QueryDef[] {
  const src = readFileSync(join(root, `app/actors/${actor}.blood`), 'utf8')
  const out: QueryDef[] = []
  const re = /pub\s+fn\s+query_([a-z][a-z0-9_]*)\s*\(([^)]*)\)\s*->\s*Result<(.+),\s*stack\.Yield>/g
  for (const match of src.matchAll(re)) {
    const [, name, rawParams, rawReturn] = match
    const params = rawParams
      .split(',')
      .map((p) => p.trim())
      .filter((p) => p.length > 0)
    const firstParamMatch = params[0]?.match(/^(?:mut\s+)?([a-z_][a-z0-9_]*)\s*:/)
    const ctxName = firstParamMatch?.[1] ?? 'ctx'
    let argType: string | null = null
    if (params.length >= 2) {
      const colon = params[1].indexOf(':')
      if (colon !== -1) argType = qualifyType(params[1].slice(colon + 1), actor)
    }
    const readsState = detectQueryReadsState(src, (match.index ?? 0) + match[0].length, ctxName)
    out.push({ name, argType, returnType: qualifyType(rawReturn, actor), readsState })
  }
  return out
}

function parseActorActions(actor: string): QueryDef[] {
  const src = readFileSync(join(root, `app/actors/${actor}.blood`), 'utf8')
  const out: QueryDef[] = []
  const re = /pub\s+fn\s+action_([a-z][a-z0-9_]*)\s*\(([^)]*)\)\s*->\s*Result<(.+),\s*stack\.Yield>/g
  for (const match of src.matchAll(re)) {
    const [, name, rawParams, rawReturn] = match
    const params = rawParams
      .split(',')
      .map((p) => p.trim())
      .filter((p) => p.length > 0)
    let argType: string | null = null
    if (params.length >= 2) {
      const colon = params[1].indexOf(':')
      if (colon !== -1) argType = qualifyType(params[1].slice(colon + 1), actor)
    }
    out.push({ name, argType, returnType: qualifyType(rawReturn, actor) })
  }
  return out
}

type RouteEntry = {
  route: string
  namespace: string
  path: string
  paramCount: number
  staticCount: number
}

function discoverRoutes(dir = 'app/routes', prefix: string[] = []): RouteEntry[] {
  const fullDir = join(root, dir, ...prefix)
  const out: RouteEntry[] = []
  for (const entry of readdirSync(fullDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!/^([a-z][a-z0-9_]*|\[[a-z][a-z0-9_]*\])$/.test(entry.name)) {
        throw new Error(`invalid route directory segment: ${entry.name}`)
      }
      out.push(...discoverRoutes(dir, [...prefix, entry.name]))
      continue
    }
    if (!entry.name.endsWith('.blood') || entry.name.endsWith('_tests.blood')) continue
    const stem = entry.name.slice(0, -'.blood'.length)
    if (!/^([a-z][a-z0-9_]*|\[[a-z][a-z0-9_]*\])$/.test(stem)) {
      throw new Error(`invalid route file segment: ${entry.name}`)
    }
    const relSegs = [...prefix, stem]
    const rawSegs = stem === 'index' ? prefix : relSegs
    let paramCount = 0
    let staticCount = 0
    const pathSegs = rawSegs.map((seg) => {
      const m = seg.match(/^\[([a-z][a-z0-9_]*)\]$/)
      if (m) {
        paramCount++
        return `:${m[1]}`
      }
      staticCount++
      return seg
    })
    const filePath = join(fullDir, entry.name)
    const src = readFileSync(filePath, 'utf8')
    const nsMatch = src.match(/^\s*namespace\s+([a-z][a-z0-9_.]*)/m)
    if (!nsMatch) throw new Error(`route file missing namespace declaration: ${relSegs.join('/')}.blood`)
    const path = pathSegs.length === 0 ? '/' : `/${pathSegs.join('/')}`
    out.push({
      route: relSegs.join('/'),
      namespace: nsMatch[1],
      path,
      paramCount,
      staticCount,
    })
  }
  return out.sort((a, b) => {
    if (a.paramCount !== b.paramCount) return a.paramCount - b.paramCount
    if (a.staticCount !== b.staticCount) return b.staticCount - a.staticCount
    return a.path.localeCompare(b.path)
  })
}

export function generate() {
  const actors = names('app/actors')
  for (const name of actors) {
    if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error(`file name must be a Blood identifier: ${name}`)
  }
  const routeEntries = discoverRoutes()
  const routes = routeEntries.map((r) => r.route)
  const routePatterns = routeEntries.map((r) => r.path)
  const migrations = validateMigrations()
  const envKeys = [...readFileSync(join(root, 'app/env.blood'), 'utf8').matchAll(/^\s+pub (\w+):/gm)].map((m) => m[1])
  if (!routeEntries.some((r) => r.path === '/')) throw new Error('app/routes/index.blood is required')
  const actorQueries = Object.fromEntries(actors.map((a) => [a, parseActorQueries(a)]))
  const actorActions = Object.fromEntries(actors.map((a) => [a, parseActorActions(a)]))
  const queriesManifest = Object.fromEntries(actors.map((a) => [a, actorQueries[a].map((q) => q.name)]))
  const queryMeta = Object.fromEntries(
    actors.map((a) => [a, Object.fromEntries(actorQueries[a].map((q) => [q.name, { readsState: q.readsState }]))]),
  )
  const loadedSchema = loadSchemaFile(root)
  const schemaManifest =
    loadedSchema.schema && loadedSchema.diagnostics.length === 0
      ? {
          tables: Object.fromEntries(
            loadedSchema.schema.tables.map((t) => [t.name, t.columns.map((c) => c.name)]),
          ),
        }
      : { tables: {} }
  const actionsManifest = Object.fromEntries(actors.map((a) => [a, actorActions[a].map((q) => q.name)]))
  const hasCrons = existsSync(join(root, 'app/crons.blood'))
  mkdirSync(join(root, 'gen'), { recursive: true })
  writeFileSync(
    join(root, 'gen/manifest.json'),
    JSON.stringify(
      { actors, routes, routePatterns, envKeys, migrations, queries: queriesManifest, queryMeta, schema: schemaManifest, actions: actionsManifest, hasCrons },
      null,
      2,
    ),
  )
  if (loadedSchema.schema && loadedSchema.diagnostics.length === 0) {
    writeFileSync(join(root, 'gen/db.blood'), generateDbBlood(loadedSchema.schema))
  }
  for (const actor of actors) {
    const queries = actorQueries[actor]
    const queryFns = queries
      .map((q) =>
        q.argType
          ? `pub fn ${q.name}(mut cx: stack.ViewContext, key: str, args: ${q.argType}) -> stack.QueryState<${q.returnType}> {
    cx.subscribe<${q.returnType}>("${actor}", key.clone(), "${q.name}", std.json.encode(args))
}

pub fn read_${q.name}(store: stack.OptimisticStore, key: str, args: ${q.argType}) -> Option<${q.returnType}> {
    store.read<${q.returnType}>("${actor}", key.clone(), "${q.name}", std.json.encode(args))
}

pub fn write_${q.name}(mut store: stack.OptimisticStore, key: str, args: ${q.argType}, value: ${q.returnType}) {
    store.write<${q.returnType}>("${actor}", key.clone(), "${q.name}", std.json.encode(args), value)
}`
          : `pub fn ${q.name}(mut cx: stack.ViewContext, key: str) -> stack.QueryState<${q.returnType}> {
    cx.subscribe<${q.returnType}>("${actor}", key.clone(), "${q.name}", "")
}

pub fn read_${q.name}(store: stack.OptimisticStore, key: str) -> Option<${q.returnType}> {
    store.read<${q.returnType}>("${actor}", key.clone(), "${q.name}", "")
}

pub fn write_${q.name}(mut store: stack.OptimisticStore, key: str, value: ${q.returnType}) {
    store.write<${q.returnType}>("${actor}", key.clone(), "${q.name}", "", value)
}`,
      )
      .join('\n\n')
    writeFileSync(
      join(root, `gen/api_${actor}.blood`),
      `namespace api.${actor}

${queryFns}${queryFns ? '\n\n' : ''}pub fn mutate(mut app: bloodui.App, key: str, action: actors.${actor}.Action) -> bool {
    stack.mutate<actors.${actor}.Action>(mut app, "${actor}", key.clone(), action)
}

pub fn mutate_with(
    mut app: bloodui.App, key: str, action: actors.${actor}.Action, patch: fn(mut stack.OptimisticStore, str),
) -> bool {
    stack.mutate_with<actors.${actor}.Action>(mut app, "${actor}", key.clone(), action, patch)
}

pub fn action(key: str, action: actors.${actor}.Action) -> stack.MutationCall {
    stack.MutationCall { actor: "${actor}", key: key.clone(), action: std.json.encode(action), optimistic: [] }
}
`,
    )
  }
  const queryDispatchArms = actors
    .map((a) => {
      const qs = actorQueries[a]
      const arms = qs
        .map((q) =>
          q.argType
            ? `            "${q.name}" => stack.run_query<actors.${a}.State, ${q.argType}, ${q.returnType}>(req, actors.${a}.init, actors.${a}.query_${q.name})`
            : `            "${q.name}" => stack.run_query_noargs<actors.${a}.State, ${q.returnType}>(req, actors.${a}.init, actors.${a}.query_${q.name})`,
        )
        .join('\n')
      return `        "${a}" => match req.query_name {
${arms}${arms ? '\n' : ''}            _ => stack.refuse_diag("unknown_query", "unknown query: \${req.actor}.\${req.query_name}", req.actor.clone(), req.key.clone())
        }`
    })
    .join('\n')
  const actionDispatchArms = actors
    .map((a) => {
      const acts = actorActions[a]
      const arms = acts
        .map((act) =>
          act.argType
            ? `            "${act.name}" => stack.run_action<${act.argType}, ${act.returnType}>(req, actors.${a}.action_${act.name})`
            : `            "${act.name}" => stack.run_action_noargs<${act.returnType}>(req, actors.${a}.action_${act.name})`,
        )
        .join('\n')
      return `        "${a}" => match req.action_name {
${arms}${arms ? '\n' : ''}            _ => stack.refuse_diag("unknown_action", "unknown action: \${req.actor}.\${req.action_name}", req.actor.clone(), req.key.clone())
        }`
    })
    .join('\n')
  const cronsArm = hasCrons
    ? `    if req.actor == "__crons" {
        return stack.run_crons(crons.register)
    }`
    : `    if req.actor == "__crons" {
        return stack.Response {
            ok: true,
            error: "",
            state: "[]",
            writes: [],
            pending_query: .None,
            pending_call: .None,
            diagnostic: .None,
        }
    }`
  writeFileSync(
    join(root, 'gen/server.blood'),
    `namespace gen.server

priv fn dispatch_query(req: stack.Request) -> stack.Response {
    match req.actor {
${queryDispatchArms}
        _ => stack.refuse_diag("unknown_actor", "unknown actor: \${req.actor}", req.actor.clone(), req.key.clone())
    }
}

priv fn dispatch_action(req: stack.Request) -> stack.Response {
    match req.actor {
${actionDispatchArms}
        _ => stack.refuse_diag("unknown_actor", "unknown actor: \${req.actor}", req.actor.clone(), req.key.clone())
    }
}

priv fn dispatch(req: stack.Request) -> stack.Response {
    if req.actor == "__schema" {
        return stack.Response {
            ok: true,
            error: "",
            state: std.json.encode(stack.schema_ddl(db.schema())),
            writes: [],
            pending_query: .None,
            pending_call: .None,
            diagnostic: .None,
        }
    }
${cronsArm}
    if req.action_name != "" {
        return dispatch_action(req)
    }
    if req.query_name != "" {
        return dispatch_query(req)
    }
    match req.actor {
${actors.map((a) => `        "${a}" => stack.run<actors.${a}.State, actors.${a}.Action>(req, actors.${a}.init, actors.${a}.handle)`).join('\n')}
        _ => stack.refuse_diag("unknown_actor", "unknown actor: \${req.actor}", req.actor.clone(), req.key.clone())
    }
}

@export("stack_server")
pub fn stack_server(input: [u8], mut out: [u8]) -> u32 {
    let parsed: Option<stack.Request> = try { std.json.decode<stack.Request>(std.text.from_utf8_slice(input)?)? }
    let response = if parsed is .Some(req) { dispatch(req) } else { stack.refuse_diag("invalid_request", "failed to decode server request", "", "") }
    stack.reply(std.json.encode(response), mut out)
}
`,
  )
  writeFileSync(
    join(root, 'gen/native.blood'),
    `namespace gen.native

priv fn run_route(
    mut native: bloodui.NativeApp, window: bloodui.WindowId, mut session: stack.SyncSession, cfg: stack.NativeConfig, path: str,
) -> stack.RouteExit needs { http.Client, ui.WindowHost, std.sys.Net, std.sys.Poll, std.sys.Clock, std.sys.Random, std.sys.TlsRoots, http.HostLookup, std.os.Libc } {
${routeEntries
  .map(({ namespace, path, paramCount }) =>
    paramCount > 0
      ? `    if stack.match_route("${path}", path) is .Some(params) {
        return stack.run_native_route_with_params(mut native, window, mut session, cfg, params, ${namespace}.view, ${namespace}.keymap)
    }`
      : `    if stack.match_route("${path}", path) is .Some(_) {
        return stack.run_native_route(mut native, window, mut session, cfg, ${namespace}.view, ${namespace}.keymap)
    }`,
  )
  .join('\n')}
    stack.RouteExit.Failed
}

pub fn main() {
    provide { std.sys.Host, std.os.Libc, http.DnsLookup, http.ClientFetch(stack.fetch_config()), ui.WindowHost } {
        let cfg = stack.NativeConfig {
            base: stack.env_or("STACK_URL", "http://127.0.0.1:8787"),
            token: stack.env_or("STACK_TOKEN", ""),
            key: stack.env_or("STACK_KEY", "main"),
        }
        let path = stack.env_or("STACK_ROUTE", "/")
        let native = bloodui.NativeApp.new()
        let opened: Option<bloodui.WindowId> = try { native.open_window(stack.window_options())? }
        let ok = if opened is .Some(window) {
            if stack.open_sync(cfg) is .Some(session) {
                let running = true
                let healthy = true
                while running {
                    match run_route(mut native, window, mut session, cfg, path) {
                        .Closed => running = false
                        .Navigate(next_path) => path = move next_path
                        .Failed => {
                            healthy = false
                            running = false
                        }
                    }
                }
                stack.close_sync(move session)
                healthy
            } else {
                false
            }
        } else {
            false
        }
        let _ = bloodui.NativeApp.close(move native)
        if !ok { stack.native_error() }
    }
}
`,
  )
  writeFileSync(
    join(root, 'gen/client.blood'),
    `namespace gen.client

priv fn route(req: stack.ClientRequest) -> stack.ClientResponse {
${routeEntries
  .map(({ namespace, path, paramCount }) =>
    paramCount > 0
      ? `    if stack.match_route("${path}", req.path) is .Some(params) {
        return stack.run_route_with_params(req, params, ${namespace}.view, ${namespace}.keymap)
    }`
      : `    if stack.match_route("${path}", req.path) is .Some(_) {
        return stack.run_route(req, ${namespace}.view, ${namespace}.keymap)
    }`,
  )
  .join('\n')}
    stack.client_refuse("not_found")
}

@export("stack_client")
pub fn stack_client(input: [u8], mut out: [u8]) -> u32 {
    let parsed: Option<stack.ClientRequest> = try { std.json.decode<stack.ClientRequest>(std.text.from_utf8_slice(input)?)? }
    let response = if parsed is .Some(req) { route(req) } else { stack.client_refuse("invalid_request") }
    stack.reply(std.json.encode(response), mut out)
}
`,
  )
}

export function bloodEnv(): Record<string, string> {
  const env: Record<string, string> = { ...(process.env as Record<string, string>), BLOOD_TOOLCHAIN_AUTO: '1' }
  env.PATH = `${join(homedir(), '.blood/toolchains/v0.0.25')}:${env.PATH}:${join(homedir(), '.blood/bin')}`
  if (!env.BLOOD_WASM_LD && !Bun.which('wasm-ld')) {
    const sysroot = Bun.spawnSync(['rustc', '--print', 'sysroot']).stdout.toString().trim()
    const host = Bun.spawnSync(['rustc', '-vV']).stdout.toString().match(/host: (\S+)/)?.[1]
    const bundled = `${sysroot}/lib/rustlib/${host}/bin/gcc-ld/wasm-ld`
    if (existsSync(bundled)) env.BLOOD_WASM_LD = bundled
  }
  if (!env.BLOOD_CC && Bun.which('clang-19')) env.BLOOD_CC = 'clang-19'
  return env
}

export function normalizeBloodDiagnostics(rawStdout: string, rawStderr: string): Diagnostic[] {
  const out: Diagnostic[] = []
  const parsePayload = (text: string) => {
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('{')) continue
      try {
        const parsed = JSON.parse(trimmed) as {
          diagnostics?: Array<{
            severity?: string
            code?: string
            message?: string
            file?: string
            path?: string
            line?: number
            column?: number
            span?: { file?: string; line?: number; column?: number }
          }>
          error?: string
          message?: string
          code?: string
        }
        if (Array.isArray(parsed.diagnostics)) {
          for (const d of parsed.diagnostics) {
            if (typeof d === 'string') {
              const firstLine = d.split('\n')[0] ?? d
              const m = firstLine.match(/^\[[^\]]+\]\s+(?:rejected\s+)?([a-z0-9_]+):\s+(.+?)(?:\s+\([^)]+\))?\s+at\s+([^:\s]+):(\d+):(\d+)(?:\s+\(expr\s+\d+\))?$/i)
              if (m) {
                out.push({
                  source: 'compiler',
                  severity: 'error',
                  code: m[1],
                  message: m[2],
                  file: m[3],
                  line: Number(m[4]),
                  column: Number(m[5]),
                })
              } else {
                out.push({
                  source: 'compiler',
                  severity: 'error',
                  code: 'compiler_error',
                  message: firstLine,
                })
              }
              continue
            }
            const sev = d.severity === 'warning' ? 'warning' : d.severity === 'advice' ? 'advice' : 'error'
            out.push({
              source: 'compiler',
              severity: sev,
              code: d.code ?? 'compiler_error',
              message: d.message ?? 'compilation failed',
              file: d.file ?? d.path ?? d.span?.file,
              line: d.line ?? d.span?.line,
              column: d.column ?? d.span?.column,
            })
          }
        } else if (parsed.error || parsed.message) {
          out.push({
            source: 'compiler',
            severity: 'error',
            code: parsed.code ?? 'compiler_error',
            message: parsed.message ?? parsed.error ?? 'compilation failed',
          })
        }
      } catch {
        continue
      }
    }
  }
  parsePayload(rawStdout)
  parsePayload(rawStderr)
  if (out.length === 0) {
    const fallback = (rawStderr || rawStdout).trim()
    if (fallback) {
      out.push({ source: 'compiler', severity: 'error', code: 'compiler_error', message: fallback })
    }
  }
  return out
}

export async function runBloodCheck(jsonMode: boolean): Promise<{ ok: boolean; diagnostics: Diagnostic[] }> {
  const proc = Bun.spawn(['blood', 'check', '--json'], {
    cwd: root,
    env: bloodEnv(),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  const diagnostics = code === 0 ? [] : normalizeBloodDiagnostics(stdout, stderr)
  if (jsonMode) {
    console.log(JSON.stringify({ ok: code === 0, stage: 'check', diagnostics }))
  } else if (code !== 0) {
    for (const d of diagnostics) {
      const loc = d.file ? `${d.file}${d.line ? `:${d.line}${d.column ? `:${d.column}` : ''}` : ''}: ` : ''
      console.error(`[${d.source}:${d.code}] ${loc}${d.message}`)
    }
  }
  return { ok: code === 0, diagnostics }
}

export async function sh(cmd: string[], env = bloodEnv()) {
  const child = Bun.spawn(cmd, { cwd: root, env, stdio: ['inherit', 'inherit', 'inherit'] })
  if ((await child.exited) !== 0) throw new Error(`failed: ${cmd.join(' ')}`)
}

async function runBloodBuildTarget(
  stage: string,
  args: string[],
  jsonMode = false,
): Promise<{ ok: boolean; diagnostics: Diagnostic[] }> {
  const proc = Bun.spawn(
    ['blood', 'build', ...args, ...(jsonMode ? ['--json'] : [])],
    { cwd: root, env: bloodEnv(), stdout: 'pipe', stderr: 'pipe' },
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code !== 0) {
    const diagnostics = normalizeBloodDiagnostics(stdout, stderr)
    if (jsonMode) {
      console.log(JSON.stringify({ ok: false, stage, diagnostics }))
    } else {
      if (stderr) process.stderr.write(stderr)
      if (stdout) process.stdout.write(stdout)
    }
    return { ok: false, diagnostics }
  }
  if (!jsonMode) {
    if (stdout) process.stdout.write(stdout)
    if (stderr) process.stderr.write(stderr)
  }
  return { ok: true, diagnostics: [] }
}

async function buildWasm(jsonMode = false, emitSuccess = true): Promise<{ ok: boolean; diagnostics: Diagnostic[] }> {
  for (const side of ['server', 'client']) {
    const result = await runBloodBuildTarget(
      `build:${side}`,
      [`gen.${side}`, '--target', 'wasm32', '--emit', 'cdylib', '-o', `gen/${side}.wasm`],
      jsonMode,
    )
    if (!result.ok) return result
  }
  if (jsonMode && emitSuccess) {
    console.log(JSON.stringify({ ok: true, stage: 'build', diagnostics: [] }))
  }
  return { ok: true, diagnostics: [] }
}

async function buildNative(jsonMode = false): Promise<{ ok: boolean; diagnostics: Diagnostic[] }> {
  return runBloodBuildTarget('build:native', ['gen.native.main', '-o', 'gen/native'], jsonMode)
}

export async function startEngine(name: string, port: number) {
  const running = Bun.spawnSync(['docker', 'inspect', '-f', '{{.State.Running}}', name]).stdout.toString().trim()
  if (running === 'false') await sh(['docker', 'start', name])
  if (running === '') {
    const dc = 'RIVET__TOPOLOGY__DATACENTERS__DEFAULT'
    const settings = {
      RIVET__GUARD__PORT: `${port}`,
      RIVET__FILE_SYSTEM__PATH: '/data',
      RIVET__TOPOLOGY__DATACENTER_LABEL: '1',
      [`${dc}__DATACENTER_LABEL`]: '1',
      [`${dc}__IS_LEADER`]: 'true',
      [`${dc}__PUBLIC_URL`]: `http://127.0.0.1:${port}`,
      [`${dc}__PEER_URL`]: 'http://127.0.0.1:6421',
    }
    await sh([
      'docker', 'run', '-d', '--name', name, '--add-host=host.docker.internal:host-gateway',
      '-p', `127.0.0.1:${port}:${port}`, '-v', `${name}:/data`,
      ...Object.entries(settings).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
      'rivetdev/engine:2.3.1',
    ])
  }
  for (let i = 0; i < 120; i++) {
    if (await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false)) return
    await Bun.sleep(500)
  }
  throw new Error('rivet engine did not become healthy')
}

export type Ports = { engine: number; runner: number; gateway: number }

export async function startHost(ports: Ports, extra: Record<string, string> = {}) {
  const url = `http://127.0.0.1:${ports.gateway}`
  if (await fetch(`${url}/health`).then(() => true, () => false)) throw new Error(`port ${ports.gateway} is already in use`)
  const jsonHost = extra.STACK_JSON === '1' || process.env.STACK_JSON === '1'
  const child = Bun.spawn(['bun', join(root, 'host/host.ts')], {
    cwd: root,
    env: {
      ...process.env,
      ...extra,
      STACK_PORT: String(ports.gateway),
      STACK_RUNNER_PORT: String(ports.runner),
      RIVET_ENDPOINT: `http://default:admin@127.0.0.1:${ports.engine}`,
    },
    stdio: ['ignore', jsonHost ? 'ignore' : 'inherit', 'inherit'],
  })
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) throw new Error('host exited during startup')
    if (await fetch(`${url}/health`).then((r) => r.ok, () => false)) return { url, child }
    await Bun.sleep(500)
  }
  child.kill()
  throw new Error('host did not become healthy')
}

async function runDev(jsonMode: boolean) {
  const ports = { engine: 6420, runner: 6421, gateway: 8787 }
  const sqlDiags = checkProjectSql(root)
  if (sqlDiags.length > 0) {
    if (jsonMode) console.log(JSON.stringify({ ok: false, stage: 'check', diagnostics: sqlDiags }))
    else for (const d of sqlDiags) console.error(`[${d.source}:${d.code}] ${d.file ? `${d.file}:${d.line ?? 0}: ` : ''}${d.message}`)
    throw new Error('initial sql check failed')
  }
  const initial = await buildWasm(jsonMode)
  if (!initial.ok) throw new Error('initial wasm build failed')
  await startEngine('blood-stack-dev', ports.engine)
  const hostExtra: Record<string, string> = jsonMode ? { STACK_DEV: '1', STACK_JSON: '1' } : { STACK_DEV: '1' }
  let current = await startHost(ports, hostExtra)
  if (jsonMode) {
    console.log(JSON.stringify({ ok: true, stage: 'ready', url: current.url }))
  } else {
    console.log(`web:    ${current.url}\nnative: bun run build && STACK_URL=${current.url} ./gen/native\nwatching app/, stack/, host/, web/ for changes...`)
  }
  let rebuilding = false
  let pending: 'wasm' | 'host' | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  const trigger = async (kind: 'wasm' | 'host') => {
    if (rebuilding) {
      pending = pending === 'wasm' || kind === 'wasm' ? 'wasm' : 'host'
      return
    }
    rebuilding = true
    try {
      if (kind === 'wasm') {
        generate()
        const sqlDiags = checkProjectSql(root)
        if (sqlDiags.length > 0) {
          if (jsonMode) console.log(JSON.stringify({ ok: false, stage: 'check', diagnostics: sqlDiags }))
          else for (const d of sqlDiags) console.error(`[${d.source}:${d.code}] ${d.file ? `${d.file}:${d.line ?? 0}: ` : ''}${d.message}`)
          return
        }
        const checked = await runBloodCheck(jsonMode)
        if (!checked.ok) return
        const built = await buildWasm(jsonMode)
        if (!built.ok) return
      }
      current.child.kill()
      await current.child.exited
      current = await startHost(ports, hostExtra)
      if (jsonMode) {
        console.log(JSON.stringify({ ok: true, stage: 'reload', url: current.url }))
      } else {
        console.log(`reloaded ${current.url}`)
      }
    } catch (err) {
      const diag: Diagnostic = {
        source: 'cli',
        severity: 'error',
        code: 'dev_reload_failed',
        message: err instanceof Error ? err.message : String(err),
      }
      if (jsonMode) console.log(JSON.stringify({ ok: false, stage: 'reload', diagnostics: [diag] }))
      else console.error(`[cli:dev_reload_failed] ${diag.message}`)
    } finally {
      rebuilding = false
      if (pending) {
        const next = pending
        pending = null
        void trigger(next)
      }
    }
  }

  const schedule = (kind: 'wasm' | 'host') => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      void trigger(kind)
    }, 200)
  }

  const watchers = [
    ...['app', 'stack'].map((dir) =>
      watch(join(root, dir), { recursive: true }, (_event, filename) => {
        if (!filename) return
        if (filename.endsWith('.blood') || filename.endsWith('.sql')) schedule('wasm')
      }),
    ),
    watch(join(root, 'host'), { recursive: true }, (_event, filename) => {
      if (filename?.endsWith('.ts')) schedule('host')
    }),
  ]

  await new Promise<void>((done) => {
    const shutdown = () => {
      if (timer) clearTimeout(timer)
      for (const w of watchers) w.close()
      current.child.kill()
      done()
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
  })
  await current.child.exited
}

function collectBloodFiles(dir: string): string[] {
  const full = join(root, dir)
  if (!existsSync(full)) return []
  const out: string[] = []
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    const rel = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...collectBloodFiles(rel))
    } else if (entry.name.endsWith('.blood') && !entry.name.endsWith('_tests.blood')) {
      out.push(rel)
    }
  }
  return out.sort()
}

export function verifyEnvSeparation(checkWasm = false): Diagnostic[] {
  const diagnostics: Diagnostic[] = []
  const envKeys = [...readFileSync(join(root, 'app/env.blood'), 'utf8').matchAll(/^\s+pub (\w+):/gm)].map((m) => m[1])
  for (const rel of collectBloodFiles('app/routes')) {
    const src = readFileSync(join(root, rel), 'utf8')
    const lines = src.split('\n')
    for (let i = 0; i < lines.length; i++) {
      if (/\b(?:env|middleware)\.[A-Za-z_][A-Za-z0-9_]*/.test(lines[i])) {
        diagnostics.push({
          source: 'cli',
          severity: 'error',
          code: 'client_secret_leak',
          message: `route file must not reference server env or middleware`,
          file: rel,
          line: i + 1,
        })
      }
    }
  }
  if (checkWasm) {
    const wasmPath = join(root, 'gen/client.wasm')
    if (existsSync(wasmPath)) {
      const wasm = readFileSync(wasmPath)
      for (const key of envKeys) {
        if (wasm.includes(key)) {
          diagnostics.push({
            source: 'cli',
            severity: 'error',
            code: 'client_secret_leak',
            message: `gen/client.wasm contains server env key ${key}`,
            file: 'gen/client.wasm',
          })
        }
        const secretVal = process.env[key]
        if (secretVal && secretVal.length >= 6 && wasm.includes(secretVal)) {
          diagnostics.push({
            source: 'cli',
            severity: 'error',
            code: 'client_secret_leak',
            message: `gen/client.wasm contains runtime value of server env key ${key}`,
            file: 'gen/client.wasm',
          })
        }
      }
    }
  }
  return diagnostics
}

export async function runDeploy(args: string[], jsonMode: boolean): Promise<{ ok: boolean; diagnostics: Diagnostic[] }> {
  const dryRun = args.includes('--dry-run')
  const allowLocal = args.includes('--allow-local')
  const allowAnonymous = args.includes('--allow-anonymous')
  const diagnostics: Diagnostic[] = []

  const sqlDiags = checkProjectSql(root)
  if (sqlDiags.length > 0) {
    diagnostics.push(...sqlDiags)
  }

  const checked = await runBloodCheck(false)
  if (!checked.ok) {
    diagnostics.push(...checked.diagnostics)
  }

  const built = await buildWasm(false, false)
  if (!built.ok) {
    diagnostics.push(...built.diagnostics)
  }

  diagnostics.push(...verifyEnvSeparation(true))

  const rawEndpoint = process.env.RIVET_ENDPOINT ?? ''
  let parsedEndpoint: URL | null = null
  if (!rawEndpoint) {
    diagnostics.push({
      source: 'cli',
      severity: 'error',
      code: 'missing_rivet_endpoint',
      message: 'RIVET_ENDPOINT must be set for deploy (e.g. https://<namespace>:<token>@api.rivet.gg)',
    })
  } else {
    try {
      parsedEndpoint = new URL(rawEndpoint)
      const isLocal = parsedEndpoint.hostname === '127.0.0.1' || parsedEndpoint.hostname === 'localhost'
      if (isLocal && !allowLocal) {
        diagnostics.push({
          source: 'cli',
          severity: 'error',
          code: 'local_rivet_endpoint',
          message: 'RIVET_ENDPOINT points to localhost; pass --allow-local to override',
        })
      }
      if (decodeURIComponent(parsedEndpoint.password) === 'admin' && !allowLocal) {
        diagnostics.push({
          source: 'cli',
          severity: 'error',
          code: 'default_rivet_token',
          message: 'RIVET_ENDPOINT uses the default dev token; configure a production Rivet Cloud token',
        })
      }
    } catch {
      diagnostics.push({
        source: 'cli',
        severity: 'error',
        code: 'invalid_rivet_endpoint',
        message: 'RIVET_ENDPOINT is not a valid URL',
      })
    }
  }

  const runnerUrl = process.env.STACK_RUNNER_URL ?? ''
  if (!runnerUrl) {
    diagnostics.push({
      source: 'cli',
      severity: 'error',
      code: 'missing_runner_url',
      message: 'STACK_RUNNER_URL must be set to the public URL of your host (e.g. https://app.example.com)',
    })
  } else if (!runnerUrl.startsWith('https://') && !allowLocal) {
    diagnostics.push({
      source: 'cli',
      severity: 'error',
      code: 'insecure_runner_url',
      message: 'STACK_RUNNER_URL must use https:// in production (pass --allow-local to override)',
    })
  }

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
  const effectiveToken = process.env.STACK_AUTH_TOKEN || deploySecrets.STACK_AUTH_TOKEN || ''
  const effectiveSecret = process.env.STACK_AUTH_SECRET || deploySecrets.STACK_AUTH_SECRET || ''
  const effectiveUsersRaw = process.env.STACK_USERS || deploySecrets.STACK_USERS || ''
  let hasValidUsers = false
  if (effectiveUsersRaw) {
    try {
      const parsedUsers = JSON.parse(effectiveUsersRaw)
      hasValidUsers =
        Array.isArray(parsedUsers) &&
        parsedUsers.some(
          (u) =>
            u &&
            typeof u === 'object' &&
            typeof (u as { username?: unknown }).username === 'string' &&
            Boolean((u as { username: string }).username) &&
            typeof (u as { password?: unknown }).password === 'string' &&
            Boolean((u as { password: string }).password),
        )
    } catch {}
  }
  const hasAuth = Boolean(effectiveToken) || (Boolean(effectiveSecret) && hasValidUsers)
  if (!hasAuth && !allowAnonymous) {
    diagnostics.push({
      source: 'cli',
      severity: 'error',
      code: 'missing_auth_config',
      message:
        'configure STACK_AUTH_TOKEN or both STACK_AUTH_SECRET and non-empty STACK_USERS (via env or secret store) before deploying, or pass --allow-anonymous',
    })
  }

  if (diagnostics.length > 0) {
    if (jsonMode) {
      console.log(JSON.stringify({ ok: false, stage: 'deploy', dryRun, diagnostics }))
    } else {
      for (const d of diagnostics) console.error(`[${d.source}:${d.code}] ${d.message}`)
    }
    return { ok: false, diagnostics }
  }

  const manifest = JSON.parse(readFileSync(join(root, 'gen/manifest.json'), 'utf8')) as {
    actors: string[]
    routes: string[]
    routePatterns: string[]
    migrations: string[]
  }
  const namespace = decodeURIComponent(parsedEndpoint!.username) || 'default'
  const token = decodeURIComponent(parsedEndpoint!.password)
  const origin = parsedEndpoint!.origin
  const maxConcurrent = Number(process.env.STACK_MAX_CONCURRENT_ACTORS ?? 100)
  const minRunners = Number(process.env.STACK_MIN_RUNNERS ?? 1)
  const maxRunners = Number(process.env.STACK_MAX_RUNNERS ?? 10)
  const runnerHeaders = process.env.STACK_RUNNER_HEADERS
    ? (JSON.parse(process.env.STACK_RUNNER_HEADERS) as Record<string, string>)
    : {}
  const serverless = {
    url: `${runnerUrl.replace(/\/$/, '')}/api/rivet`,
    headers: runnerHeaders,
    request_lifespan: 900,
    drain_grace_period: 60,
    max_concurrent_actors: maxConcurrent,
    slots_per_runner: maxConcurrent,
    min_runners: minRunners,
    max_runners: maxRunners,
    runners_margin: 0,
  }

  const deployDir = join(root, 'gen/deploy')
  mkdirSync(deployDir, { recursive: true })
  const serverHash = new Bun.CryptoHasher('sha256').update(readFileSync(join(root, 'gen/server.wasm'))).digest('hex')
  const clientHash = new Bun.CryptoHasher('sha256').update(readFileSync(join(root, 'gen/client.wasm'))).digest('hex')

  const runnerConfig = {
    namespace,
    endpoint: origin,
    actors: manifest.actors,
    serverless,
  }
  writeFileSync(join(deployDir, 'rivet-runner.json'), JSON.stringify(runnerConfig, null, 2))

  const dockerfile = `FROM oven/bun:1-slim
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY host ./host
COPY web ./web
COPY app/db/migrations ./app/db/migrations
COPY gen/server.wasm gen/client.wasm gen/manifest.json ./gen/
ENV STACK_PROD=1
ENV STACK_HOST=0.0.0.0
ENV STACK_PORT=8787
ENV STACK_RUNNER_PORT=6421
EXPOSE 8787 6421
CMD ["bun", "host/host.ts"]
`
  writeFileSync(join(deployDir, 'Dockerfile'), dockerfile)

  const deployManifest = {
    target: 'rivet-cloud',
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

  const artifacts = ['gen/deploy/rivet-runner.json', 'gen/deploy/Dockerfile', 'gen/deploy/deploy.json']

  if (!dryRun) {
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
    const dcRes = await fetch(`${origin}/datacenters?namespace=${encodeURIComponent(namespace)}`, { headers })
    if (!dcRes.ok) {
      const diag: Diagnostic = {
        source: 'cli',
        severity: 'error',
        code: 'rivet_connect_failed',
        message: `failed to reach Rivet endpoint ${origin}: HTTP ${dcRes.status}`,
      }
      if (jsonMode) console.log(JSON.stringify({ ok: false, stage: 'deploy', dryRun, diagnostics: [diag] }))
      else console.error(`[cli:${diag.code}] ${diag.message}`)
      return { ok: false, diagnostics: [diag] }
    }
    const listed = (await dcRes.json()) as { datacenters?: { name: string }[] }
    const dcNames = listed.datacenters?.map((dc) => dc.name) ?? ['default']
    const putRes = await fetch(`${origin}/runner-configs/default?namespace=${encodeURIComponent(namespace)}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ datacenters: Object.fromEntries(dcNames.map((dc) => [dc, { serverless }])) }),
    })
    if (!putRes.ok) {
      const diag: Diagnostic = {
        source: 'cli',
        severity: 'error',
        code: 'runner_registration_failed',
        message: `runner registration failed: HTTP ${putRes.status} ${await putRes.text()}`,
      }
      if (jsonMode) console.log(JSON.stringify({ ok: false, stage: 'deploy', dryRun, diagnostics: [diag] }))
      else console.error(`[cli:${diag.code}] ${diag.message}`)
      return { ok: false, diagnostics: [diag] }
    }
  }

  if (jsonMode) {
    console.log(JSON.stringify({ ok: true, stage: 'deploy', dryRun, endpoint: origin, namespace, artifacts, diagnostics: [] }))
  } else {
    console.log(
      `${dryRun ? 'dry-run deploy ready' : 'deployed runner config'} (${origin}, namespace=${namespace})\nartifacts: ${artifacts.join(', ')}`,
    )
  }
  return { ok: true, diagnostics: [] }
}

async function main(args: string[]) {
  const jsonMode = args.includes('--json') || process.env.STACK_JSON === '1'
  const command = args.find((a) => !a.startsWith('-'))
  generate()
  if (command === 'check') {
    const sqlDiags = checkProjectSql(root)
    const sepDiags = verifyEnvSeparation(false)
    const preDiags = [...sqlDiags, ...sepDiags]
    const result = await runBloodCheck(false)
    const allDiags = [...preDiags, ...result.diagnostics]
    const ok = result.ok && preDiags.length === 0
    if (jsonMode) {
      console.log(JSON.stringify({ ok, stage: 'check', diagnostics: allDiags }))
    } else if (!ok) {
      for (const d of allDiags) {
        const loc = d.file ? `${d.file}${d.line ? `:${d.line}${d.column ? `:${d.column}` : ''}` : ''}: ` : ''
        console.error(`[${d.source}:${d.code}] ${loc}${d.message}`)
      }
    }
    if (!ok) process.exit(1)
  } else if (command === 'build') {
    const sqlDiags = checkProjectSql(root)
    if (sqlDiags.length > 0) {
      if (jsonMode) console.log(JSON.stringify({ ok: false, stage: 'build', diagnostics: sqlDiags }))
      else {
        for (const d of sqlDiags) {
          const loc = d.file ? `${d.file}${d.line ? `:${d.line}${d.column ? `:${d.column}` : ''}` : ''}: ` : ''
          console.error(`[${d.source}:${d.code}] ${loc}${d.message}`)
        }
      }
      process.exit(1)
    }
    const built = await buildWasm(jsonMode, false)
    if (!built.ok) process.exit(1)
    const sepDiags = verifyEnvSeparation(true)
    if (sepDiags.length > 0) {
      if (jsonMode) console.log(JSON.stringify({ ok: false, stage: 'build', diagnostics: sepDiags }))
      else for (const d of sepDiags) console.error(`[${d.source}:${d.code}] ${d.message}`)
      process.exit(1)
    }
    const nativeBuilt = await buildNative(jsonMode)
    if (!nativeBuilt.ok) process.exit(1)
    if (jsonMode) {
      console.log(JSON.stringify({ ok: true, stage: 'build', diagnostics: [] }))
    }
  } else if (command === 'db') {
    const sub = args.filter((a) => !a.startsWith('-'))[1]
    const loaded = loadSchemaFile(root)
    if (!loaded.schema) {
      const diag: Diagnostic = {
        source: 'db',
        severity: 'error',
        code: 'schema_not_found',
        message: 'app/db/schema.blood not found',
        file: 'app/db/schema.blood',
      }
      if (jsonMode) console.log(JSON.stringify({ ok: false, stage: 'db', diagnostics: [diag] }))
      else console.error(`[db:schema_not_found] ${diag.message}`)
      process.exit(1)
    }
    if (loaded.diagnostics.length > 0) {
      if (jsonMode) console.log(JSON.stringify({ ok: false, stage: 'db', diagnostics: loaded.diagnostics }))
      else for (const d of loaded.diagnostics) console.error(`[${d.source}:${d.code}] ${d.message}`)
      process.exit(1)
    }
    const migrationsDir = join(root, 'app/db/migrations')
    if (sub === 'diff') {
      const diff = diffSchemaMigrations(loaded.schema, migrationsDir)
      if (jsonMode) {
        console.log(JSON.stringify({ ok: true, stage: 'db:diff', ...diff }))
      } else {
        if (diff.inSync) {
          console.log('schema and migrations are in sync')
        } else {
          for (const stmt of diff.statements) console.log(stmt)
          for (const d of diff.diagnostics) console.error(`[${d.source}:${d.code}] ${d.message}`)
        }
      }
    } else if (sub === 'generate') {
      const slug = args.filter((a) => !a.startsWith('-'))[2] ?? 'schema_update'
      const result = generateMigrationFile(loaded.schema, migrationsDir, slug)
      const hasErrors = result.diagnostics.some((d) => d.severity === 'error')
      if (result.created) generate()
      if (jsonMode) {
        console.log(JSON.stringify({ ok: !hasErrors, stage: 'db:generate', ...result }))
      } else if (hasErrors) {
        for (const d of result.diagnostics) console.error(`[${d.source}:${d.code}] ${d.message}`)
      } else if (result.created) {
        console.log(`generated app/db/migrations/${result.file}`)
      } else {
        console.log('schema and migrations are already in sync')
        for (const d of result.diagnostics) console.error(`[${d.source}:${d.code}] ${d.message}`)
      }
      if (hasErrors) process.exit(1)
    } else {
      console.error('usage: stack db <diff|generate [name]> [--json]')
      process.exit(2)
    }
  } else if (command === 'dev') {
    await runDev(jsonMode)
  } else if (command === 'deploy') {
    const deployed = await runDeploy(args, jsonMode)
    if (!deployed.ok) process.exit(1)
  } else if (command === 'test') {
    const sqlDiags = checkProjectSql(root)
    if (sqlDiags.length > 0) {
      for (const d of sqlDiags) {
        const loc = d.file ? `${d.file}${d.line ? `:${d.line}${d.column ? `:${d.column}` : ''}` : ''}: ` : ''
        console.error(`[${d.source}:${d.code}] ${loc}${d.message}`)
      }
      process.exit(1)
    }
    const built = await buildWasm(false)
    if (!built.ok) process.exit(1)
    const sepDiags = verifyEnvSeparation(true)
    if (sepDiags.length > 0) {
      for (const d of sepDiags) console.error(`[${d.source}:${d.code}] ${d.message}`)
      process.exit(1)
    }
    await startEngine('blood-stack-test', 6440)
    const { url, child } = await startHost({ engine: 6440, runner: 6441, gateway: 8788 }, { STACK_DISABLE_CRONS: '1' })
    try {
      await sh(['blood', 'test'], { ...bloodEnv(), STACK_URL: url, STACK_TOKEN: process.env.STACK_AUTH_TOKEN ?? '' })
    } finally {
      child.kill()
      await child.exited
    }
    await sh(['bun', 'test', './tests/'])
  } else {
    console.error('usage: stack <dev|build|check|test|deploy|db> [--json] [--dry-run]')
    process.exit(2)
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2)).catch((err) => {
    const jsonMode = process.argv.includes('--json') || process.env.STACK_JSON === '1'
    if (jsonMode) {
      console.log(
        JSON.stringify({
          ok: false,
          stage: 'cli',
          diagnostics: [{ source: 'cli', severity: 'error', code: 'cli_error', message: err.message }],
        }),
      )
    } else {
      console.error(err.message)
    }
    process.exit(1)
  })
}
