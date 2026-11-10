import { useCallback, useEffect, useRef, useState } from 'react'
import {
  isSafeSrc,
  type Cue,
  type CueAction,
  type LiveSnapshot,
  type MediaKind,
  type OutputLook,
  type OutputPresence,
  type ShowFile,
} from '@shared/protocol'
import { openShowSocket, type ShowSocket, type SocketStatus } from '../socket'

const OPERATOR_KEY = 'synclab.operator'

function mediaLabel(action: CueAction | null): string | null {
  if (!action) return null
  if (action.kind === 'blackout') return 'Blackout'
  if (action.kind === 'webpage') return action.src || 'Web page'
  return action.fileName || action.src || action.kind
}

function lookLabel(look: OutputLook | null): string {
  if (!look) return 'Black'
  const parts = [mediaLabel(look.visual), mediaLabel(look.audio)].filter((part): part is string => !!part)
  return parts.join(' + ') || 'Black'
}

function presenceLabel(presence: OutputPresence): { text: string; tone: string } {
  const extra = presence.clients > 1 ? ` · ${presence.clients}` : ''
  if (presence.clients === 0) return { text: 'Offline', tone: 'offline' }
  if (presence.arm === 'armed') return { text: `Armed${extra}`, tone: 'armed' }
  if (presence.arm === 'loading') return { text: `Loading${extra}`, tone: 'loading' }
  return { text: `Holding${extra}`, tone: 'holding' }
}

function acceptFor(kind: MediaKind): string {
  if (kind === 'image') return 'image/*,.svg,.webp'
  if (kind === 'video') return 'video/*,.mp4,.webm,.mov,.m4v'
  if (kind === 'audio') return 'audio/*,.mp3,.wav,.ogg,.m4a,.aac,.flac'
  return ''
}

function normalizePage(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return ''
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  return isSafeSrc(withScheme) ? withScheme : null
}

