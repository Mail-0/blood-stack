import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { loadWasm } from '../web/abi.js'

const root = resolve(import.meta.dir, '..')

test('client.wasm supports clipboard paste and copy on focused text inputs and scroll request payload', async () => {
  const render = await loadWasm(readFileSync(join(root, 'gen/client.wasm')), 'stack_client')

  const pasted = render({
    path: '/',
    key: 'main',
    cache: [],
    local: [
      { key: '__focus', value: JSON.stringify('login_username') },
      { key: 'login_username', value: JSON.stringify('ali') },
    ],
    click: [],
    pressed: '',
    viewport: [420, 280],
    text_input: 'ce',
    scroll: [100, 100, 0, 24],
    copy_requested: false,
    auth: null,
  })
  expect(pasted.ok).toBe(true)
  expect(pasted.local_changed).toBe(true)
  const usernameEntry = (pasted.local as Array<{ key: string; value: string }>).find(
    (e) => e.key === 'login_username',
  )
  expect(JSON.parse(usernameEntry?.value ?? '""')).toBe('alice')

  const copied = render({
    path: '/',
    key: 'main',
    cache: [],
    local: pasted.local,
    click: [],
    pressed: '',
    viewport: [420, 280],
    text_input: '',
    scroll: [],
    copy_requested: true,
    auth: null,
  })
  expect(copied.ok).toBe(true)
  expect(copied.clipboard_copy).toBe('alice')
})

test('web/client.js and web/index.html wire wheel scroll, touch gestures, clipboard copy/paste, clip masks, and OAuth redirect', () => {
  const clientJs = readFileSync(join(root, 'web/client.js'), 'utf8')
  const indexHtml = readFileSync(join(root, 'web/index.html'), 'utf8')

  expect(clientJs).toContain("addEventListener(\n  'wheel'")
  expect(clientJs).toContain("addEventListener(\n  'touchstart'")
  expect(clientJs).toContain("addEventListener(\n  'touchmove'")
  expect(clientJs).toContain("addEventListener(\n  'touchend'")
  expect(clientJs).toContain("addEventListener('paste'")
  expect(clientJs).toContain("addEventListener('copy'")
  expect(clientJs).toContain('function withClip(')
  expect(clientJs).toContain('/api/auth/oauth/')
  expect(indexHtml).toContain('touch-action: none;')
})
