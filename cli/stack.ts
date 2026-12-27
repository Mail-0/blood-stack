#!/usr/bin/env bun
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dir, '..')

function names(dir: string): string[] {
  return readdirSync(join(root, dir))
    .filter((f) => f.endsWith('.blood') && !f.endsWith('_tests.blood'))
    .map((f) => f.slice(0, -'.blood'.length))
    .sort()
}

export function generate() {
  const actors = names('app/actors')
  const routes = names('app/routes')
  for (const name of [...actors, ...routes]) {
    if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error(`file name must be a Blood identifier: ${name}`)
  }
  const envKeys = [...readFileSync(join(root, 'app/env.blood'), 'utf8').matchAll(/^\s+pub (\w+):/gm)].map((m) => m[1])
  const home = readFileSync(join(root, 'app/routes/index.blood'), 'utf8').match(/fn actor\(\) -> str \{ "(\w+)" \}/)?.[1]
  if (!home || !actors.includes(home)) throw new Error('app/routes/index.blood: actor() must name a file in app/actors')
  mkdirSync(join(root, 'gen'), { recursive: true })
  writeFileSync(join(root, 'gen/manifest.json'), JSON.stringify({ actors, routes, envKeys }, null, 2))
  writeFileSync(
    join(root, 'gen/server.blood'),
    `namespace gen.server

priv fn dispatch(req: stack.Request) -> stack.Response {
    match req.actor {
${actors.map((a) => `        "${a}" => stack.run<actors.${a}.State>(req, actors.${a}.init, actors.${a}.handle)`).join('\n')}
        _ => stack.refuse("unknown_actor")
    }
}

@export("stack_server")
pub fn stack_server(input: [u8], mut out: [u8]) -> u32 {
    let parsed: Option<stack.Request> = try { std.json.decode<stack.Request>(std.text.from_utf8_slice(input)?)? }
    let response = if parsed is .Some(req) { dispatch(req) } else { stack.refuse("invalid_request") }
    stack.reply(std.json.encode(response), mut out)
}
`,
  )
  writeFileSync(
    join(root, 'gen/native.blood'),
    `namespace gen.native

pub fn main() {
    provide { std.sys.Host, std.os.Libc, http.DnsLookup, http.ClientFetch(stack.fetch_config()), ui.WindowHost } {
        stack.native_main<actors.${home}.State>(routes.index.actor(), actors.${home}.init, routes.index.view, routes.index.keymap)
    }
}
`,
  )
  writeFileSync(
    join(root, 'gen/client.blood'),
    `namespace gen.client

priv fn route(req: stack.ClientRequest) -> stack.ClientResponse {
    match req.path {
${routes
  .map((r) => {
    const actor = readFileSync(join(root, `app/routes/${r}.blood`), 'utf8').match(/fn actor\(\) -> str \{ "(\w+)" \}/)?.[1]
    if (!actor || !actors.includes(actor)) throw new Error(`app/routes/${r}.blood: actor() must name a file in app/actors`)
    return `        "${r === 'index' ? '/' : `/${r}`}" => stack.run_route<actors.${actor}.State>(req, routes.${r}.actor(), actors.${actor}.init, routes.${r}.view, routes.${r}.keymap)`
  })
  .join('\n')}
        _ => stack.client_refuse("not_found")
    }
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

export async function sh(cmd: string[], env = bloodEnv()) {
  const child = Bun.spawn(cmd, { cwd: root, env, stdio: ['inherit', 'inherit', 'inherit'] })
  if ((await child.exited) !== 0) throw new Error(`failed: ${cmd.join(' ')}`)
}

async function buildWasm() {
  for (const side of ['server', 'client']) {
    await sh(['blood', 'build', `gen.${side}`, '--target', 'wasm32', '--emit', 'cdylib', '-o', `gen/${side}.wasm`])
  }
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
  const child = Bun.spawn(['bun', join(root, 'host/host.ts')], {
    cwd: root,
    env: {
      ...process.env,
      ...extra,
      STACK_PORT: String(ports.gateway),
      STACK_RUNNER_PORT: String(ports.runner),
      RIVET_ENDPOINT: `http://default:admin@127.0.0.1:${ports.engine}`,
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  })
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) throw new Error('host exited during startup')
    if (await fetch(`${url}/health`).then((r) => r.ok, () => false)) return { url, child }
    await Bun.sleep(500)
  }
  child.kill()
  throw new Error('host did not become healthy')
}

async function main(command: string | undefined) {
  generate()
  if (command === 'build') {
    await buildWasm()
    await sh(['blood', 'build', 'gen.native.main', '-o', 'gen/native'])
  } else if (command === 'dev') {
    await buildWasm()
    await startEngine('blood-stack-dev', 6420)
    const { url, child } = await startHost({ engine: 6420, runner: 6421, gateway: 8787 })
    console.log(`web:    ${url}\nnative: bun run build && STACK_URL=${url} ./gen/native`)
    process.on('SIGINT', () => child.kill())
    await child.exited
  } else if (command === 'test') {
    await buildWasm()
    await startEngine('blood-stack-test', 6440)
    const { url, child } = await startHost({ engine: 6440, runner: 6441, gateway: 8788 })
    try {
      await sh(['blood', 'test'], { ...bloodEnv(), STACK_URL: url, STACK_TOKEN: process.env.STACK_AUTH_TOKEN ?? '' })
    } finally {
      child.kill()
      await child.exited
    }
    await sh(['bun', 'test', './tests/'])
  } else {
    console.error('usage: stack <dev|build|test>')
    process.exit(2)
  }
}

if (import.meta.main) {
  await main(process.argv[2]).catch((err) => {
    console.error(err.message)
    process.exit(1)
  })
}
