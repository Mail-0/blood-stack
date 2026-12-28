import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

export type ConfiguredUser = {
  id: string
  username: string
  password?: string
  password_hash?: string
  roles: string[]
}

export type SessionClaims = {
  user: string
  user_id: string
  roles: string[]
  session_id: string
}

export type SessionSubject = {
  id: string
  username: string
  roles: string[]
  provider?: string
}

export type OAuthProviderConfig = {
  name: string
  kind: 'github' | 'google' | 'oidc'
  clientId: string
  clientSecret: string
  issuer?: string
  authUrl?: string
  tokenUrl?: string
  userUrl?: string
  scopes: string
}

type OidcDiscovery = {
  authorization_endpoint: string
  token_endpoint: string
  userinfo_endpoint?: string
  token_endpoint_auth_methods_supported?: string[]
}

const discoveryCache = new Map<string, OidcDiscovery>()

export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export function isPasswordHash(value: string): boolean {
  return (
    value.startsWith('$argon2id$') ||
    value.startsWith('$argon2i$') ||
    value.startsWith('$argon2d$') ||
    value.startsWith('$2a$') ||
    value.startsWith('$2b$') ||
    value.startsWith('$2y$') ||
    value.startsWith('scrypt$')
  )
}

function scryptAsync(password: string, salt: Buffer, keylen: number, options: { N: number; r: number; p: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err) reject(err)
      else resolve(derivedKey)
    })
  })
}

export async function hashPassword(
  password: string,
  algorithm: 'argon2id' | 'bcrypt' | 'scrypt' = 'argon2id',
): Promise<string> {
  if (algorithm === 'scrypt') {
    const N = 16384
    const r = 8
    const p = 1
    const salt = randomBytes(16)
    const derived = await scryptAsync(password, salt, 32, { N, r, p })
    return `scrypt$${N}$${r}$${p}$${salt.toString('hex')}$${derived.toString('hex')}`
  }
  return Bun.password.hash(password, { algorithm })
}

export async function verifyPassword(stored: string, candidate: string): Promise<boolean> {
  if (!stored || !candidate) return false
  if (
    stored.startsWith('$argon2id$') ||
    stored.startsWith('$argon2i$') ||
    stored.startsWith('$argon2d$') ||
    stored.startsWith('$2a$') ||
    stored.startsWith('$2b$') ||
    stored.startsWith('$2y$')
  ) {
    try {
      return await Bun.password.verify(candidate, stored)
    } catch {
      return false
    }
  }
  if (stored.startsWith('scrypt$')) {
    const parts = stored.split('$')
    if (parts.length !== 6) return false
    const N = Number(parts[1])
    const r = Number(parts[2])
    const p = Number(parts[3])
    if (!Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p) || N <= 0 || r <= 0 || p <= 0) {
      return false
    }
    try {
      const salt = Buffer.from(parts[4], 'hex')
      const expected = Buffer.from(parts[5], 'hex')
      if (salt.length === 0 || expected.length === 0) return false
      const derived = await scryptAsync(candidate, salt, expected.length, { N, r, p })
      return derived.length === expected.length && timingSafeEqual(derived, expected)
    } catch {
      return false
    }
  }
  return safeEqual(stored, candidate)
}

export function loadConfiguredUsers(raw: string | undefined): ConfiguredUser[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((u): u is ConfiguredUser => {
      if (typeof u !== 'object' || u === null) return false
      const rec = u as Record<string, unknown>
      const hasSecret =
        (typeof rec.password_hash === 'string' && rec.password_hash.length > 0) ||
        (typeof rec.password === 'string' && rec.password.length > 0)
      return (
        typeof rec.id === 'string' &&
        typeof rec.username === 'string' &&
        hasSecret &&
        Array.isArray(rec.roles) &&
        rec.roles.every((r) => typeof r === 'string')
      )
    })
  } catch {
    return []
  }
}

export async function authenticateUser(
  users: ConfiguredUser[],
  username: string,
  password: string,
): Promise<ConfiguredUser | null> {
  const user = users.find((u) => u.username === username)
  if (!user) return null
  const stored = user.password_hash || user.password || ''
  const ok = await verifyPassword(stored, password)
  return ok ? user : null
}

