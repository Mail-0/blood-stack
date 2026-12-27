import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { startEngine, startHost } from '../cli/stack'

const root = resolve(import.meta.dir, '..')
const projectDir = resolve(root, 'examples/notes')
const ports = { engine: 6444, runner: 6445, gateway: 8792 }
const BASE = `http://127.0.0.1:${ports.gateway}`
const AUTH_SECRET = 'notes-e2e-session-secret'
const USERS = [
  { id: 'u-alice', username: 'alice', password: 'alice-pass', roles: ['editor'] },
  { id: 'u-bob', username: 'bob', password: 'bob-pass', roles: ['editor'] },
  { id: 'u-admin', username: 'admin', password: 'admin-pass', roles: ['admin', 'editor'] },
]

let host: Awaited<ReturnType<typeof startHost>>
let dataDir = ''

async function waitForHttp(url: string, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.ok || res.status === 401) return
    } catch {}
    await Bun.sleep(150)
  }
  throw new Error(`timed out waiting for ${url}`)
}

async function loginCookie(username: string, password: string): Promise<{ cookie: string; token: string }> {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  expect(res.status).toBe(200)
  const setCookie = res.headers.get('set-cookie') ?? ''
  const cookie = setCookie.split(';')[0] ?? ''
  const body = (await res.json()) as { token?: string }
  expect(cookie).toContain('stack_session=')
  return { cookie, token: body.token ?? '' }
}

class CdpClient {
  private ws: WebSocket
  private nextId = 1
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()

  private constructor(ws: WebSocket) {
    this.ws = ws
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data))
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!
        this.pending.delete(msg.id)
        if (msg.error) p.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)))
        else p.resolve(msg.result)
      }
    }
  }

  static async connect(wsUrl: string): Promise<CdpClient> {
    const ws = new WebSocket(wsUrl)
    await new Promise<void>((res, rej) => {
      ws.onopen = () => res()
      ws.onerror = () => rej(new Error(`CDP websocket failed: ${wsUrl}`))
    })
    return new CdpClient(ws)
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
    const id = this.nextId++
    const payload: Record<string, unknown> = { id, method, params }
    if (sessionId) payload.sessionId = sessionId
    this.ws.send(JSON.stringify(payload))
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }))
  }

  close() {
    this.ws.close()
  }
}

async function evalJs(cdp: CdpClient, sessionId: string, expression: string): Promise<any> {
  const res = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)
  if (res.exceptionDetails) {
    throw new Error(`JS exception: ${JSON.stringify(res.exceptionDetails)}`)
  }
  return res.result?.value
}

async function waitForA11yText(cdp: CdpClient, sessionId: string, needle: string, timeoutMs = 10000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let last = ''
  while (Date.now() < deadline) {
    last = String((await evalJs(cdp, sessionId, `document.getElementById('a11y-tree')?.textContent ?? ''`)) ?? '')
    if (last.includes(needle)) return last
    await Bun.sleep(120)
  }
  throw new Error(`timed out waiting for a11y text ${JSON.stringify(needle)}; got: ${JSON.stringify(last)}`)
}

async function clickA11yByPrefix(cdp: CdpClient, sessionId: string, prefix: string): Promise<void> {
  const clicked = await evalJs(
    cdp,
    sessionId,
    `(() => {
      const nodes = [...document.querySelectorAll('#a11y-tree button')];
      const target = nodes.find((el) => (el.textContent || '').startsWith(${JSON.stringify(prefix)}));
      if (!target) return null;
      target.click();
      return { text: target.textContent };
    })()`,
  )
  if (!clicked) throw new Error(`could not find a11y button starting with ${JSON.stringify(prefix)}`)
  await Bun.sleep(150)
}

