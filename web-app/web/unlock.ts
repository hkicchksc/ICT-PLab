const UNLOCK_PREFIX = 'synclab.unlock.'

export function unlockStorageKey(projectId: string): string {
  return `${UNLOCK_PREFIX}${projectId}`
}

export function readUnlockToken(projectId: string | null | undefined): string | undefined {
  if (!projectId) return undefined
  try {
    const value = sessionStorage.getItem(unlockStorageKey(projectId))
    if (value && /^[A-Za-z0-9_-]{1,200}$/.test(value)) return value
  } catch {
    /* sessionStorage can throw */
  }
  return undefined
}

export function writeUnlockToken(projectId: string, token: string): void {
  try {
    sessionStorage.setItem(unlockStorageKey(projectId), token)
  } catch {
    /* ignore */
  }
}

export function clearUnlockToken(projectId: string): void {
  try {
    sessionStorage.removeItem(unlockStorageKey(projectId))
  } catch {
    /* ignore */
  }
}

export async function unlockProject(projectId: string, password: string): Promise<{ token: string } | { error: string }> {
  const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  })
  const payload = (await response.json().catch(() => ({}))) as { token?: string; error?: string }
  if (!response.ok || !payload.token) {
    return { error: payload.error || 'Wrong password' }
  }
  writeUnlockToken(projectId, payload.token)
  return { token: payload.token }
}

export async function fetchProjectLock(projectId: string): Promise<{ protected: boolean } | { error: string }> {
  const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/lock`)
  const payload = (await response.json().catch(() => ({}))) as { protected?: boolean; error?: string }
  if (!response.ok) return { error: payload.error || 'Project not found' }
  return { protected: !!payload.protected }
}