export function ControllerApp() {
  const sockRef = useRef<ShowSocket | null>(null)
  const knownCueIds = useRef<Set<string>>(new Set())
  const selectNew = useRef(false)
  const [status, setStatus] = useState<SocketStatus>('connecting')
  const [show, setShow] = useState<ShowFile | null>(null)
  const [live, setLive] = useState<LiveSnapshot | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [hosts, setHosts] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [uploadingId, setUploadingId] = useState<string | null>(null)
  const [operator, setOperator] = useState(() => localStorage.getItem(OPERATOR_KEY) || 'Operator')
  const [outputDraft, setOutputDraft] = useState('')

  const send = useCallback((msg: Parameters<ShowSocket['send']>[0]) => {
    sockRef.current?.send(msg)
  }, [])

  useEffect(() => {
    const sock = openShowSocket({
      hello: () => ({ type: 'hello', role: 'controller', name: localStorage.getItem(OPERATOR_KEY) || 'Operator' }),
      onStatus: setStatus,
      onMessage: (msg) => {
        if (msg.type === 'rejected') {
          setError(msg.reason)
          return
        }
        if (msg.type !== 'state') return
        if (selectNew.current) {
          const fresh = msg.show.cues.find((cue) => !knownCueIds.current.has(cue.id))
          if (fresh) {
            setSelectedId(fresh.id)
            selectNew.current = false
          }
        }
        knownCueIds.current = new Set(msg.show.cues.map((cue) => cue.id))
        setShow(msg.show)
        setLive(msg.live)
      },
    })
    sockRef.current = sock
    return () => sock.close()
  }, [])

  useEffect(() => {
    fetch('/api/info')
      .then((response) => response.json())
      .then((body: { hosts?: string[] }) => setHosts(body.hosts ?? []))
      .catch(() => setHosts([]))
  }, [])

  useEffect(() => {
    if (!error) return
    const timer = window.setTimeout(() => setError(null), 3500)
    return () => window.clearTimeout(timer)
  }, [error])

  useEffect(() => {
    document.title = show ? `${show.name} · SyncLab` : 'SyncLab'
  }, [show?.name])

  useEffect(() => {
    if (!show) return
    setSelectedId((current) => {
      if (current && show.cues.some((cue) => cue.id === current)) return current
      return live?.standbyCueId ?? show.cues[0]?.id ?? null
    })
  }, [show, live?.standbyCueId])

  useEffect(() => {
    document.querySelector('[data-standby="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [live?.standbyCueId])

  const standby = show?.cues.find((cue) => cue.id === live?.standbyCueId) ?? null
  const selected = show?.cues.find((cue) => cue.id === selectedId) ?? null

  const go = useCallback(() => {
    if (!live?.standbyCueId || status !== 'open') return
    send({ type: 'go', cueId: live.standbyCueId })
  }, [live?.standbyCueId, send, status])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || event.repeat) return
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, select')) return
      event.preventDefault()
      go()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [go])

  const targetIds = new Set(standby?.actions.map((action) => action.outputId) ?? [])
  const nameOf = (outputId: string) => show?.outputs.find((output) => output.id === outputId)?.name ?? outputId
  const loadingNames = (live?.outputs ?? [])
    .filter((output) => targetIds.has(output.outputId) && output.clients > 0 && output.arm === 'loading')
    .map((output) => nameOf(output.outputId))
  const offlineNames = (live?.outputs ?? [])
    .filter((output) => targetIds.has(output.outputId) && output.clients === 0)
    .map((output) => nameOf(output.outputId))

  async function upload(cueId: string, actionId: string, file: File) {
    const body = new FormData()
    body.append('file', file)
    setUploadingId(actionId)
    try {
      const response = await fetch('/api/media', { method: 'POST', body })
      const payload = (await response.json()) as { url?: string; fileName?: string; error?: string }
      if (!response.ok || !payload.url) {
        setError(payload.error || 'Upload failed')
        return
      }
      send({
        type: 'updateAction',
        cueId,
        actionId,
        patch: { src: payload.url, fileName: payload.fileName ?? file.name },
      })
    } catch {
      setError('Upload failed')
    } finally {
      setUploadingId(null)
    }
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="mark" aria-hidden="true" />
          <span className="word">SyncLab</span>
          {show && (
            <TextCommit
              className="show-name"
              value={show.name}
              ariaLabel="Show name"
              onCommit={(name) => send({ type: 'renameShow', name })}
            />
          )}
        </div>
        <div className="presence">
          {error && <span className="err">{error}</span>}
          <span className={status === 'open' ? 'dot on' : 'dot off'} />
          <span className="conn-label">{status === 'open' ? 'Live' : status === 'closed' ? 'Reconnecting' : 'Connecting'}</span>
          {live?.controllers.map((controller) => (
            <span className="who" key={controller.id}>
              {controller.name}
            </span>
          ))}
          <TextCommit
            className="operator"
            value={operator}
            ariaLabel="Your name"
            onCommit={(name) => {
              const next = name.trim() || 'Operator'
              setOperator(next)
              localStorage.setItem(OPERATOR_KEY, next)
              send({ type: 'rename', name: next })
            }}
          />
        </div>
      </header>

      <div className="workspace">
        <aside className="cues">
          <div className="panel-head">
            <h2>Cues</h2>
            <button
              type="button"
              className="text-btn"
              onClick={() => {
                selectNew.current = true
                send({ type: 'addCue' })
              }}
            >
              Add cue
            </button>
          </div>
          <div className="cue-scroll">
            {show?.cues.map((cue, index) => {
              const isStandby = cue.id === live?.standbyCueId
              const isSelected = cue.id === selectedId
              return (
                <div
                  key={cue.id}
                  className={`cue-row${isSelected ? ' is-selected' : ''}${isStandby ? ' is-standby' : ''}`}
                  data-standby={isStandby ? 'true' : 'false'}
                >
                  <button type="button" className="cue-main" onClick={() => setSelectedId(cue.id)} onDoubleClick={() => send({ type: 'setStandby', cueId: cue.id })}>
                    <span className="num">{index + 1}</span>
                    <span className="cue-name">{cue.name}</span>
                    {isStandby && <span className="stby">STBY</span>}
                  </button>
                  <div className="nudge">
                    <button type="button" aria-label="Move cue up" disabled={index === 0} onClick={() => send({ type: 'moveCue', cueId: cue.id, direction: 'up' })}>
                      ↑
                    </button>
                    <button
                      type="button"
                      aria-label="Move cue down"
                      disabled={!show || index === show.cues.length - 1}
                      onClick={() => send({ type: 'moveCue', cueId: cue.id, direction: 'down' })}
                    >
                      ↓
                    </button>
                  </div>
                </div>
              )
            })}
            {show && show.cues.length === 0 && <p className="empty">No cues yet.</p>}
          </div>
        </aside>

        <main className="inspector">
          {selected && show ? (
            <CueInspector
              cue={selected}
              outputs={show.outputs}
              isStandby={selected.id === live?.standbyCueId}
              uploadingId={uploadingId}
              onRename={(name) => send({ type: 'updateCue', cueId: selected.id, name })}
              onStandby={() => send({ type: 'setStandby', cueId: selected.id })}
              onDelete={() => send({ type: 'deleteCue', cueId: selected.id })}
              onAdd={(outputId, kind) => send({ type: 'addAction', cueId: selected.id, outputId, kind })}
              onPatch={(actionId, patch) => send({ type: 'updateAction', cueId: selected.id, actionId, patch })}
              onRemove={(actionId) => send({ type: 'removeAction', cueId: selected.id, actionId })}
              onUpload={(actionId, file) => void upload(selected.id, actionId, file)}
              onError={setError}
            />
          ) : (
            <p className="empty">Select a cue, or add one.</p>
          )}
        </main>

        <aside className="outputs">
          <div className="panel-head">
            <h2>Outputs</h2>
          </div>
          <div className="output-scroll">
            {show?.outputs.map((output) => {
              const presence = live?.outputs.find((item) => item.outputId === output.id)
              const pill = presence ? presenceLabel(presence) : { text: 'Offline', tone: 'offline' }
              const localUrl = `${location.origin}/out/${encodeURIComponent(output.id)}`
              const shareHost = location.hostname === 'localhost' || location.hostname === '127.0.0.1' ? hosts[0] : ''
              const shareUrl = shareHost
                ? `${location.protocol}//${shareHost}${location.port ? `:${location.port}` : ''}/out/${encodeURIComponent(output.id)}`
                : ''
              return (
                <article key={output.id} className="output-card">
                  <div className="output-title">
                    <TextCommit
                      className="output-name"
                      value={output.name}
                      ariaLabel={`${output.name} name`}
                      onCommit={(name) => send({ type: 'renameOutput', outputId: output.id, name })}
                    />
                    <span className={`pill ${pill.tone}`}>{pill.text}</span>
                  </div>
                  <p className="now">Now: {lookLabel(live?.looks[output.id] ?? null)}</p>
                  <div className="out-links">
                    <a href={localUrl} target="_blank" rel="noreferrer">
                      Open
                    </a>
                    <button type="button" className="text-btn danger" onClick={() => send({ type: 'removeOutput', outputId: output.id })}>
                      Remove
                    </button>
                  </div>
                  <input className="lan-url" readOnly value={shareUrl && shareUrl !== localUrl ? shareUrl : localUrl} onFocus={(event) => event.target.select()} aria-label={`${output.name} address`} />
                </article>
              )
            })}
            <form
              className="add-output"
              onSubmit={(event) => {
                event.preventDefault()
                const name = outputDraft.trim()
                if (!name) return
                send({ type: 'addOutput', name })
                setOutputDraft('')
              }}
            >
              <input
                value={outputDraft}
                onChange={(event) => setOutputDraft(event.target.value)}
                placeholder="New output name"
                aria-label="New output name"
              />
              <button type="submit">Add</button>
            </form>
          </div>
        </aside>
      </div>

      <footer className="transport">
        <button type="button" className="go" disabled={!standby || status !== 'open'} onClick={go}>
          GO
        </button>
        <div className="transport-meta">
          <p>
            Standby: <strong>{standby?.name ?? 'none'}</strong>
          </p>
          {loadingNames.length > 0 && <p className="warn-line">Loading: {loadingNames.join(', ')}</p>}
          {offlineNames.length > 0 && <p className="muted-line">Offline: {offlineNames.join(', ')}</p>}
          <p className="muted-line">Space fires the standby cue · rev {live?.revision ?? 0}</p>
        </div>
        <button type="button" className="panic" disabled={status !== 'open'} onClick={() => send({ type: 'panic' })}>
          Panic
        </button>
      </footer>
    </div>
  )
}

function CueInspector({
  cue,
  outputs,
  isStandby,
  uploadingId,
  onRename,
  onStandby,
  onDelete,
  onAdd,
  onPatch,
  onRemove,
  onUpload,
  onError,
}: {
  cue: Cue
  outputs: ShowFile['outputs']
  isStandby: boolean
  uploadingId: string | null
  onRename: (name: string) => void
  onStandby: () => void
  onDelete: () => void
  onAdd: (outputId: string, kind: MediaKind) => void
  onPatch: (actionId: string, patch: { outputId?: string; kind?: MediaKind; src?: string | null; fileName?: string | null; loop?: boolean; volume?: number }) => void
  onRemove: (actionId: string) => void
  onUpload: (actionId: string, file: File) => void
  onError: (message: string) => void
}) {
  const [draftOutput, setDraftOutput] = useState(outputs[0]?.id ?? '')
  const [draftKind, setDraftKind] = useState<MediaKind>('image')

  useEffect(() => {
    if (!outputs.some((output) => output.id === draftOutput)) setDraftOutput(outputs[0]?.id ?? '')
  }, [outputs, draftOutput])

  return (
    <div className="inspector-body">
      <div className="panel-head">
        <h2>Cue</h2>
        <div className="head-actions">
          <button type="button" className="text-btn" disabled={isStandby} onClick={onStandby}>
            Set standby
          </button>
          <button type="button" className="text-btn danger" onClick={onDelete}>
            Delete cue
          </button>
        </div>
      </div>
      <div className="inspector-scroll">
        <label className="field">
          <span>Name</span>
          <TextCommit value={cue.name} ariaLabel="Cue name" onCommit={onRename} />
        </label>
        <div className="actions">
          {cue.actions.map((action) => (
            <article key={action.id} className="action">
              <label className="field">
                <span>Output</span>
                <select value={action.outputId} onChange={(event) => onPatch(action.id, { outputId: event.target.value })}>
                  {outputs.map((output) => (
                    <option key={output.id} value={output.id}>
                      {output.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>Media</span>
                <select value={action.kind} onChange={(event) => onPatch(action.id, { kind: event.target.value as MediaKind })}>
                  <option value="image">Image</option>
                  <option value="video">Video</option>
                  <option value="audio">Audio</option>
                  <option value="webpage">Web page</option>
                  <option value="blackout">Blackout</option>
                </select>
              </label>
              {action.kind === 'webpage' && (
                <label className="field">
                  <span>Page URL</span>
                  <TextCommit
                    value={action.src ?? ''}
                    ariaLabel="Page URL"
                    placeholder="https://"
                    onCommit={(value) => {
                      const next = normalizePage(value)
                      if (next === null) {
                        onError('Use an http or https address')
                        return
                      }
                      onPatch(action.id, { src: next || null, fileName: null })
                    }}
                  />
                </label>
              )}
              {(action.kind === 'image' || action.kind === 'video' || action.kind === 'audio') && (
                <label className="field">
                  <span>File</span>
                  <span className="file-btn">
                    {uploadingId === action.id ? 'Uploading…' : action.fileName || action.src || 'Choose file'}
                    <input
                      type="file"
                      hidden
                      accept={acceptFor(action.kind)}
                      disabled={uploadingId === action.id}
                      onChange={(event) => {
                        const file = event.target.files?.[0]
                        event.target.value = ''
                        if (file) onUpload(action.id, file)
                      }}
                    />
                  </span>
                </label>
              )}
              {(action.kind === 'video' || action.kind === 'audio') && (
                <div className="media-options">
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={!!action.loop}
                      onChange={(event) => onPatch(action.id, { loop: event.target.checked })}
                    />
                    Loop
                  </label>
                  <label className="field volume">
                    <span>Volume {Math.round((action.volume ?? 1) * 100)}</span>
                    <VolumeField value={action.volume ?? 1} onCommit={(volume) => onPatch(action.id, { volume })} />
                  </label>
                </div>
              )}
              <button type="button" className="text-btn danger" onClick={() => onRemove(action.id)}>
                Remove action
              </button>
            </article>
          ))}
          {cue.actions.length === 0 && <p className="empty">This cue changes nothing. GO still advances standby.</p>}
        </div>
        <form
          className="add-action"
          onSubmit={(event) => {
            event.preventDefault()
            if (!draftOutput) return
            onAdd(draftOutput, draftKind)
          }}
        >
          <select value={draftOutput} onChange={(event) => setDraftOutput(event.target.value)} aria-label="Output for the new action">
            {outputs.map((output) => (
              <option key={output.id} value={output.id}>
                {output.name}
              </option>
            ))}
          </select>
          <select value={draftKind} onChange={(event) => setDraftKind(event.target.value as MediaKind)} aria-label="Media for the new action">
            <option value="image">Image</option>
            <option value="video">Video</option>
            <option value="audio">Audio</option>
            <option value="webpage">Web page</option>
            <option value="blackout">Blackout</option>
          </select>
          <button type="submit" disabled={!draftOutput}>
            Add action
          </button>
        </form>
      </div>
    </div>
  )
}

function TextCommit({
  value,
  onCommit,
  className,
  ariaLabel,
  placeholder,
}: {
  value: string
  onCommit: (value: string) => void
  className?: string
  ariaLabel: string
  placeholder?: string
}) {
  const [draft, setDraft] = useState(value)
  const focused = useRef(false)
  useEffect(() => {
    if (!focused.current) setDraft(value)
  }, [value])
  return (
    <input
      className={className}
      aria-label={ariaLabel}
      placeholder={placeholder}
      value={draft}
      onFocus={() => {
        focused.current = true
      }}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        focused.current = false
        if (draft !== value) onCommit(draft)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur()
      }}
    />
  )
}

function VolumeField({ value, onCommit }: { value: number; onCommit: (volume: number) => void }) {
  const [draft, setDraft] = useState(value)
  useEffect(() => setDraft(value), [value])
  return (
    <input
      type="range"
      min={0}
      max={1}
      step={0.01}
      value={draft}
      aria-label="Volume"
      onChange={(event) => setDraft(Number(event.target.value))}
      onPointerUp={(event) => onCommit(Number((event.target as HTMLInputElement).value))}
      onKeyUp={(event) => onCommit(Number((event.target as HTMLInputElement).value))}
      onBlur={(event) => onCommit(Number(event.target.value))}
    />
  )
}
