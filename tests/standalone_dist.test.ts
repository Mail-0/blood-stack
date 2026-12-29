import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { resolveEngineName, startEngine, startHost } from '../cli/stack'

const frameworkRoot = resolve(import.meta.dir, '..')
const ports = { engine: 6460, runner: 6461, gateway: 8808 }

async function runCmd(
  cmd: string[],
  cwd: string,
  extraEnv: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, {
    cwd,
    env: { ...process.env, ...extraEnv },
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

describe('standalone blood-stack package distribution & external project DX', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'blood-stack-standalone-'))
  const appDir = join(tempRoot, 'external-app')

  afterAll(() => {
    rmSync(tempRoot, { recursive: true, force: true })
  })

  test('resolveEngineName isolates engine containers by project dir and port override', () => {
    expect(resolveEngineName('blood-stack-dev', frameworkRoot, 6420, 6420)).toBe('blood-stack-dev')
    expect(resolveEngineName('blood-stack-dev', frameworkRoot, 6499, 6420)).toBe('blood-stack-dev-6499')
    const appA = resolveEngineName('blood-stack-dev', join(tempRoot, 'app-a'), 6420, 6420)
    const appB = resolveEngineName('blood-stack-dev', join(tempRoot, 'app-b'), 6420, 6420)
    expect(appA).not.toBe('blood-stack-dev')
    expect(appA).not.toBe(appB)
    expect(resolveEngineName('blood-stack-dev', join(tempRoot, 'app-a'), 6499, 6420)).toBe(`${appA}-6499`)
    expect(resolveEngineName('blood-stack-dev', join(tempRoot, 'app-a'), 6499, 6420, 'custom-eng')).toBe('custom-eng')
  })

  test('scaffolds, installs blood-stack as dependency, checks, builds, tests, deploys (dry-run), and runs from an external directory', async () => {
    const pkg = JSON.parse(readFileSync(join(frameworkRoot, 'package.json'), 'utf8')) as {
      bin: Record<string, string>
      exports: Record<string, string>
      files: string[]
      private?: boolean
    }
    expect(pkg.private).not.toBe(true)
    expect(pkg.bin['blood-stack']).toBe('cli/stack.ts')
    expect(pkg.exports['.']).toBe('./cli/stack.ts')
    expect(pkg.exports['./presence']).toBe('./host/presence.ts')
    expect(pkg.files).toContain('cli/')
    expect(pkg.files).toContain('host/')
    expect(pkg.files).toContain('stack/')
    expect(pkg.files).toContain('web/')

    const initRes = await runCmd(
      ['bun', join(frameworkRoot, 'cli/stack.ts'), 'init', appDir, '--blood-stack', `file:${frameworkRoot}`, '--json'],
      tempRoot,
    )
    expect(initRes.code).toBe(0)
    const initJson = JSON.parse(initRes.stdout.trim()) as { ok: boolean; files: string[] }
    expect(initJson.ok).toBe(true)
    expect(initJson.files).toContain('package.json')
    expect(initJson.files).toContain('app/actors/items_tests.blood')

    const appPkg = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
      scripts: Record<string, string>
    }
    expect(appPkg.dependencies['blood-stack']).toBe(`file:${frameworkRoot}`)
    expect(appPkg.scripts.dev).toBe('blood-stack dev')
    expect(appPkg.scripts.build).toBe('blood-stack build')
    expect(appPkg.scripts.check).toBe('blood-stack check')
    expect(appPkg.scripts.test).toBe('blood-stack test')
    expect(appPkg.scripts.deploy).toBe('blood-stack deploy')

    const installRes = await runCmd(['bun', 'install'], appDir)
    expect(installRes.code).toBe(0)
    const binPath = join(appDir, 'node_modules/.bin/blood-stack')
    expect(existsSync(binPath)).toBe(true)

    const checkRes = await runCmd([binPath, 'check', '--json'], appDir)
    expect(checkRes.code).toBe(0)
    expect(JSON.parse(checkRes.stdout.trim()).ok).toBe(true)

    const buildRes = await runCmd([binPath, 'build', '--json'], appDir)
    expect(buildRes.code).toBe(0)
    expect(JSON.parse(buildRes.stdout.trim()).ok).toBe(true)
    expect(existsSync(join(appDir, 'gen/server.wasm'))).toBe(true)
    expect(existsSync(join(appDir, 'gen/client.wasm'))).toBe(true)
    expect(existsSync(join(appDir, 'gen/native'))).toBe(true)

    const blockedDeployRes = await runCmd(
      [binPath, 'deploy', '--dry-run', '--target', 'cloudflare', '--json'],
      appDir,
      {
        RIVET_CLOUD_TOKEN: 'cloud_test_token',
        STACK_AUTH_TOKEN: 'external-prod-token',
        CLOUDFLARE_API_TOKEN: 'cf-test-token',
        CLOUDFLARE_ACCOUNT_ID: '397b3b4fac213b9b382d0f1fafdbb215',
      },
    )
    expect(blockedDeployRes.code).toBe(1)
    const blockedJson = JSON.parse(blockedDeployRes.stdout.trim()) as {
      ok: boolean
      diagnostics: { code: string }[]
    }
    expect(blockedJson.ok).toBe(false)
    expect(blockedJson.diagnostics.some((d) => d.code === 'local_blood_stack_dependency')).toBe(true)

    const deployRes = await runCmd(
      [binPath, 'deploy', '--dry-run', '--allow-local', '--target', 'cloudflare', '--json'],
      appDir,
      {
        RIVET_CLOUD_TOKEN: 'cloud_test_token',
        STACK_AUTH_TOKEN: 'external-prod-token',
        CLOUDFLARE_API_TOKEN: 'cf-test-token',
        CLOUDFLARE_ACCOUNT_ID: '397b3b4fac213b9b382d0f1fafdbb215',
      },
    )
    if (deployRes.code !== 0) {
      throw new Error(`deploy failed (${deployRes.code}): stdout=${deployRes.stdout} stderr=${deployRes.stderr}`)
    }
    expect(deployRes.code).toBe(0)
    const deployJson = JSON.parse(deployRes.stdout.trim()) as { ok: boolean; artifacts: string[] }
    expect(deployJson.ok).toBe(true)
    expect(deployJson.artifacts).toContain('gen/deploy/Dockerfile')
    const dockerfile = readFileSync(join(appDir, 'gen/deploy/Dockerfile'), 'utf8')
    expect(dockerfile).toContain('exec bun node_modules/blood-stack/host/host.ts')
    expect(dockerfile).not.toContain('COPY host ./host')
    const wrangler = JSON.parse(readFileSync(join(appDir, 'gen/deploy/wrangler.jsonc'), 'utf8')) as {
      containers: { image_build_context: string }[]
    }
    expect(wrangler.containers[0].image_build_context).toBe('../..')

    const testRes = await runCmd([binPath, 'test'], appDir, {
      STACK_TEST_ENGINE_PORT: String(ports.engine),
      STACK_TEST_RUNNER_PORT: '6462',
      STACK_TEST_PORT: '8809',
      STACK_TEST_ENGINE_NAME: 'blood-stack-standalone-test',
    })
    expect(testRes.code).toBe(0)

    await startEngine('blood-stack-standalone-test', ports.engine)
    const appHost = await startHost(ports, { STACK_PROJECT_DIR: appDir, STACK_DISABLE_CRONS: '1' })
    try {
      const key = `ext-${Date.now()}`
      const postRes = await fetch(`${appHost.url}/api/actors/items/${key}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: { Add: { title: 'Standalone external item' } } }),
      })
      expect(postRes.status).toBe(200)
      const queryRes = (await fetch(`${appHost.url}/api/query/items/${key}/list`).then((r) => r.json())) as {
        data: string
      }
      const rows = JSON.parse(queryRes.data) as { title: string }[]
      expect(rows.length).toBe(1)
      expect(rows[0].title).toBe('Standalone external item')
    } finally {
      appHost.child.kill()
      await appHost.child.exited
    }
  }, 240_000)
})
