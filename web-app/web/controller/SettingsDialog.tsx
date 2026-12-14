import { useEffect, useState } from 'react'
import { t, useI18n } from '../i18n'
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

export function SettingsDialog({
  shortcuts,
  layout,
  onShortcuts,
  onLayout,
  onClose,
}: {
  shortcuts: ShortcutMap
  layout: PanelLayout
  onShortcuts: (next: ShortcutMap) => void
  onLayout: (next: PanelLayout) => void
  onClose: () => void
}) {
  useI18n()
  const [draft, setDraft] = useState(shortcuts)
  const [listening, setListening] = useState<ShortcutAction | null>(null)
  const [hint, setHint] = useState<string | null>(null)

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