async function typeViaIme(cdp: CdpClient, sessionId: string, text: string, useComposition = false): Promise<void> {
  await evalJs(
    cdp,
    sessionId,
    `(() => {
      const ime = document.getElementById('ime-input');
      ime.focus();
      if (${useComposition ? 'true' : 'false'}) {
        ime.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
        ime.value = ${JSON.stringify(text)};
        ime.dispatchEvent(new CompositionEvent('compositionupdate', { data: ${JSON.stringify(text)} }));
        ime.dispatchEvent(new CompositionEvent('compositionend', { data: ${JSON.stringify(text)} }));
      } else {
        ime.value = ${JSON.stringify(text)};
        ime.dispatchEvent(new InputEvent('input', { data: ${JSON.stringify(text)}, bubbles: true }));
      }
      return true;
    })()`,
  )
  await Bun.sleep(120)
}

beforeAll(async () => {
  if (!existsSync(join(projectDir, 'gen/server.wasm')) || !existsSync(join(projectDir, 'gen/client.wasm'))) {
    const built = Bun.spawnSync(['bun', 'cli/stack.ts', 'build', '--dir', 'examples/notes'], {
      cwd: root,
      stdout: 'inherit',
      stderr: 'inherit',
    })
    if (built.exitCode !== 0) throw new Error('failed to build examples/notes before E2E')
  }
  dataDir = mkdtempSync(join(tmpdir(), 'blood-notes-e2e-'))
  await startEngine('blood-stack-notes-e2e', ports.engine)
  host = await startHost(ports, {
    STACK_PROJECT_DIR: projectDir,
    STACK_SQLITE_DIR: dataDir,
    STACK_AUTH_SECRET: AUTH_SECRET,
    STACK_USERS: JSON.stringify(USERS),
  })
}, 120_000)

