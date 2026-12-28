import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { startEngine, startHost } from '../cli/stack'
import {
  authenticateUser,
  createPkcePair,
  exchangeOAuthCodeForUser,
  hashPassword,
  isPasswordHash,
  loadConfiguredUsers,
  loadOAuthProviders,
  sanitizeReturnTo,
  signOAuthState,
  verifyOAuthState,
  verifyPassword,
} from '../host/auth'

const ports = { engine: 6448, runner: 6449, gateway: 8796 }
const authSecret = 'oauth-e2e-session-secret-0123456789'

let mockOAuth: ReturnType<typeof Bun.serve>
let host: Awaited<ReturnType<typeof startHost>>
let lastGithubChallenge = ''
let lastGithubVerifier = ''

function extractCookie(setCookie: string | null, name: string): string {
  if (!setCookie) return ''
  const match = setCookie.match(new RegExp(`${name}=([^;]+)`))
  return match ? `${name}=${match[1]}` : ''
}

beforeAll(async () => {
  const argonHash = await hashPassword('argon-secret', 'argon2id')
  const scryptHash = await hashPassword('scrypt-secret', 'scrypt')
  const usersJson = JSON.stringify([
    { id: 'u-argon', username: 'argon_user', password_hash: argonHash, roles: ['admin', 'member'] },
    { id: 'u-scrypt', username: 'scrypt_user', password_hash: scryptHash, roles: ['member'] },
    { id: 'u-legacy', username: 'legacy_user', password: 'legacy-password', roles: ['member'] },
  ])

  mockOAuth = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === '/.well-known/openid-configuration') {
        const origin = url.origin
        return Response.json({
          issuer: origin,
          authorization_endpoint: `${origin}/oidc/authorize`,
          token_endpoint: `${origin}/oidc/token`,
          userinfo_endpoint: `${origin}/oidc/userinfo`,
        })
      }
      if (url.pathname === '/github/token' && req.method === 'POST') {
        const body = new URLSearchParams(await req.text())
        if (body.get('code') !== 'gh-code-123') {
          return Response.json({ error: 'bad_code' }, { status: 400 })
        }
        lastGithubVerifier = body.get('code_verifier') ?? ''
        const expected = createHash('sha256').update(lastGithubVerifier).digest('base64url')
        if (lastGithubChallenge && expected !== lastGithubChallenge) {
          return Response.json({ error: 'pkce_mismatch' }, { status: 400 })
        }
        return Response.json({ access_token: 'gh-access-token', token_type: 'bearer' })
      }
      if (url.pathname === '/github/user') {
        if (req.headers.get('authorization') !== 'Bearer gh-access-token') {
          return Response.json({ error: 'unauthorized' }, { status: 401 })
        }
        return Response.json({ id: 4242, login: 'octocat', email: 'octocat@example.com' })
      }
      if (url.pathname === '/oidc/token' && req.method === 'POST') {
        const body = new URLSearchParams(await req.text())
        if (body.get('code') !== 'oidc-code-999') {
          return Response.json({ error: 'bad_code' }, { status: 400 })
        }
        return Response.json({ access_token: 'oidc-access-token', token_type: 'bearer' })
      }
      if (url.pathname === '/oidc/userinfo') {
        if (req.headers.get('authorization') !== 'Bearer oidc-access-token') {
          return Response.json({ error: 'unauthorized' }, { status: 401 })
        }
        return Response.json({ sub: 'sub-9001', preferred_username: 'oidc_alice', email: 'alice@oidc.example' })
      }
      return new Response('not found', { status: 404 })
    },
  })

  const mockOrigin = `http://127.0.0.1:${mockOAuth.port}`
  await startEngine('blood-stack-auth-test', ports.engine)
  host = await startHost(ports, {
    STACK_AUTH_SECRET: authSecret,
    STACK_USERS: usersJson,
    STACK_OAUTH_GITHUB_CLIENT_ID: 'gh-client-id',
    STACK_OAUTH_GITHUB_CLIENT_SECRET: 'gh-client-secret',
    STACK_OAUTH_GITHUB_AUTH_URL: `${mockOrigin}/github/authorize`,
    STACK_OAUTH_GITHUB_TOKEN_URL: `${mockOrigin}/github/token`,
    STACK_OAUTH_GITHUB_USER_URL: `${mockOrigin}/github/user`,
    STACK_OAUTH_OIDC_ISSUER: mockOrigin,
    STACK_OAUTH_OIDC_CLIENT_ID: 'oidc-client-id',
    STACK_OAUTH_OIDC_CLIENT_SECRET: 'oidc-client-secret',
    STACK_OAUTH_DEFAULT_ROLES: 'member,oauth',
  })
}, 120_000)