export function signSession(
  subject: SessionSubject,
  secret: string,
  ttlMs: number,
): { token: string; claims: SessionClaims } {
  const sid = randomBytes(16).toString('hex')
  const exp = Date.now() + ttlMs
  const payloadObj: Record<string, unknown> = {
    sid,
    sub: subject.id,
    user: subject.username,
    roles: subject.roles,
    exp,
  }
  if (subject.provider) payloadObj.provider = subject.provider
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString('base64url')
  const body = `v1.${payload}`
  const sig = createHmac('sha256', secret).update(body).digest('base64url')
  return {
    token: `${body}.${sig}`,
    claims: { user: subject.username, user_id: subject.id, roles: [...subject.roles], session_id: sid },
  }
}

export function verifySession(
  credential: string,
  secret: string,
  revokedSessions: Map<string, number>,
  configuredUsers: ConfiguredUser[],
): SessionClaims | null {
  if (!secret || !credential.startsWith('v1.')) return null
  const parts = credential.split('.')
  if (parts.length !== 3) return null
  const body = `${parts[0]}.${parts[1]}`
  const expected = createHmac('sha256', secret).update(body).digest('base64url')
  if (!safeEqual(parts[2], expected)) return null
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      sid?: string
      sub?: string
      user?: string
      roles?: string[]
      exp?: number
      provider?: string
    }
    if (!parsed.sid || !parsed.sub || !parsed.user || !Array.isArray(parsed.roles)) return null
    if (typeof parsed.exp !== 'number' || parsed.exp <= Date.now()) return null
    if (revokedSessions.has(parsed.sid)) return null
    if (!parsed.provider && configuredUsers.length > 0) {
      const current = configuredUsers.find((u) => u.id === parsed.sub && u.username === parsed.user)
      if (!current) return null
      return { user: current.username, user_id: current.id, roles: [...current.roles], session_id: parsed.sid }
    }
    return { user: parsed.user, user_id: parsed.sub, roles: [...parsed.roles], session_id: parsed.sid }
  } catch {
    return null
  }
}

export function loadOAuthProviders(getEnv: (key: string) => string): Map<string, OAuthProviderConfig> {
  const providers = new Map<string, OAuthProviderConfig>()

  const ghId = getEnv('STACK_OAUTH_GITHUB_CLIENT_ID')
  const ghSecret = getEnv('STACK_OAUTH_GITHUB_CLIENT_SECRET')
  if (ghId && ghSecret) {
    providers.set('github', {
      name: 'github',
      kind: 'github',
      clientId: ghId,
      clientSecret: ghSecret,
      authUrl: getEnv('STACK_OAUTH_GITHUB_AUTH_URL') || 'https://github.com/login/oauth/authorize',
      tokenUrl: getEnv('STACK_OAUTH_GITHUB_TOKEN_URL') || 'https://github.com/login/oauth/access_token',
      userUrl: getEnv('STACK_OAUTH_GITHUB_USER_URL') || 'https://api.github.com/user',
      scopes: getEnv('STACK_OAUTH_GITHUB_SCOPES') || 'read:user user:email',
    })
  }

  const googleId = getEnv('STACK_OAUTH_GOOGLE_CLIENT_ID')
  const googleSecret = getEnv('STACK_OAUTH_GOOGLE_CLIENT_SECRET')
  if (googleId && googleSecret) {
    providers.set('google', {
      name: 'google',
      kind: 'google',
      clientId: googleId,
      clientSecret: googleSecret,
      authUrl: getEnv('STACK_OAUTH_GOOGLE_AUTH_URL') || 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: getEnv('STACK_OAUTH_GOOGLE_TOKEN_URL') || 'https://oauth2.googleapis.com/token',
      userUrl: getEnv('STACK_OAUTH_GOOGLE_USER_URL') || 'https://openidconnect.googleapis.com/v1/userinfo',
      scopes: getEnv('STACK_OAUTH_GOOGLE_SCOPES') || 'openid email profile',
    })
  }

  const oidcIssuer = getEnv('STACK_OAUTH_OIDC_ISSUER')
  const oidcId = getEnv('STACK_OAUTH_OIDC_CLIENT_ID')
  const oidcSecret = getEnv('STACK_OAUTH_OIDC_CLIENT_SECRET')
  if (oidcIssuer && oidcId && oidcSecret) {
    const oidcName = (getEnv('STACK_OAUTH_OIDC_NAME') || 'oidc').toLowerCase()
    providers.set(oidcName, {
      name: oidcName,
      kind: 'oidc',
      clientId: oidcId,
      clientSecret: oidcSecret,
      issuer: oidcIssuer.replace(/\/+$/, ''),
      authUrl: getEnv('STACK_OAUTH_OIDC_AUTH_URL') || undefined,
      tokenUrl: getEnv('STACK_OAUTH_OIDC_TOKEN_URL') || undefined,
      userUrl: getEnv('STACK_OAUTH_OIDC_USER_URL') || undefined,
      scopes: getEnv('STACK_OAUTH_OIDC_SCOPES') || 'openid email profile',
    })
  }

  return providers
}