afterAll(async () => {
  if (host) {
    host.child.kill()
    await host.child.exited.catch(() => {})
  }
  if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

describe('examples/notes collaborative E2E', () => {
  test('client wasm carries no server env keys and dynamic /notes/:id route serves HTML', async () => {
    const wasm = readFileSync(join(projectDir, 'gen/client.wasm'))
    for (const secretKey of ['STACK_AUTH_SECRET', 'STACK_USERS', 'STACK_AUTH_TOKEN']) {
      expect(wasm.includes(Buffer.from(secretKey))).toBe(false)
    }
    const htmlRes = await fetch(`${BASE}/notes/spec-1`)
    expect(htmlRes.status).toBe(200)
    expect(await htmlRes.text()).toContain('id="view"')
  })

  test('multi-user auth, live /api/sync transitions, optimistic conflict rejection, and role-gated delete', async () => {
    const alice = await loginCookie('alice', 'alice-pass')
    const bob = await loginCookie('bob', 'bob-pass')
    const admin = await loginCookie('admin', 'admin-pass')

    const meRes = await fetch(`${BASE}/api/auth/me`, { headers: { cookie: alice.cookie } })
    expect(await meRes.json()).toMatchObject({ authenticated: true, user: 'alice', roles: ['editor'] })

    const ws = new WebSocket(`ws://127.0.0.1:${ports.gateway}/api/sync?token=${encodeURIComponent(bob.token)}`)
    const frames: any[] = []
    await new Promise<void>((res, rej) => {
      ws.onopen = () => res()
      ws.onerror = () => rej(new Error('sync ws open failed'))
    })
    ws.onmessage = (ev) => frames.push(JSON.parse(String(ev.data)))

    const apiKey = `api-e2e-${Date.now()}`
    const listSubId = `board:${apiKey}:list:{"search":"","only_pinned":false}`
    const overviewSubId = `board:${apiKey}:overview:`
    ws.send(
      JSON.stringify({
        op: 'modify',
        add: [
          { id: listSubId, actor: 'board', key: apiKey, query: 'list', args: '{"search":"","only_pinned":false}' },
          { id: overviewSubId, actor: 'board', key: apiKey, query: 'overview', args: '' },
        ],
        remove: [],
      }),
    )

    const createRes = await fetch(`${BASE}/api/actors/board/${apiKey}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({ action: { CreateNote: { id: 'launch', title: 'Launch Plan', body: 'Initial draft' } } }),
    })
    expect(createRes.status).toBe(200)

    const deadline = Date.now() + 5000
    let sawNote = false
    while (Date.now() < deadline && !sawNote) {
      sawNote = frames.some(
        (f) => f.op === 'transition' && f.updates?.some((u: any) => u.id === listSubId && String(u.data).includes('Launch Plan')),
      )
      if (!sawNote) await Bun.sleep(80)
    }
    expect(sawNote).toBe(true)

    const update1 = await fetch(`${BASE}/api/actors/board/${apiKey}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({ action: { UpdateNote: { id: 'launch', title: 'Launch Plan v2', body: 'Alice edit', expected_revision: 1 } } }),
    })
    expect(update1.status).toBe(200)

    const staleUpdate = await fetch(`${BASE}/api/actors/board/${apiKey}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: bob.cookie },
      body: JSON.stringify({ action: { UpdateNote: { id: 'launch', title: 'Stale Bob Edit', body: 'Conflict', expected_revision: 1 } } }),
    })
    expect(staleUpdate.status).toBe(400)
    const staleBody = (await staleUpdate.json()) as { error?: string }
    expect(staleBody.error).toBe('action_rejected')

    const deniedDelete = await fetch(`${BASE}/api/actors/board/${apiKey}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: bob.cookie },
      body: JSON.stringify({ action: { DeleteNote: { id: 'launch' } } }),
    })
    expect(deniedDelete.status).toBe(400)

    const adminDelete = await fetch(`${BASE}/api/actors/board/${apiKey}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: admin.cookie },
      body: JSON.stringify({ action: { DeleteNote: { id: 'launch' } } }),
    })
    expect(adminDelete.status).toBe(200)

    ws.close()
  })

  test(
    'Chrome multi-tab E2E: login, IME input, live cross-tab sync, dynamic /notes/[id] route, resize, and logout',
    async () => {
      const chromePath = '/usr/bin/google-chrome'
      if (!existsSync(chromePath)) {
        throw new Error('google-chrome is required for browser E2E')
      }
      const chromeProfile = mkdtempSync(join(tmpdir(), 'blood-notes-chrome-'))
      const debugPort = 29444
      const chrome = Bun.spawn(
        [
          chromePath,
          '--headless=new',
          '--no-sandbox',
          '--disable-gpu',
          `--remote-debugging-port=${debugPort}`,
          `--user-data-dir=${chromeProfile}`,
          'about:blank',
        ],
        { stdout: 'ignore', stderr: 'ignore' },
      )
      try {
        await waitForHttp(`http://127.0.0.1:${debugPort}/json/version`, 15000)
        const version = (await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json()) as {
          webSocketDebuggerUrl: string
        }
        const cdp = await CdpClient.connect(version.webSocketDebuggerUrl)
        try {
          const ctxA = (await cdp.send('Target.createBrowserContext')).browserContextId
          const ctxB = (await cdp.send('Target.createBrowserContext')).browserContextId
          const chromeKey = `chrome-${Date.now()}`
          const targetA = (await cdp.send('Target.createTarget', { url: `${BASE}/?key=${chromeKey}`, browserContextId: ctxA })).targetId
          const targetB = (await cdp.send('Target.createTarget', { url: `${BASE}/?key=${chromeKey}`, browserContextId: ctxB })).targetId
          const sessionA = (await cdp.send('Target.attachToTarget', { targetId: targetA, flatten: true })).sessionId
          const sessionB = (await cdp.send('Target.attachToTarget', { targetId: targetB, flatten: true })).sessionId

          for (const sid of [sessionA, sessionB]) {
            await cdp.send('Page.enable', {}, sid)
            await cdp.send('Runtime.enable', {}, sid)
            await cdp.send(
              'Emulation.setDeviceMetricsOverride',
              { width: 1024, height: 768, deviceScaleFactor: 2, mobile: false },
              sid,
            )
          }

          await waitForA11yText(cdp, sessionA, 'Collab Notes')
          await waitForA11yText(cdp, sessionB, 'Collab Notes')

          const canvasInfo = await evalJs(
            cdp,
            sessionA,
            `(() => {
              const c = document.getElementById('view');
              return { w: c.width, h: c.height, dpr: window.devicePixelRatio };
            })()`,
          )
          expect(canvasInfo.dpr).toBe(2)
          expect(canvasInfo.w).toBeGreaterThan(1000)

          await clickA11yByPrefix(cdp, sessionA, 'User')
          await typeViaIme(cdp, sessionA, 'alice')
          await clickA11yByPrefix(cdp, sessionA, 'Pass')
          await typeViaIme(cdp, sessionA, 'alice-pass')
          await clickA11yByPrefix(cdp, sessionA, 'Log In')
          await waitForA11yText(cdp, sessionA, 'User: alice (editor)')

          await clickA11yByPrefix(cdp, sessionB, 'User')
          await typeViaIme(cdp, sessionB, 'bob')
          await clickA11yByPrefix(cdp, sessionB, 'Pass')
          await typeViaIme(cdp, sessionB, 'bob-pass')
          await clickA11yByPrefix(cdp, sessionB, 'Log In')
          await waitForA11yText(cdp, sessionB, 'User: bob (editor)')

          await clickA11yByPrefix(cdp, sessionA, 'Title')
          await typeViaIme(cdp, sessionA, '設計 ノート', true)
          await clickA11yByPrefix(cdp, sessionA, 'Body')
          await typeViaIme(cdp, sessionA, 'Synced across tabs')
          await clickA11yByPrefix(cdp, sessionA, 'Add Note')

          await waitForA11yText(cdp, sessionA, '設計 ノート (rev 1 by alice)')
          await waitForA11yText(cdp, sessionB, '設計 ノート (rev 1 by alice)')

          await clickA11yByPrefix(cdp, sessionA, 'Open')
          await waitForA11yText(cdp, sessionA, 'Title: 設計 ノート')
          const detailPath = await evalJs(cdp, sessionA, 'location.pathname')
          expect(detailPath).toMatch(/^\/notes\//)

          await clickA11yByPrefix(cdp, sessionA, 'Edit Title')
          await typeViaIme(cdp, sessionA, '設計 ノート v2', true)
          await clickA11yByPrefix(cdp, sessionA, 'Edit Body')
          await typeViaIme(cdp, sessionA, 'Updated from detail route')
          await clickA11yByPrefix(cdp, sessionA, 'Save')
          await waitForA11yText(cdp, sessionA, 'Rev: 2')
          await waitForA11yText(cdp, sessionB, '設計 ノート v2 (rev 2 by alice)')

          await cdp.send(
            'Emulation.setDeviceMetricsOverride',
            { width: 720, height: 600, deviceScaleFactor: 2, mobile: false },
            sessionA,
          )
          await Bun.sleep(200)
          const resizedWidth = await evalJs(cdp, sessionA, `document.getElementById('view').width`)
          expect(resizedWidth).toBeLessThan(1500)
          expect(resizedWidth).toBeGreaterThan(1000)

          await clickA11yByPrefix(cdp, sessionA, 'Activity')
          await waitForA11yText(cdp, sessionA, 'Activity Feed')
          await clickA11yByPrefix(cdp, sessionA, 'Notes')
          await waitForA11yText(cdp, sessionA, 'Collab Notes')
          await clickA11yByPrefix(cdp, sessionA, 'Sign Out')
          await waitForA11yText(cdp, sessionA, 'Signed out')
        } finally {
          cdp.close()
        }
      } finally {
        chrome.kill()
        await chrome.exited.catch(() => {})
        rmSync(chromeProfile, { recursive: true, force: true })
      }
    },
    30000,
  )
})