afterAll(async () => {
  host.child.kill()
  await host.child.exited
  mockOAuth.stop(true)
})

test('password hashing supports argon2id, bcrypt, scrypt, and backwards-compatible plaintext', async () => {
  const argon = await hashPassword('s3cr3t', 'argon2id')
  expect(isPasswordHash(argon)).toBe(true)
  expect(await verifyPassword(argon, 's3cr3t')).toBe(true)
  expect(await verifyPassword(argon, 'wrong')).toBe(false)

  const bcrypt = await hashPassword('s3cr3t', 'bcrypt')
  expect(isPasswordHash(bcrypt)).toBe(true)
  expect(await verifyPassword(bcrypt, 's3cr3t')).toBe(true)
  expect(await verifyPassword(bcrypt, 'wrong')).toBe(false)

  const scrypt = await hashPassword('s3cr3t', 'scrypt')
  expect(scrypt.startsWith('scrypt$')).toBe(true)
  expect(isPasswordHash(scrypt)).toBe(true)
  expect(await verifyPassword(scrypt, 's3cr3t')).toBe(true)
  expect(await verifyPassword(scrypt, 'wrong')).toBe(false)
  expect(await verifyPassword('scrypt$bad$format', 's3cr3t')).toBe(false)

  expect(isPasswordHash('plaintext-pass')).toBe(false)
  expect(await verifyPassword('plaintext-pass', 'plaintext-pass')).toBe(true)
  expect(await verifyPassword('plaintext-pass', 'other')).toBe(false)

  const users = loadConfiguredUsers(
    JSON.stringify([
      { id: '1', username: 'hashed', password_hash: argon, roles: ['admin'] },
      { id: '2', username: 'plain', password: 'pw', roles: ['member'] },
      { id: '3', username: 'invalid', roles: [] },
    ]),
  )
  expect(users.length).toBe(2)
  expect((await authenticateUser(users, 'hashed', 's3cr3t'))?.id).toBe('1')
  expect((await authenticateUser(users, 'plain', 'pw'))?.id).toBe('2')
  expect(await authenticateUser(users, 'hashed', 'nope')).toBeNull()
})

test('OAuth state signing, PKCE S256, return_to sanitization, and provider loading', () => {
  const pkce = createPkcePair()
  const recomputed = createHash('sha256').update(pkce.verifier).digest('base64url')
  expect(pkce.challenge).toBe(recomputed)

  const state = signOAuthState(
    { provider: 'github', nonce: 'n1', verifier: pkce.verifier, returnTo: '/audit', exp: Date.now() + 60_000 },
    authSecret,
  )
  const verified = verifyOAuthState(state, authSecret)
  expect(verified?.provider).toBe('github')
  expect(verified?.nonce).toBe('n1')
  expect(verifyOAuthState(`${state}x`, authSecret)).toBeNull()

  const expired = signOAuthState(
    { provider: 'github', nonce: 'n2', verifier: pkce.verifier, returnTo: '/', exp: Date.now() - 1000 },
    authSecret,
  )
  expect(verifyOAuthState(expired, authSecret)).toBeNull()

  expect(sanitizeReturnTo('/audit?tab=1')).toBe('/audit?tab=1')
  expect(sanitizeReturnTo('https://evil.example/phish')).toBe('/')
  expect(sanitizeReturnTo('//evil.example')).toBe('/')
  expect(sanitizeReturnTo('/\\evil')).toBe('/')
  expect(sanitizeReturnTo('/\t/evil.example')).toBe('/')
  expect(sanitizeReturnTo('/\n/evil.example')).toBe('/')

  const envMap: Record<string, string> = {
    STACK_OAUTH_GITHUB_CLIENT_ID: 'gid',
    STACK_OAUTH_GITHUB_CLIENT_SECRET: 'gsec',
    STACK_OAUTH_GOOGLE_CLIENT_ID: 'goid',
    STACK_OAUTH_GOOGLE_CLIENT_SECRET: 'gosec',
    STACK_OAUTH_OIDC_ISSUER: 'https://id.example.com',
    STACK_OAUTH_OIDC_CLIENT_ID: 'oid',
    STACK_OAUTH_OIDC_CLIENT_SECRET: 'osec',
  }
  const providers = loadOAuthProviders((k) => envMap[k] ?? '')
  expect([...providers.keys()].sort()).toEqual(['github', 'google', 'oidc'])
})

