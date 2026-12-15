import { useState, type FormEvent } from 'react'
import { t, useI18n } from './i18n'
import { unlockProject } from './unlock'

export function UnlockGate({
  projectId,
  onUnlocked,
}: {
  projectId: string
  onUnlocked: (token: string) => void
}) {
  useI18n()
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!password || busy) return
    setBusy(true)
    setError(null)
    const result = await unlockProject(projectId, password)
    setBusy(false)
    if ('error' in result) {
      setError(t(result.error === 'Wrong password' ? 'Wrong password' : result.error))
      return
    }
    setPassword('')
    onUnlocked(result.token)
  }

  return (
    <div className="unlock-gate">
      <form className="unlock-card" onSubmit={(event) => void submit(event)}>
        <h1>{t('Password required')}</h1>
        <p>{t('This project is password-protected. Enter the password to continue.')}</p>
        <label className="unlock-field">
          <span>{t('Project password')}</span>
          <input
            type="password"
            autoFocus
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            disabled={busy}
          />
        </label>
        {error && <p className="warn-line">{error}</p>}
        <button type="submit" disabled={busy || !password}>
          {busy ? t('Unlocking…') : t('Unlock')}
        </button>
      </form>
    </div>
  )
}
