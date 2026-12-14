import { useEffect, useRef, useState } from 'react'
import { LangSwitch, t, useI18n } from '../i18n'

interface LogEntry {
  id: number
  at: number
  level: 'info' | 'warn' | 'error'
  message: string
}

function formatTime(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, { hour12: false })
}

export function LogsApp() {
  const { locale } = useI18n()
  const [entries, setEntries] = useState<LogEntry[]>([])
  const [error, setError] = useState<string | null>(null)
  const [paused, setPaused] = useState(false)
  const [filter, setFilter] = useState('')
  const bottomRef = useRef<HTMLDivElement>(null)
  const lastId = useRef(0)
  const pausedRef = useRef(paused)
  pausedRef.current = paused

  useEffect(() => {
    document.title = t('Logs · PLab')
  }, [locale])

  useEffect(() => {
    let cancelled = false
    async function pull(initial: boolean) {
      if (pausedRef.current && !initial) return
      try {
        const query = initial || lastId.current === 0 ? '?limit=300' : `?after=${lastId.current}&limit=200`
        const response = await fetch(`/api/logs${query}`)
        if (!response.ok) throw new Error('Could not load logs')
        const body = (await response.json()) as { entries?: LogEntry[] }
        const next = body.entries ?? []
        if (cancelled || !next.length) {
          setError(null)
          return
        }
        lastId.current = next[next.length - 1].id
        setEntries((current) => {
          if (initial || current.length === 0) return next
          const known = new Set(current.map((entry) => entry.id))
          const fresh = next.filter((entry) => !known.has(entry.id))
          if (!fresh.length) return current
          return [...current, ...fresh].slice(-1000)
        })
        setError(null)
      } catch {
        if (!cancelled) setError('Reconnecting to the show server…')
      }
    }
    void pull(true)
    const timer = window.setInterval(() => void pull(false), 1000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [])

  useEffect(() => {
    if (paused) return
    bottomRef.current?.scrollIntoView({ block: 'end' })
  }, [entries, paused])

  const needle = filter.trim().toLowerCase()
  const visible = needle
    ? entries.filter((entry) => entry.message.toLowerCase().includes(needle) || entry.level.includes(needle))
    : entries

  return (
    <div className="logs-app">
      <header className="logs-top">
        <div className="brand">
          <img className="mark" src="/favicon.svg" alt="" />
          <span className="word">PLab</span>
          <strong>{t('Logs')}</strong>
        </div>
        <div className="logs-tools">
          {error && <span className="err">{t(error)}</span>}
          <LangSwitch />
          <input
            className="logs-filter"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder={t('Filter')}
            aria-label={t('Filter logs')}
          />
          <button type="button" className="text-btn" onClick={() => setPaused((value) => !value)}>
            {paused ? t('Resume') : t('Pause')}
          </button>
          <button
            type="button"
            className="text-btn"
            onClick={() => {
              setEntries([])
              lastId.current = 0
            }}
          >
            {t('Clear view')}
          </button>
          <a className="text-btn" href="/readme">
            {t('Readme')}
          </a>
          <a className="text-btn" href="/">
            {t('Controller')}
          </a>
        </div>
      </header>
      <pre className="logs-stream" aria-live="polite">
        {visible.length === 0 && <span className="empty">{t('No log lines yet. Fire a cue from the controller to see activity.')}</span>}
        {visible.map((entry) => (
          <div key={entry.id} className={`log-line level-${entry.level}`}>
            <span className="log-time">{formatTime(entry.at)}</span>
            <span className="log-level">{entry.level}</span>
            <span className="log-msg">{entry.message}</span>
          </div>
        ))}
        <div ref={bottomRef} />
      </pre>
    </div>
  )
}