test('OIDC token exchange uses HTTP Basic auth when provider advertises client_secret_basic only', async () => {
  const basicAuthFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.endsWith('/.well-known/openid-configuration')) {
      return new Response(
        JSON.stringify({
          authorization_endpoint: 'https://basic-idp.test/auth',
          token_endpoint: 'https://basic-idp.test/token',
          userinfo_endpoint: 'https://basic-idp.test/userinfo',
          token_endpoint_auth_methods_supported: ['client_secret_basic'],
        }),
        { headers: { 'content-type': 'application/json' } },
      )
    }
    if (url === 'https://basic-idp.test/token') {
      const headers = new Headers(init?.headers)
      const expected = `Basic ${Buffer.from('cid%2B1:csec%2F2').toString('base64')}`
      expect(headers.get('authorization')).toBe(expected)
      const body = new URLSearchParams(String(init?.body ?? ''))
      expect(body.get('client_secret')).toBeNull()
      return new Response(JSON.stringify({ access_token: 'tok-basic' }), {
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url === 'https://basic-idp.test/userinfo') {
      return new Response(JSON.stringify({ sub: 'basic-42', preferred_username: 'basicuser' }), {
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch

  const basicUser = await exchangeOAuthCodeForUser(
    {
      name: 'oidc',
      kind: 'oidc',
      clientId: 'cid+1',
      clientSecret: 'csec/2',
      issuer: 'https://basic-idp.test',
      scopes: 'openid profile',
    },
    'basic-code',
    'http://127.0.0.1/api/auth/oauth/oidc/callback',
    'verifier-1',
    ['user'],
    basicAuthFetch,
  )
  expect(basicUser.id).toBe('oidc:basic-42')
  expect(basicUser.username).toBe('basicuser')
})

test('E2E: hashed argon2id, scrypt, and legacy plaintext STACK_USERS login via /api/auth/login', async () => {
  for (const [username, password, expectedId] of [
    ['argon_user', 'argon-secret', 'u-argon'],
    ['scrypt_user', 'scrypt-secret', 'u-scrypt'],
    ['legacy_user', 'legacy-password', 'u-legacy'],
  ]) {
    const res = await fetch(`${host.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { user: string; user_id: string }
    expect(body.user).toBe(username)
    expect(body.user_id).toBe(expectedId)
    const cookie = extractCookie(res.headers.get('set-cookie'), 'stack_session')
    expect(cookie.startsWith('stack_session=')).toBe(true)

    const meRes = await fetch(`${host.url}/api/auth/me`, { headers: { cookie } })
    expect(meRes.status).toBe(200)
    const me = (await meRes.json()) as { authenticated: boolean; user: string; user_id: string }
    expect(me.authenticated).toBe(true)
    expect(me.user).toBe(username)
  }

  const badRes = await fetch(`${host.url}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'argon_user', password: 'wrong-password' }),
  })
  expect(badRes.status).toBe(401)
})

test('E2E: GitHub OAuth2 PKCE flow and generic OIDC discovery mint stack_session cookie and populate ctx.auth', async () => {
  const providersRes = await fetch(`${host.url}/api/auth/providers`)
  expect(providersRes.status).toBe(200)
  const providersBody = (await providersRes.json()) as { providers: string[] }
  expect([...providersBody.providers].sort()).toEqual(['github', 'oidc'])

  const startRes = await fetch(`${host.url}/api/auth/oauth/github?return_to=/audit`, { redirect: 'manual' })
  expect(startRes.status).toBe(302)
  const authLocation = new URL(startRes.headers.get('location') ?? '')
  expect(authLocation.pathname).toBe('/github/authorize')
  expect(authLocation.searchParams.get('client_id')).toBe('gh-client-id')
  expect(authLocation.searchParams.get('code_challenge_method')).toBe('S256')
  lastGithubChallenge = authLocation.searchParams.get('code_challenge') ?? ''
  const state = authLocation.searchParams.get('state') ?? ''
  const stateCookie = extractCookie(startRes.headers.get('set-cookie'), 'stack_oauth_state')
  expect(state.length).toBeGreaterThan(10)
  expect(stateCookie.startsWith('stack_oauth_state=')).toBe(true)

  const missingCookieRes = await fetch(
    `${host.url}/api/auth/oauth/github/callback?code=gh-code-123&state=${encodeURIComponent(state)}`,
    { redirect: 'manual' },
  )
  expect(missingCookieRes.status).toBe(400)

  const callbackRes = await fetch(
    `${host.url}/api/auth/oauth/github/callback?code=gh-code-123&state=${encodeURIComponent(state)}`,
    { redirect: 'manual', headers: { cookie: stateCookie } },
  )
  expect(callbackRes.status).toBe(302)
  expect(callbackRes.headers.get('location')).toBe('/audit')
  const sessionCookie = extractCookie(callbackRes.headers.get('set-cookie'), 'stack_session')
  expect(sessionCookie.startsWith('stack_session=')).toBe(true)
  expect(lastGithubVerifier.length).toBeGreaterThan(10)

  const meRes = await fetch(`${host.url}/api/auth/me`, { headers: { cookie: sessionCookie } })
  expect(meRes.status).toBe(200)
  const me = (await meRes.json()) as { authenticated: boolean; user: string; user_id: string; roles: string[] }
  expect(me.authenticated).toBe(true)
  expect(me.user).toBe('octocat')
  expect(me.user_id).toBe('github:4242')
  expect(me.roles).toEqual(['member', 'oauth'])

  const actorKey = `oauth-counter-${Date.now()}`
  const actRes = await fetch(`${host.url}/api/actors/counter/${actorKey}`, {
    method: 'POST',
    headers: { cookie: sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ action: { Add: { by: 3 } } }),
  })
  expect(actRes.status).toBe(200)
  const recentRes = await fetch(
    `${host.url}/api/query/counter/${actorKey}/recent?args=${encodeURIComponent(JSON.stringify({ limit: 5 }))}`,
    { headers: { cookie: sessionCookie } },
  )
  expect(recentRes.status).toBe(200)
  const recentRows = JSON.parse(((await recentRes.json()) as { data: string }).data) as Array<{ user: string }>
  expect(recentRows[0]?.user).toBe('octocat')

  const oidcStart = await fetch(`${host.url}/api/auth/oauth/oidc`, { redirect: 'manual' })
  expect(oidcStart.status).toBe(302)
  const oidcLocation = new URL(oidcStart.headers.get('location') ?? '')
  expect(oidcLocation.pathname).toBe('/oidc/authorize')
  const oidcState = oidcLocation.searchParams.get('state') ?? ''
  const oidcStateCookie = extractCookie(oidcStart.headers.get('set-cookie'), 'stack_oauth_state')

  const oidcCb = await fetch(
    `${host.url}/api/auth/oauth/oidc/callback?code=oidc-code-999&state=${encodeURIComponent(oidcState)}&format=json`,
    { headers: { cookie: oidcStateCookie } },
  )
  expect(oidcCb.status).toBe(200)
  const oidcBody = (await oidcCb.json()) as { authenticated: boolean; user: string; user_id: string }
  expect(oidcBody.authenticated).toBe(true)
  expect(oidcBody.user).toBe('oidc_alice')
  expect(oidcBody.user_id).toBe('oidc:sub-9001')
  const oidcSession = extractCookie(oidcCb.headers.get('set-cookie'), 'stack_session')
  const oidcMe = await fetch(`${host.url}/api/auth/me`, { headers: { cookie: oidcSession } })
  expect(((await oidcMe.json()) as { user: string }).user).toBe('oidc_alice')
})
