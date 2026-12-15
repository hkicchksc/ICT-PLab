import { useEffect, useState } from 'react'
import { t, useI18n } from '../i18n'
import { readUnlockToken, writeUnlockToken } from '../unlock'
import {
  DEFAULT_SHORTCUTS,
  SHORTCUT_LABELS,
  bindingFromEvent,
  findConflict,
  formatBinding,
  saveShortcuts,
  type ShortcutAction,
  type ShortcutMap,
} from './shortcuts'
import { DEFAULT_LAYOUT, type PanelLayout, saveLayout } from './layout'

const ACTIONS = Object.keys(SHORTCUT_LABELS) as ShortcutAction[]

function clientHeaders(projectId: string): HeadersInit {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-synclab-client': sessionStorage.getItem('synclab.client') || '',
  }
  const token = readUnlockToken(projectId)
  if (token) headers['x-synclab-unlock'] = token
  return headers
}

export function SettingsDialog({
  shortcuts,
  layout,
  projectId,
  passwordProtected,
  onShortcuts,
  onLayout,
  onClose,
  onPasswordChange,
}: {
  shortcuts: ShortcutMap
  layout: PanelLayout
  projectId?: string
  passwordProtected?: boolean
  onShortcuts: (next: ShortcutMap) => void
  onLayout: (next: PanelLayout) => void
  onClose: () => void
  onPasswordChange?: (protectedNext: boolean, token?: string) => void
}) {
  useI18n()
  const [draft, setDraft] = useState(shortcuts)
  const [listening, setListening] = useState<ShortcutAction | null>(null)
  const [hint, setHint] = useState<string | null>(null)
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [currentPassword, setCurrentPassword] = useState('')
  const [passwordBusy, setPasswordBusy] = useState(false)
  const [passwordMessage, setPasswordMessage] = useState<string | null>(null)

  useEffect(() => {
    if (!listening) return
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault()
      event.stopPropagation()
      if (event.code === 'Escape') {
        setListening(null)
        setHint(null)
        return
      }
      const binding = bindingFromEvent(event)
      if (!binding) return
      const conflict = findConflict(draft, listening, binding)
      if (conflict) {
        setHint(t('Already used by {label}', { label: t(SHORTCUT_LABELS[conflict]) }))
        return
      }
      const next = { ...draft, [listening]: binding }
      setDraft(next)
      onShortcuts(next)
      saveShortcuts(next)
      setListening(null)
      setHint(null)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [draft, listening, onShortcuts])

  function patchLayout(patch: Partial<PanelLayout>) {
    const next = { ...layout, ...patch }
    onLayout(next)
    saveLayout(next)
  }

  function resetShortcuts() {
    const next = structuredClone(DEFAULT_SHORTCUTS)
    setDraft(next)
    onShortcuts(next)
    saveShortcuts(next)
    setListening(null)
    setHint(null)
  }

  function resetLayout() {
    const next = { ...DEFAULT_LAYOUT }
    onLayout(next)
    saveLayout(next)
  }

  async function savePassword() {
    if (!projectId || !password || password !== confirm || passwordBusy) return
    setPasswordBusy(true)
    setPasswordMessage(null)
    const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/password`, {
      method: 'PUT',
      headers: clientHeaders(projectId),
      body: JSON.stringify({
        password,
        currentPassword: passwordProtected ? currentPassword || undefined : undefined,
      }),
    })
    const payload = (await response.json().catch(() => ({}))) as { error?: string; token?: string }
    setPasswordBusy(false)
    if (!response.ok || !payload.token) {
      setPasswordMessage(t(payload.error || 'Could not set password'))
      return
    }
    writeUnlockToken(projectId, payload.token)
    setPassword('')
    setConfirm('')
    setCurrentPassword('')
    setPasswordMessage(t('Password saved'))
    onPasswordChange?.(true, payload.token)
  }

  async function clearPassword() {
    if (!projectId || passwordBusy) return
    setPasswordBusy(true)
    setPasswordMessage(null)
    const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/password`, {
      method: 'DELETE',
      headers: clientHeaders(projectId),
      body: JSON.stringify({ currentPassword: currentPassword || undefined }),
    })
    const payload = (await response.json().catch(() => ({}))) as { error?: string }
    setPasswordBusy(false)
    if (!response.ok) {
      setPasswordMessage(t(payload.error || 'Could not clear password'))
      return
    }
    setPassword('')
    setConfirm('')
    setCurrentPassword('')
    setPasswordMessage(t('Password cleared'))
    onPasswordChange?.(false)
  }

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose()
    }}>
      <div className="modal settings-modal" role="dialog" aria-label={t('Controller settings')}>
        <div className="modal-head">
          <h2>{t('Settings')}</h2>
          <button type="button" className="text-btn" onClick={onClose}>
            {t('Close')}
          </button>
        </div>
        <div className="modal-body">
          <section className="settings-section">
            <h3>{t('Panels')}</h3>
            <p className="hint">{t('Resize by dragging the handles between columns. Hide panels you do not need for this client.')}</p>
            <div className="settings-checks">
              <label className="check">
                <input type="checkbox" checked={layout.cuesVisible} onChange={(event) => patchLayout({ cuesVisible: event.target.checked })} />
                {t('Cue list')}
              </label>
              <label className="check">
                <input type="checkbox" checked={layout.inspectorVisible} onChange={(event) => patchLayout({ inspectorVisible: event.target.checked })} />
                {t('Cue settings')}
              </label>
              <label className="check">
                <input type="checkbox" checked={layout.outputsVisible} onChange={(event) => patchLayout({ outputsVisible: event.target.checked })} />
                {t('Outputs')}
              </label>
              <label className="check">
                <input type="checkbox" checked={layout.libraryVisible} onChange={(event) => patchLayout({ libraryVisible: event.target.checked })} />
                {t('Media library')}
              </label>
            </div>
            <button type="button" className="text-btn" onClick={resetLayout}>
              {t('Reset panel layout')}
            </button>
          </section>
          <section className="settings-section">
            <h3>{t('Shortcuts')}</h3>
            <p className="hint">{t('Click a binding, then press the new key. Esc cancels capture.')}</p>
            {hint && <p className="warn-line">{hint}</p>}
            <ul className="shortcut-list">
              {ACTIONS.map((action) => (
                <li key={action}>
                  <span>{t(SHORTCUT_LABELS[action])}</span>
                  <button
                    type="button"
                    className={`shortcut-bind${listening === action ? ' is-listening' : ''}`}
                    onClick={() => {
                      setHint(null)
                      setListening(action)
                    }}
                  >
                    {listening === action ? t('Press a key…') : formatBinding(draft[action])}
                  </button>
                </li>
              ))}
            </ul>
            <button type="button" className="text-btn" onClick={resetShortcuts}>
              {t('Reset shortcuts')}
            </button>
          </section>
          {projectId && (
            <section className="settings-section">
              <h3>{t('Project password')}</h3>
              <p className="hint">
                {t(
                  'Optional. Controllers, output screens, Screen Mapping, and project APIs need this password once per browser session. OSC on the local network is not gated by the password.',
                )}
              </p>
              <p className="hint">{passwordProtected ? t('This project currently requires a password.') : t('This project is open — no password.')}</p>
              {passwordProtected && (
                <label className="settings-field">
                  <span>{t('Current password')}</span>
                  <input
                    type="password"
                    autoComplete="current-password"
                    value={currentPassword}
                    onChange={(event) => setCurrentPassword(event.target.value)}
                    disabled={passwordBusy}
                  />
                </label>
              )}
              <label className="settings-field">
                <span>{passwordProtected ? t('New password') : t('Password')}</span>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  disabled={passwordBusy}
                />
              </label>
              <label className="settings-field">
                <span>{t('Confirm password')}</span>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={confirm}
                  onChange={(event) => setConfirm(event.target.value)}
                  disabled={passwordBusy}
                />
              </label>
              {password && confirm && password !== confirm && <p className="warn-line">{t('Passwords do not match')}</p>}
              {passwordMessage && <p className="hint">{passwordMessage}</p>}
              <div className="settings-checks">
                <button
                  type="button"
                  disabled={passwordBusy || !password || password !== confirm}
                  onClick={() => void savePassword()}
                >
                  {passwordProtected ? t('Change password') : t('Set password')}
                </button>
                {passwordProtected && (
                  <button type="button" className="danger" disabled={passwordBusy} onClick={() => void clearPassword()}>
                    {t('Clear password')}
                  </button>
                )}
              </div>
            </section>
          )}
          <section className="settings-section">
            <h3>{t('Projects & clients')}</h3>
            <p className="hint">{t('Use Projects in the top bar to work in another show. That switch stays on this client. Other clients keep the project they already have open.')}</p>
            <p className="hint">
              {t('Live server log:')} <a href="/logs" target="_blank" rel="noreferrer">/logs</a>
              {' · '}
              <a href="/readme" target="_blank" rel="noreferrer">{t('Readme')}</a>
            </p>
          </section>
        </div>
      </div>
    </div>
  )
}
