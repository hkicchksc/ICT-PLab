import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

const SCRYPT_N = 16384
const SCRYPT_R = 8
const SCRYPT_P = 1
const KEYLEN = 32
/** Long enough for a show day; not forever. */
export const UNLOCK_TTL_MS = 16 * 60 * 60 * 1000
const MAX_PASSWORD_CHARS = 200
const MIN_PASSWORD_CHARS = 1

export interface AuthRecord {
  algo: 'scrypt'
  N: number
  r: number
  p: number
  salt: string
  hash: string
}

interface Session {
  projectId: string
  expiresAt: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function deriveKey(password: string, salt: Buffer, N: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEYLEN, { N, r, p }, (err, derived) => {
      if (err) reject(err)
      else resolve(derived as Buffer)
    })
  })
}

export function normalizePassword(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (value.length < MIN_PASSWORD_CHARS || value.length > MAX_PASSWORD_CHARS) return null
  return value
}

export function parseAuthRecord(value: unknown): AuthRecord | null {
  if (!isRecord(value) || value.algo !== 'scrypt') return null
  if (typeof value.N !== 'number' || typeof value.r !== 'number' || typeof value.p !== 'number') return null
  if (typeof value.salt !== 'string' || typeof value.hash !== 'string') return null
  if (!value.salt || !value.hash) return null
  return {
    algo: 'scrypt',
    N: value.N,
    r: value.r,
    p: value.p,
    salt: value.salt,
    hash: value.hash,
  }
}

export async function hashPassword(password: string): Promise<AuthRecord> {
  const salt = randomBytes(16)
  const derived = await deriveKey(password, salt, SCRYPT_N, SCRYPT_R, SCRYPT_P)
  return {
    algo: 'scrypt',
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    salt: salt.toString('base64url'),
    hash: derived.toString('base64url'),
  }
}

export async function verifyPassword(password: string, record: AuthRecord): Promise<boolean> {
  let salt: Buffer
  let expected: Buffer
  try {
    salt = Buffer.from(record.salt, 'base64url')
    expected = Buffer.from(record.hash, 'base64url')
  } catch {
    return false
  }
  if (salt.length < 8 || expected.length !== KEYLEN) return false
  const derived = await deriveKey(password, salt, record.N || SCRYPT_N, record.r || SCRYPT_R, record.p || SCRYPT_P)
  if (derived.length !== expected.length) return false
  return timingSafeEqual(derived, expected)
}

/** In-memory unlock tokens. One project’s token never unlocks another. */
export class UnlockSessions {
  private readonly sessions = new Map<string, Session>()

  issue(projectId: string, ttlMs = UNLOCK_TTL_MS): { token: string; expiresAt: number } {
    this.prune()
    const token = randomBytes(32).toString('base64url')
    const expiresAt = Date.now() + ttlMs
    this.sessions.set(token, { projectId, expiresAt })
    return { token, expiresAt }
  }

  valid(projectId: string, token: string | null | undefined): boolean {
    if (!token) return false
    this.prune()
    const session = this.sessions.get(token)
    if (!session) return false
    if (session.projectId !== projectId) return false
    if (session.expiresAt <= Date.now()) {
      this.sessions.delete(token)
      return false
    }
    return true
  }

  revokeProject(projectId: string): void {
    for (const [token, session] of this.sessions) {
      if (session.projectId === projectId) this.sessions.delete(token)
    }
  }

  private prune(): void {
    const now = Date.now()
    for (const [token, session] of this.sessions) {
      if (session.expiresAt <= now) this.sessions.delete(token)
    }
  }
}

export function unlockCookieName(projectId: string): string {
  return `synclab_unlock_${projectId}`
}

export function readUnlockCookie(cookieHeader: string | undefined, projectId: string): string | null {
  if (!cookieHeader) return null
  const name = unlockCookieName(projectId)
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim()
    const eq = trimmed.indexOf('=')
    if (eq < 0) continue
    if (trimmed.slice(0, eq) !== name) continue
    const value = trimmed.slice(eq + 1).trim()
    return value || null
  }
  return null
}

export function unlockCookieHeader(projectId: string, token: string, expiresAt: number): string {
  const maxAge = Math.max(1, Math.floor((expiresAt - Date.now()) / 1000))
  return `${unlockCookieName(projectId)}=${token}; Path=/; SameSite=Lax; Max-Age=${maxAge}`
}

export function clearUnlockCookieHeader(projectId: string): string {
  return `${unlockCookieName(projectId)}=; Path=/; SameSite=Lax; Max-Age=0`
}