export function sanitizeReturnTo(raw: string | null): string {
  if (!raw) return '/'
  if (/[\x00-\x1f\x7f]/.test(raw)) return '/'
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return '/'
  try {
    const parsed = new URL(raw, 'http://stack.local')
    if (parsed.origin !== 'http://stack.local') return '/'
    if (!parsed.pathname.startsWith('/') || parsed.pathname.startsWith('//')) return '/'
    return `${parsed.pathname}${parsed.search}${parsed.hash}`
  } catch {
    return '/'
  }
}

export type OAuthStatePayload = {
  nonce: string
  provider: string
  returnTo: string
  exp: number
}

export function signOAuthState(payload: OAuthStatePayload, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const body = `os1.${encoded}`
  const sig = createHmac('sha256', secret).update(body).digest('base64url')
  return `${body}.${sig}`
}

export function verifyOAuthState(raw: string, secret: string): OAuthStatePayload | null {
  if (!secret || !raw.startsWith('os1.')) return null
  const parts = raw.split('.')
  if (parts.length !== 3) return null
  const body = `${parts[0]}.${parts[1]}`
  const expected = createHmac('sha256', secret).update(body).digest('base64url')
  if (!safeEqual(parts[2], expected)) return null
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Partial<OAuthStatePayload>
    if (
      typeof parsed.nonce !== 'string' ||
      typeof parsed.provider !== 'string' ||
      typeof parsed.returnTo !== 'string' ||
      typeof parsed.exp !== 'number'
    ) {
      return null
    }
    if (parsed.exp <= Date.now()) return null
    return {
      nonce: parsed.nonce,
      provider: parsed.provider,
      returnTo: sanitizeReturnTo(parsed.returnTo),
      exp: parsed.exp,
    }
  } catch {
    return null
  }
}

export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

async function resolveProviderEndpoints(
  provider: OAuthProviderConfig,
  fetchImpl: typeof fetch,
): Promise<{ authUrl: string; tokenUrl: string; userUrl?: string; tokenAuthMethods?: string[] }> {
  if (provider.authUrl && provider.tokenUrl) {
    return { authUrl: provider.authUrl, tokenUrl: provider.tokenUrl, userUrl: provider.userUrl }
  }
  if (!provider.issuer) {
    throw new Error(`OAuth provider ${provider.name} is missing authorization/token endpoints`)
  }
  let doc = discoveryCache.get(provider.issuer)
  if (!doc) {
    const res = await fetchImpl(`${provider.issuer}/.well-known/openid-configuration`, {
      headers: { accept: 'application/json' },
    })
    if (!res.ok) {
      throw new Error(`OIDC discovery failed for ${provider.issuer}: HTTP ${res.status}`)
    }
    doc = (await res.json()) as OidcDiscovery
    if (!doc.authorization_endpoint || !doc.token_endpoint) {
      throw new Error(`OIDC discovery document for ${provider.issuer} is missing required endpoints`)
    }
    discoveryCache.set(provider.issuer, doc)
  }
  return {
    authUrl: provider.authUrl ?? doc.authorization_endpoint,
    tokenUrl: provider.tokenUrl ?? doc.token_endpoint,
    userUrl: provider.userUrl ?? doc.userinfo_endpoint,
    tokenAuthMethods: doc.token_endpoint_auth_methods_supported,
  }
}

