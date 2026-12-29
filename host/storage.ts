import { createHmac, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { safeEqual } from './auth'

export type StoredBlobMeta = {
  id: string
  contentType: string
  size: number
  createdAt: number
  owner?: string
}

export type SignedStorageUrl = {
  id: string
  url: string
  method: 'PUT' | 'GET'
  contentType: string
  expiresAt: number
}

export interface StorageBackend {
  mode: 'local' | 's3'
  put(contentType: string, bytes: Uint8Array, owner?: string): Promise<{ id: string; url: string; contentType: string; size: number }>
  putWithId(id: string, contentType: string, bytes: Uint8Array, owner?: string): Promise<{ id: string; url: string; contentType: string; size: number }>
  get(id: string): Promise<{ bytes: Uint8Array; contentType: string; size: number } | null>
  getMeta(id: string): Promise<StoredBlobMeta | null>
  getUrl(id: string): Promise<{ url: string; contentType: string; size: number } | null>
  generateUploadUrl(contentType: string, expiresInSecs?: number, owner?: string): Promise<SignedStorageUrl>
  getSignedUrl(id: string, expiresInSecs?: number): Promise<SignedStorageUrl | null>
  delete(id: string): Promise<boolean>
}

export type LocalStorageOptions = {
  dir: string
  maxBytes: number
  publicUrl: string
  signingSecret: string
  defaultSignedUrlTtlSecs: number
}

export type S3StorageOptions = {
  bucket: string
  endpoint?: string
  region: string
  accessKeyId?: string
  secretAccessKey?: string
  prefix: string
  maxBytes: number
  publicUrl: string
  defaultSignedUrlTtlSecs: number
}

export const MIN_SIGNED_URL_TTL_SECS = 1
export const MAX_SIGNED_URL_TTL_SECS = 86_400

export function isValidBlobId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{8,128}$/.test(id)
}

export function clampSignedUrlTtl(expiresInSecs: number | undefined, defaultTtlSecs: number): number {
  const fallback = Number.isFinite(defaultTtlSecs) && defaultTtlSecs > 0 ? Math.floor(defaultTtlSecs) : 300
  const raw = typeof expiresInSecs === 'number' && Number.isFinite(expiresInSecs) && expiresInSecs > 0
    ? Math.floor(expiresInSecs)
    : fallback
  return Math.max(MIN_SIGNED_URL_TTL_SECS, Math.min(MAX_SIGNED_URL_TTL_SECS, raw))
}

export function formatBlobPublicUrl(publicUrl: string, id: string): string {
  const base = publicUrl.replace(/\/+$/, '')
  return base ? `${base}/${id}` : `/api/storage/${id}`
}

export function signLocalStorageToken(
  secret: string,
  method: 'PUT' | 'GET',
  id: string,
  expiresAt: number,
  contentType = '',
  owner = '',
): string {
  const payload = method === 'PUT'
    ? `PUT:${id}:${contentType}:${owner}:${expiresAt}`
    : `GET:${id}:${expiresAt}`
  return createHmac('sha256', secret).update(payload).digest('hex')
}

export function verifyLocalStorageToken(
  secret: string,
  method: 'PUT' | 'GET',
  id: string,
  expiresAt: number,
  sig: string,
  contentType = '',
  owner = '',
  now = Date.now(),
): { ok: true } | { ok: false; code: 'signed_url_expired' | 'invalid_signature'; message: string } {
  if (!Number.isFinite(expiresAt) || expiresAt <= now) {
    return { ok: false, code: 'signed_url_expired', message: 'signed storage URL has expired' }
  }
  if (!sig || !/^[a-f0-9]{64}$/i.test(sig)) {
    return { ok: false, code: 'invalid_signature', message: 'invalid signed storage URL signature' }
  }
  const expected = signLocalStorageToken(secret, method, id, expiresAt, contentType, owner)
  if (!safeEqual(sig.toLowerCase(), expected)) {
    return { ok: false, code: 'invalid_signature', message: 'invalid signed storage URL signature' }
  }
  return { ok: true }
}