function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split('.')
  if (parts.length < 2) return null
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}

export async function buildOAuthAuthorizeUrl(
  provider: OAuthProviderConfig,
  redirectUri: string,
  state: string,
  codeChallenge: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const { authUrl } = await resolveProviderEndpoints(provider, fetchImpl)
  const target = new URL(authUrl)
  target.searchParams.set('response_type', 'code')
  target.searchParams.set('client_id', provider.clientId)
  target.searchParams.set('redirect_uri', redirectUri)
  target.searchParams.set('scope', provider.scopes)
  target.searchParams.set('state', state)
  target.searchParams.set('code_challenge', codeChallenge)
  target.searchParams.set('code_challenge_method', 'S256')
  return target.toString()
}

export async function exchangeOAuthCodeForUser(
  provider: OAuthProviderConfig,
  code: string,
  redirectUri: string,
  codeVerifier: string,
  defaultRoles: string[],
  fetchImpl: typeof fetch = fetch,
): Promise<SessionSubject> {
  const { tokenUrl, userUrl, tokenAuthMethods } = await resolveProviderEndpoints(provider, fetchImpl)
  const useBasicAuth =
    provider.kind === 'oidc' &&
    Array.isArray(tokenAuthMethods) &&
    tokenAuthMethods.includes('client_secret_basic') &&
    !tokenAuthMethods.includes('client_secret_post')

  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
  })
  if (!useBasicAuth) {
    form.set('client_id', provider.clientId)
    form.set('client_secret', provider.clientSecret)
  }
  if (codeVerifier) form.set('code_verifier', codeVerifier)

  const tokenHeaders: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/x-www-form-urlencoded',
    'user-agent': 'blood-stack',
  }
  if (useBasicAuth) {
    const basic = Buffer.from(
      `${encodeURIComponent(provider.clientId)}:${encodeURIComponent(provider.clientSecret)}`,
    ).toString('base64')
    tokenHeaders.authorization = `Basic ${basic}`
  }

  const tokenRes = await fetchImpl(tokenUrl, {
    method: 'POST',
    headers: tokenHeaders,
    body: form.toString(),
  })
  if (!tokenRes.ok) {
    throw new Error(`OAuth token exchange failed: HTTP ${tokenRes.status}`)
  }
  const tokenJson = (await tokenRes.json()) as {
    access_token?: string
    id_token?: string
    error?: string
    error_description?: string
  }
  if (tokenJson.error) {
    throw new Error(`OAuth token exchange error: ${tokenJson.error_description ?? tokenJson.error}`)
  }
  const accessToken = tokenJson.access_token ?? ''
  const idClaims = tokenJson.id_token ? decodeJwtPayload(tokenJson.id_token) : null

  let profile: Record<string, unknown> = {}
  if (userUrl && accessToken) {
    const userRes = await fetchImpl(userUrl, {
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${accessToken}`,
        'user-agent': 'blood-stack',
      },
    })
    if (!userRes.ok) {
      if (!idClaims) throw new Error(`OAuth userinfo fetch failed: HTTP ${userRes.status}`)
    } else {
      profile = (await userRes.json()) as Record<string, unknown>
    }
  } else if (!idClaims) {
    throw new Error('OAuth token response missing access_token and id_token')
  }

  const merged = { ...(idClaims ?? {}), ...profile }
  const rawId = merged.sub ?? merged.id
  if (rawId === undefined || rawId === null || String(rawId) === '') {
    throw new Error(`OAuth profile from ${provider.name} is missing subject/id`)
  }
  const rawName = merged.login ?? merged.preferred_username ?? merged.email ?? merged.name ?? String(rawId)
  const roles =
    Array.isArray(merged.roles) && merged.roles.every((r) => typeof r === 'string')
      ? (merged.roles as string[])
      : defaultRoles

  return {
    id: `${provider.name}:${String(rawId)}`,
    username: String(rawName),
    roles: roles.length > 0 ? roles : ['user'],
    provider: provider.name,
  }
}

export function clearOidcDiscoveryCache() {
  discoveryCache.clear()
}