export function createLocalStorageBackend(options: LocalStorageOptions): StorageBackend {
  const { dir, maxBytes, publicUrl, signingSecret, defaultSignedUrlTtlSecs } = options
  mkdirSync(dir, { recursive: true })
  const dataPath = (id: string) => join(dir, `${id}.bin`)
  const metaPath = (id: string) => join(dir, `${id}.meta.json`)
  const basePublic = publicUrl.replace(/\/+$/, '')

  const writeBlob = (id: string, contentType: string, bytes: Uint8Array, owner = '') => {
    if (!isValidBlobId(id)) {
      throw new Error(`invalid blob id: ${id}`)
    }
    if (bytes.byteLength > maxBytes) {
      throw new Error(`blob exceeds max size of ${maxBytes} bytes`)
    }
    const ct = contentType || 'application/octet-stream'
    const meta: StoredBlobMeta = { id, contentType: ct, size: bytes.byteLength, createdAt: Date.now(), owner }
    mkdirSync(dir, { recursive: true })
    writeFileSync(dataPath(id), bytes)
    writeFileSync(metaPath(id), JSON.stringify(meta))
    return { id, url: formatBlobPublicUrl(basePublic, id), contentType: ct, size: bytes.byteLength }
  }

  return {
    mode: 'local',
    async put(contentType: string, bytes: Uint8Array, owner = '') {
      const id = randomBytes(16).toString('hex')
      return writeBlob(id, contentType, bytes, owner)
    },
    async putWithId(id: string, contentType: string, bytes: Uint8Array, owner = '') {
      return writeBlob(id, contentType, bytes, owner)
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
      return {
        url: formatBlobPublicUrl(basePublic, id),
        contentType: meta.contentType || 'application/octet-stream',
        size: meta.size,
      }
    },
    async generateUploadUrl(contentType: string, expiresInSecs?: number, owner = '') {
      const id = randomBytes(16).toString('hex')
      const ct = contentType || 'application/octet-stream'
      const ttlSecs = clampSignedUrlTtl(expiresInSecs, defaultSignedUrlTtlSecs)
      const expiresAt = Date.now() + ttlSecs * 1000
      const sig = signLocalStorageToken(signingSecret, 'PUT', id, expiresAt, ct, owner)
      const params = new URLSearchParams({
        expires: String(expiresAt),
        ct,
        sig,
      })
      if (owner) params.set('owner', owner)
      const uploadPath = `/api/storage/upload/${id}?${params.toString()}`
      const url = basePublic ? `${basePublic}/upload/${id}?${params.toString()}` : uploadPath
      return { id, url, method: 'PUT', contentType: ct, expiresAt }
    },
    async getSignedUrl(id: string, expiresInSecs?: number) {
      if (!isValidBlobId(id)) return null
      const mp = metaPath(id)
      if (!existsSync(mp)) return null
      const meta = JSON.parse(readFileSync(mp, 'utf8')) as StoredBlobMeta
      const ttlSecs = clampSignedUrlTtl(expiresInSecs, defaultSignedUrlTtlSecs)
      const expiresAt = Date.now() + ttlSecs * 1000
      const sig = signLocalStorageToken(signingSecret, 'GET', id, expiresAt)
      const params = new URLSearchParams({
        expires: String(expiresAt),
        sig,
      })
      const url = `${formatBlobPublicUrl(basePublic, id)}?${params.toString()}`
      return {
        id,
        url,
        method: 'GET',
        contentType: meta.contentType || 'application/octet-stream',
        expiresAt,
      }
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

export function createS3StorageBackend(options: S3StorageOptions): StorageBackend {
  const { bucket, endpoint, region, accessKeyId, secretAccessKey, maxBytes, publicUrl, defaultSignedUrlTtlSecs } = options
  const prefix = options.prefix.replace(/^\/+|\/+$/g, '')
  const basePublic = publicUrl.replace(/\/+$/, '')
  const s3 = new Bun.S3Client({
    bucket,
    endpoint,
    region,
    accessKeyId,
    secretAccessKey,
  })
  const objectKey = (id: string) => (prefix ? `${prefix}/${id}` : id)
  const metaKey = (id: string) => (prefix ? `${prefix}/${id}.meta.json` : `${id}.meta.json`)

  const writeBlob = async (id: string, contentType: string, bytes: Uint8Array, owner = '') => {
    if (!isValidBlobId(id)) {
      throw new Error(`invalid blob id: ${id}`)
    }
    if (bytes.byteLength > maxBytes) {
      throw new Error(`blob exceeds max size of ${maxBytes} bytes`)
    }
    const ct = contentType || 'application/octet-stream'
    const meta: StoredBlobMeta = { id, contentType: ct, size: bytes.byteLength, createdAt: Date.now(), owner }
    await s3.file(objectKey(id)).write(bytes, { type: ct })
    await s3.file(metaKey(id)).write(JSON.stringify(meta), { type: 'application/json' })
    return { id, url: formatBlobPublicUrl(basePublic, id), contentType: ct, size: bytes.byteLength }
  }

  return {
    mode: 's3',
    async put(contentType: string, bytes: Uint8Array, owner = '') {
      const id = randomBytes(16).toString('hex')
      return writeBlob(id, contentType, bytes, owner)
    },
    async putWithId(id: string, contentType: string, bytes: Uint8Array, owner = '') {
      return writeBlob(id, contentType, bytes, owner)
    },
    async get(id: string) {
      if (!isValidBlobId(id)) return null
      const file = s3.file(objectKey(id))
      if (!(await file.exists())) return null
      const stat = await file.stat()
      if (stat.size > maxBytes) {
        throw new Error(`blob exceeds max size of ${maxBytes} bytes`)
      }
      const bytes = new Uint8Array(await file.arrayBuffer())
      let contentType = stat.type || 'application/octet-stream'
      const mf = s3.file(metaKey(id))
      if (await mf.exists()) {
        const meta = (await mf.json()) as StoredBlobMeta
        if (meta.contentType) contentType = meta.contentType
      }
      return { bytes, contentType, size: bytes.byteLength }
    },
    async getMeta(id: string) {
      if (!isValidBlobId(id)) return null
      const file = s3.file(objectKey(id))
      const fileExists = await file.exists()
      const mf = s3.file(metaKey(id))
      if (await mf.exists()) {
        const meta = (await mf.json()) as StoredBlobMeta
        if (meta.size === 0 && fileExists) {
          const stat = await file.stat()
          meta.size = stat.size
        }
        return meta
      }
      if (!fileExists) return null
      const stat = await file.stat()
      return {
        id,
        contentType: stat.type || 'application/octet-stream',
        size: stat.size,
        createdAt: stat.lastModified ? stat.lastModified.getTime() : Date.now(),
      }
    },
    async getUrl(id: string) {
      if (!isValidBlobId(id)) return null
      const file = s3.file(objectKey(id))
      if (!(await file.exists())) return null
      const stat = await file.stat()
      let contentType = stat.type || 'application/octet-stream'
      const mf = s3.file(metaKey(id))
      if (await mf.exists()) {
        const meta = (await mf.json()) as StoredBlobMeta
        if (meta.contentType) contentType = meta.contentType
      }
      return { url: formatBlobPublicUrl(basePublic, id), contentType, size: stat.size }
    },
    async generateUploadUrl(contentType: string, expiresInSecs?: number, owner = '') {
      const id = randomBytes(16).toString('hex')
      const ct = contentType || 'application/octet-stream'
      const ttlSecs = clampSignedUrlTtl(expiresInSecs, defaultSignedUrlTtlSecs)
      const expiresAt = Date.now() + ttlSecs * 1000
      if (owner) {
        const meta: StoredBlobMeta = {
          id,
          contentType: ct,
          size: 0,
          createdAt: Date.now(),
          owner,
        }
        await s3.file(metaKey(id)).write(JSON.stringify(meta), { type: 'application/json' })
      }
      const url = s3.file(objectKey(id)).presign({
        method: 'PUT',
        expiresIn: ttlSecs,
        type: ct,
      })
      return { id, url, method: 'PUT', contentType: ct, expiresAt }
    },
    async getSignedUrl(id: string, expiresInSecs?: number) {
      if (!isValidBlobId(id)) return null
      const file = s3.file(objectKey(id))
      if (!(await file.exists())) return null
      const stat = await file.stat()
      let contentType = stat.type || 'application/octet-stream'
      const mf = s3.file(metaKey(id))
      if (await mf.exists()) {
        const meta = (await mf.json()) as StoredBlobMeta
        if (meta.contentType) contentType = meta.contentType
      }
      const ttlSecs = clampSignedUrlTtl(expiresInSecs, defaultSignedUrlTtlSecs)
      const expiresAt = Date.now() + ttlSecs * 1000
      const url = file.presign({
        method: 'GET',
        expiresIn: ttlSecs,
      })
      return { id, url, method: 'GET', contentType, expiresAt }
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
