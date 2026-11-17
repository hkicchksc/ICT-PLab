import { useCallback, useEffect, useRef, useState } from 'react'
import {
  DEFAULT_AUTO_AFTER_MS,
  DEFAULT_FADE_MS,
  MAX_AUTO_AFTER_MS,
  MAX_FADE_MS,
  actionSummary,
  clampFadeMs,
  cueWarnings,
  isOscAddress,
  isOscHost,
  isSafeSrc,
  mediaKindsFor,
  outputKindOf,
  type ActionPatch,
  type Cue,
  type CueAction,
  type CueContinue,
  type LiveSnapshot,
  type MediaKind,
  type MidiMessageKind,
  type OscArg,
  type OscArgType,
  type OutputKind,
  type OutputLook,
  type OutputPresence,
  type ShowFile,
} from '@shared/protocol'
import { openShowSocket, type ShowSocket, type SocketStatus } from '../socket'

const OPERATOR_KEY = 'synclab.operator'

function mediaLabel(action: CueAction | null): string | null {
  if (!action) return null
  return actionSummary(action)
}

const KIND_LABEL: Record<MediaKind, string> = {
  image: 'Image',
  video: 'Video',
  audio: 'Audio',
  webpage: 'Web page',
  blackout: 'Blackout',
  osc: 'OSC',
  midi: 'MIDI',
  fade: 'Fade',
  title: 'Title',
}

function devicePill(kind: OutputKind, presence: OutputPresence | undefined): { text: string; tone: string } {
  if (!presence || presence.arm === 'holding') return { text: 'Idle', tone: 'holding' }
  if (presence.arm === 'armed') return { text: 'Ready', tone: 'armed' }
  return { text: kind === 'osc' ? 'Set address' : 'Choose port', tone: 'loading' }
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

function formatSeconds(ms: number): string {
  const seconds = ms / 1000
  const text = Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1)
  return `${text}s`
}

function formatRemain(ms: number): string {
  const seconds = Math.max(0, ms) / 1000
  const text = seconds >= 10 ? String(Math.ceil(seconds)) : seconds.toFixed(1)
  return `${text}s`
}

function followMark(cue: Cue, cues: Cue[]): string | null {
  const target = cue.loopToCueId ? cues.findIndex((item) => item.id === cue.loopToCueId) : -1
  const targetName = target >= 0 ? `${target + 1} ${cues[target].name}` : ''
  if (cue.continue === 'follow') return targetName ? `Follow → ${targetName}` : 'Follow'
  if (cue.continue !== 'auto') return null
  const after = formatSeconds(cue.autoAfterMs ?? 0)
  if (!targetName) return `Auto ${after}`
  return `Loop → ${targetName} · ${after}`
}

function followMode(cue: Cue): 'wait' | 'auto' | 'follow' | 'loop' {
  if (cue.continue === 'follow') return 'follow'
  if (cue.continue !== 'auto') return 'wait'
  return cue.loopToCueId ? 'loop' : 'auto'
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
  const [outputKind, setOutputKind] = useState<OutputKind>('screen')
  const [skew, setSkew] = useState(0)
  const [now, setNow] = useState(() => Date.now())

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
        setSkew(msg.serverNow - Date.now())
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

  const pendingCueId = live?.pendingAuto?.cueId ?? null
  const fadingUntil = live?.fadingUntil ?? null
  useEffect(() => {
    if (!pendingCueId && !fadingUntil) return
    setNow(Date.now())
    const id = window.setInterval(() => setNow(Date.now()), 200)
    return () => window.clearInterval(id)
  }, [pendingCueId, fadingUntil])

  const standby = show?.cues.find((cue) => cue.id === live?.standbyCueId) ?? null
  const selected = show?.cues.find((cue) => cue.id === selectedId) ?? null

  const go = useCallback(() => {
    if (!live?.standbyCueId || status !== 'open') return
    send({ type: 'go', cueId: live.standbyCueId })
  }, [live?.standbyCueId, send, status])

  const fadeOrCut = useCallback(() => {
    if (status !== 'open') return
    const until = live?.fadingUntil
    if (until && until > Date.now() + skew) send({ type: 'panic' })
    else send({ type: 'fadeStop' })
  }, [live?.fadingUntil, send, skew, status])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, select')) return
      if (event.code === 'Space' && !event.repeat) {
        event.preventDefault()
        go()
      }
      if (event.code === 'Escape' && !event.repeat) {
        event.preventDefault()
        fadeOrCut()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [fadeOrCut, go])

  const targetIds = new Set(standby?.actions.map((action) => action.outputId) ?? [])
  const nameOf = (outputId: string) => show?.outputs.find((output) => output.id === outputId)?.name ?? outputId
  const kindOfId = (outputId: string) => outputKindOf(show?.outputs.find((output) => output.id === outputId) ?? { kind: 'screen' })
  const loadingNames = (live?.outputs ?? [])
    .filter((output) => targetIds.has(output.outputId) && kindOfId(output.outputId) === 'screen' && output.clients > 0 && output.arm === 'loading')
    .map((output) => nameOf(output.outputId))
  const setupNames = (live?.outputs ?? [])
    .filter((output) => targetIds.has(output.outputId) && kindOfId(output.outputId) !== 'screen' && output.arm === 'loading')
    .map((output) => nameOf(output.outputId))
  const offlineNames = (live?.outputs ?? [])
    .filter((output) => targetIds.has(output.outputId) && kindOfId(output.outputId) === 'screen' && output.clients === 0)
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
              disabled={!!show.locked}
              onCommit={(name) => send({ type: 'renameShow', name })}
            />
          )}
          {show && (
            <button
              type="button"
              className="text-btn"
              disabled={status !== 'open'}
              onClick={() => send({ type: 'setLocked', locked: !show.locked })}
            >
              {show.locked ? 'Unlock' : 'Lock'}
            </button>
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
              disabled={!!show?.locked}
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
              const mark = followMark(cue, show.cues)
              const warnings = cueWarnings(cue, show.outputs, live?.midiPorts ?? [])
              const waiting = live?.pendingAuto?.cueId === cue.id ? live.pendingAuto : null
              const remain = waiting && !waiting.followCueId ? waiting.goAt - (now + skew) : null
              const followWait = waiting?.followCueId ? 'when media ends' : ''
              return (
                <div
                  key={cue.id}
                  className={`cue-row${isSelected ? ' is-selected' : ''}${isStandby ? ' is-standby' : ''}`}
                  data-standby={isStandby ? 'true' : 'false'}
                >
                  <button type="button" className="cue-main" onClick={() => setSelectedId(cue.id)} onDoubleClick={() => send({ type: 'setStandby', cueId: cue.id })}>
                    <span className="num">{index + 1}</span>
                    <span className="cue-text">
                      <span className="cue-name">{cue.name}</span>
                      {cue.note && <span className="cue-note">{cue.note}</span>}
                      {(mark || remain !== null || followWait) && (
                        <span className="cue-follow">
                          {mark}
                          {mark && (remain !== null || followWait) ? ' · ' : ''}
                          {remain !== null ? `in ${formatRemain(remain)}` : followWait}
                        </span>
                      )}
                    </span>
                    {warnings.length > 0 && (
                      <span className="warn-badge" title={warnings.join('\n')}>
                        {warnings.length}
                      </span>
                    )}
                    {isStandby && <span className="stby">STBY</span>}
                  </button>
                  <div className="nudge">
                    <button type="button" aria-label="Move cue up" disabled={!!show.locked || index === 0} onClick={() => send({ type: 'moveCue', cueId: cue.id, direction: 'up' })}>
                      ↑
                    </button>
                    <button
                      type="button"
                      aria-label="Move cue down"
                      disabled={!!show.locked || !show || index === show.cues.length - 1}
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
              cues={show.cues}
              outputs={show.outputs}
              isStandby={selected.id === live?.standbyCueId}
              locked={!!show.locked}
              warnings={cueWarnings(selected, show.outputs, live?.midiPorts ?? [])}
              uploadingId={uploadingId}
              onRename={(name) => send({ type: 'updateCue', cueId: selected.id, name })}
              onUpdate={(patch) => send({ type: 'updateCue', cueId: selected.id, ...patch })}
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
              const kind = outputKindOf(output)
              const presence = live?.outputs.find((item) => item.outputId === output.id)
              const pill = kind === 'screen' ? (presence ? presenceLabel(presence) : { text: 'Offline', tone: 'offline' }) : devicePill(kind, presence)
              const localUrl = `${location.origin}/out/${encodeURIComponent(output.id)}`
              const shareHost = location.hostname === 'localhost' || location.hostname === '127.0.0.1' ? hosts[0] : ''
              const shareUrl = shareHost
                ? `${location.protocol}//${shareHost}${location.port ? `:${location.port}` : ''}/out/${encodeURIComponent(output.id)}`
                : ''
              const now = kind === 'screen' ? lookLabel(live?.looks[output.id] ?? null) : live?.sent?.[output.id] || 'Idle'
              return (
                <article key={output.id} className="output-card">
                  <div className="output-title">
                    <TextCommit
                      className="output-name"
                      value={output.name}
                      ariaLabel={`${output.name} name`}
                      disabled={!!show.locked}
                      onCommit={(name) => send({ type: 'renameOutput', outputId: output.id, name })}
                    />
                    <span className={`pill ${pill.tone}`}>{pill.text}</span>
                  </div>
                  {kind !== 'screen' && <p className="kind-tag">{kind === 'osc' ? 'OSC' : 'MIDI'}</p>}
                  <p className="now">Now: {now}</p>
                  {kind === 'osc' && (
                    <>
                      <label className="field">
                        <span>Host</span>
                        <HostField
                          value={output.host ?? '127.0.0.1'}
                          disabled={!!show.locked}
                          onCommit={(host) => send({ type: 'updateOutput', outputId: output.id, host })}
                          onError={setError}
                        />
                      </label>
                      <label className="field">
                        <span>Port</span>
                        <IntField
                          value={output.port ?? 8000}
                          min={1}
                          max={65535}
                          ariaLabel={`${output.name} port`}
                          disabled={!!show.locked}
                          onCommit={(port) => send({ type: 'updateOutput', outputId: output.id, port })}
                        />
                      </label>
                    </>
                  )}
                  {kind === 'midi' && (
                    <label className="field">
                      <span>Port on this server</span>
                      <select
                        aria-label={`${output.name} MIDI port`}
                        value={output.midiPort ?? ''}
                        disabled={!!show.locked}
                        onChange={(event) => send({ type: 'updateOutput', outputId: output.id, midiPort: event.target.value })}
                      >
                        <option value="">Select a port</option>
                        {output.midiPort && !(live?.midiPorts ?? []).includes(output.midiPort) && (
                          <option value={output.midiPort}>{output.midiPort} (missing)</option>
                        )}
                        {(live?.midiPorts ?? []).map((port) => (
                          <option key={port} value={port}>
                            {port}
                          </option>
                        ))}
                      </select>
                      {(live?.midiPorts.length ?? 0) === 0 && <span className="hint">No MIDI ports found on the show server.</span>}
                    </label>
                  )}
                  {kind === 'screen' && (
                    <>
                      <div className="out-links">
                        <a href={localUrl} target="_blank" rel="noreferrer">
                          Open
                        </a>
                        <button type="button" className="text-btn danger" disabled={!!show.locked} onClick={() => send({ type: 'removeOutput', outputId: output.id })}>
                          Remove
                        </button>
                      </div>
                      <input className="lan-url" readOnly value={shareUrl && shareUrl !== localUrl ? shareUrl : localUrl} onFocus={(event) => event.target.select()} aria-label={`${output.name} address`} />
                    </>
                  )}
                  {kind !== 'screen' && (
                    <div className="out-links">
                      <button type="button" className="text-btn danger" disabled={!!show.locked} onClick={() => send({ type: 'removeOutput', outputId: output.id })}>
                        Remove
                      </button>
                    </div>
                  )}
                </article>
              )
            })}
            <form
              className="add-output"
              onSubmit={(event) => {
                event.preventDefault()
                const name = outputDraft.trim()
                if (!name) return
                send({ type: 'addOutput', name, kind: outputKind })
                setOutputDraft('')
              }}
            >
              <input
                value={outputDraft}
                onChange={(event) => setOutputDraft(event.target.value)}
                placeholder="New output name"
                aria-label="New output name"
                disabled={!!show?.locked}
              />
              <select aria-label="New output kind" value={outputKind} disabled={!!show?.locked} onChange={(event) => setOutputKind(event.target.value as OutputKind)}>
                <option value="screen">Screen</option>
                <option value="osc">OSC</option>
                <option value="midi">MIDI</option>
              </select>
              <button type="submit" disabled={!!show?.locked}>
                Add
              </button>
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
          {setupNames.length > 0 && <p className="warn-line">Not ready: {setupNames.join(', ')}</p>}
          {offlineNames.length > 0 && <p className="muted-line">Offline: {offlineNames.join(', ')}</p>}
          {standby && show && cueWarnings(standby, show.outputs, live?.midiPorts ?? []).length > 0 && (
            <p className="warn-line">{cueWarnings(standby, show.outputs, live?.midiPorts ?? []).join(' · ')}</p>
          )}
          {fadingUntil !== null && fadingUntil > now + skew && <p className="warn-line">Fading out</p>}
          <p className="muted-line">Space fires · Esc fades, Esc again cuts · rev {live?.revision ?? 0}</p>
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
  cues,
  outputs,
  isStandby,
  locked,
  warnings,
  uploadingId,
  onRename,
  onUpdate,
  onStandby,
  onDelete,
  onAdd,
  onPatch,
  onRemove,
  onUpload,
  onError,
}: {
  cue: Cue
  cues: Cue[]
  outputs: ShowFile['outputs']
  isStandby: boolean
  locked: boolean
  warnings: string[]
  uploadingId: string | null
  onRename: (name: string) => void
  onUpdate: (patch: {
    continue?: CueContinue
    autoAfterMs?: number
    loopToCueId?: string | null
    note?: string
    preWaitMs?: number
    followActionId?: string | null
  }) => void
  onStandby: () => void
  onDelete: () => void
  onAdd: (outputId: string, kind: MediaKind) => void
  onPatch: (actionId: string, patch: ActionPatch) => void
  onRemove: (actionId: string) => void
  onUpload: (actionId: string, file: File) => void
  onError: (message: string) => void
}) {
  const [draftOutput, setDraftOutput] = useState(outputs[0]?.id ?? '')
  const [draftKind, setDraftKind] = useState<MediaKind>('image')
  const mode = followMode(cue)
  const draftOutputDef = outputs.find((output) => output.id === draftOutput)
  const kindChoices = mediaKindsFor(outputKindOf(draftOutputDef ?? { kind: 'screen' }))
  const activeKind = kindChoices.includes(draftKind) ? draftKind : kindChoices[0]

  useEffect(() => {
    if (!outputs.some((output) => output.id === draftOutput)) setDraftOutput(outputs[0]?.id ?? '')
  }, [outputs, draftOutput])

  function setMode(next: 'wait' | 'auto' | 'follow' | 'loop') {
    if (next === 'wait') {
      onUpdate({ continue: 'manual' })
      return
    }
    if (next === 'follow') {
      onUpdate({ continue: 'follow', loopToCueId: null })
      return
    }
    const autoAfterMs = cue.autoAfterMs ?? DEFAULT_AUTO_AFTER_MS
    if (next === 'auto') {
      onUpdate({ continue: 'auto', autoAfterMs, loopToCueId: null })
      return
    }
    const known = cue.loopToCueId && cues.some((item) => item.id === cue.loopToCueId)
    onUpdate({ continue: 'auto', autoAfterMs, loopToCueId: known ? cue.loopToCueId : cue.id })
  }

  return (
    <div className="inspector-body">
      <div className="panel-head">
        <h2>Cue</h2>
        <div className="head-actions">
          <button type="button" className="text-btn" disabled={isStandby} onClick={onStandby}>
            Set standby
          </button>
          <button type="button" className="text-btn danger" disabled={locked} onClick={onDelete}>
            Delete cue
          </button>
        </div>
      </div>
      <fieldset className="inspector-scroll plain-set" disabled={locked}>
        {warnings.length > 0 && (
          <div className="warn-list">
            {warnings.map((warning) => (
              <p key={warning} className="warn-line">
                {warning}
              </p>
            ))}
          </div>
        )}
        <label className="field">
          <span>Name</span>
          <TextCommit value={cue.name} ariaLabel="Cue name" onCommit={onRename} />
        </label>
        <label className="field">
          <span>Note</span>
          <NoteField value={cue.note ?? ''} onCommit={(note) => onUpdate({ note })} />
        </label>
        <label className="field">
          <span>Pre-wait</span>
          <SecondsField ms={cue.preWaitMs ?? 0} ariaLabel="Pre-wait" onCommit={(preWaitMs) => onUpdate({ preWaitMs })} />
        </label>
        <label className="field">
          <span>After this cue</span>
          <select aria-label="After this cue" value={mode} onChange={(event) => setMode(event.target.value as 'wait' | 'auto' | 'follow' | 'loop')}>
            <option value="wait">Wait for GO</option>
            <option value="auto">Auto next</option>
            <option value="follow">When media ends</option>
            <option value="loop">Loop to cue</option>
          </select>
        </label>
        {(mode === 'auto' || mode === 'loop') && (
          <label className="field">
            <span>After</span>
            <SecondsField ms={cue.autoAfterMs ?? DEFAULT_AUTO_AFTER_MS} onCommit={(autoAfterMs) => onUpdate({ autoAfterMs })} />
          </label>
        )}
        {mode === 'loop' && (
          <label className="field">
            <span>Loop to</span>
            <select
              aria-label="Loop to cue"
              value={cues.some((item) => item.id === cue.loopToCueId) ? cue.loopToCueId : cue.id}
              onChange={(event) => onUpdate({ loopToCueId: event.target.value })}
            >
              {cues.map((item, index) => (
                <option key={item.id} value={item.id}>
                  {index + 1} {item.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {mode === 'follow' && (
          <>
            <label className="field">
              <span>Follow</span>
              <select
                aria-label="Follow action"
                value={cue.actions.some((action) => action.id === cue.followActionId) ? cue.followActionId : ''}
                onChange={(event) => onUpdate({ followActionId: event.target.value || null })}
              >
                <option value="">First audio or video</option>
                {cue.actions
                  .filter((action) => action.kind === 'audio' || action.kind === 'video')
                  .map((action) => (
                    <option key={action.id} value={action.id}>
                      {actionSummary(action)}
                    </option>
                  ))}
              </select>
            </label>
            <label className="field">
              <span>Then</span>
              <select
                aria-label="Cue after the media ends"
                value={cue.loopToCueId ?? ''}
                onChange={(event) => onUpdate({ loopToCueId: event.target.value || null })}
              >
                <option value="">Next cue</option>
                {cues.map((item, index) => (
                  <option key={item.id} value={item.id}>
                    {index + 1} {item.name}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
        <div className="actions">
          {cue.actions.map((action) => (
            <article key={action.id} className="action">
              <label className="field">
                <span>Output</span>
                <select value={action.outputId} onChange={(event) => onPatch(action.id, { outputId: event.target.value })}>
                  {outputs.map((output) => {
                    const tag = outputKindOf(output) === 'osc' ? 'OSC' : outputKindOf(output) === 'midi' ? 'MIDI' : ''
                    return (
                      <option key={output.id} value={output.id}>
                        {tag ? `${output.name} · ${tag}` : output.name}
                      </option>
                    )
                  })}
                </select>
              </label>
              {outputKindOf(outputs.find((output) => output.id === action.outputId) ?? { kind: 'screen' }) === 'screen' && (
                <label className="field">
                  <span>Media</span>
                  <select value={action.kind} onChange={(event) => onPatch(action.id, { kind: event.target.value as MediaKind })}>
                    <option value="image">Image</option>
                    <option value="video">Video</option>
                    <option value="audio">Audio</option>
                    <option value="webpage">Web page</option>
                    <option value="title">Title</option>
                    <option value="fade">Fade</option>
                    <option value="blackout">Blackout</option>
                  </select>
                </label>
              )}
              {action.kind === 'osc' && <OscFields action={action} onPatch={(patch) => onPatch(action.id, patch)} onError={onError} />}
              {action.kind === 'midi' && <MidiFields action={action} onPatch={(patch) => onPatch(action.id, patch)} />}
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
              {action.kind === 'title' && (
                <label className="field">
                  <span>Title</span>
                  <TextCommit value={action.titleText ?? ''} ariaLabel="Title text" onCommit={(titleText) => onPatch(action.id, { titleText })} />
                </label>
              )}
              {action.kind === 'fade' && (
                <>
                  <label className="field volume">
                    <span>Level {Math.round((action.volume ?? 0) * 100)}</span>
                    <VolumeField value={action.volume ?? 0} onCommit={(volume) => onPatch(action.id, { volume })} />
                  </label>
                  <label className="field">
                    <span>Duration</span>
                    <SecondsField
                      ms={action.durationMs ?? DEFAULT_FADE_MS}
                      maxMs={MAX_FADE_MS}
                      ariaLabel="Fade duration"
                      onCommit={(durationMs) => onPatch(action.id, { durationMs: clampFadeMs(durationMs) })}
                    />
                  </label>
                </>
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
              {(action.kind === 'image' || action.kind === 'video' || action.kind === 'audio' || action.kind === 'webpage' || action.kind === 'title') && (
                <FadeTimes action={action} onPatch={(patch) => onPatch(action.id, patch)} />
              )}
              {action.kind === 'blackout' && (
                <label className="field">
                  <span>Fade out</span>
                  <SecondsField
                    ms={action.fadeOutMs ?? 0}
                    maxMs={MAX_FADE_MS}
                    ariaLabel="Fade out"
                    onCommit={(fadeOutMs) => onPatch(action.id, { fadeOutMs: clampFadeMs(fadeOutMs) })}
                  />
                </label>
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
            onAdd(draftOutput, activeKind)
          }}
        >
          <select value={draftOutput} onChange={(event) => setDraftOutput(event.target.value)} aria-label="Output for the new action">
            {outputs.map((output) => {
              const tag = outputKindOf(output) === 'osc' ? 'OSC' : outputKindOf(output) === 'midi' ? 'MIDI' : ''
              return (
                <option key={output.id} value={output.id}>
                  {tag ? `${output.name} · ${tag}` : output.name}
                </option>
              )
            })}
          </select>
          <select value={activeKind} onChange={(event) => setDraftKind(event.target.value as MediaKind)} aria-label="Media for the new action">
            {kindChoices.map((kind) => (
              <option key={kind} value={kind}>
                {KIND_LABEL[kind]}
              </option>
            ))}
          </select>
          <button type="submit" disabled={!draftOutput}>
            Add action
          </button>
        </form>
      </fieldset>
    </div>
  )
}

function FadeTimes({ action, onPatch }: { action: CueAction; onPatch: (patch: ActionPatch) => void }) {
  const layered = action.kind === 'audio' || action.kind === 'video'
  return (
    <div className="fade-times">
      <label className="field">
        <span>Fade in</span>
        <SecondsField
          ms={action.fadeInMs ?? 0}
          maxMs={MAX_FADE_MS}
          ariaLabel="Fade in"
          onCommit={(fadeInMs) => onPatch({ fadeInMs: clampFadeMs(fadeInMs) })}
        />
      </label>
      <label className="field">
        <span>Fade out</span>
        <SecondsField
          ms={action.fadeOutMs ?? 0}
          maxMs={MAX_FADE_MS}
          ariaLabel="Fade out"
          onCommit={(fadeOutMs) => onPatch({ fadeOutMs: clampFadeMs(fadeOutMs) })}
        />
      </label>
      {layered && (
        <label className="check">
          <input type="checkbox" checked={!!action.fadeOthers} onChange={(event) => onPatch({ fadeOthers: event.target.checked })} />
          Fade and stop the others
        </label>
      )}
    </div>
  )
}

function SecondsField({
  ms,
  onCommit,
  maxMs = MAX_AUTO_AFTER_MS,
  ariaLabel = 'After',
}: {
  ms: number
  onCommit: (ms: number) => void
  maxMs?: number
  ariaLabel?: string
}) {
  const seconds = ms / 1000
  const [draft, setDraft] = useState(String(seconds))
  const focused = useRef(false)
  useEffect(() => {
    if (!focused.current) setDraft(String(seconds))
  }, [seconds])
  return (
    <input
      type="number"
      min={0}
      max={maxMs / 1000}
      step={0.1}
      aria-label={ariaLabel}
      value={draft}
      onFocus={() => {
        focused.current = true
      }}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        focused.current = false
        const parsed = Number(draft)
        if (!Number.isFinite(parsed)) {
          setDraft(String(seconds))
          return
        }
        onCommit(Math.min(maxMs, Math.max(0, Math.round(parsed * 1000))))
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur()
      }}
    />
  )
}

function NoteField({ value, onCommit }: { value: string; onCommit: (value: string) => void }) {
  const [draft, setDraft] = useState(value)
  const focused = useRef(false)
  useEffect(() => {
    if (!focused.current) setDraft(value)
  }, [value])
  return (
    <textarea
      className="note"
      aria-label="Cue note"
      rows={2}
      value={draft}
      onFocus={() => {
        focused.current = true
      }}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        focused.current = false
        if (draft !== value) onCommit(draft)
      }}
    />
  )
}

function TextCommit({
  value,
  onCommit,
  className,
  ariaLabel,
  placeholder,
  disabled,
}: {
  value: string
  onCommit: (value: string) => void
  className?: string
  ariaLabel: string
  placeholder?: string
  disabled?: boolean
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
      disabled={disabled}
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

function OscFields({
  action,
  onPatch,
  onError,
}: {
  action: CueAction
  onPatch: (patch: ActionPatch) => void
  onError: (message: string) => void
}) {
  const args = action.oscArgs ?? []
  return (
    <>
      <label className="field">
        <span>Address</span>
        <AddressField
          value={action.oscAddress ?? '/cue'}
          onCommit={(oscAddress) => onPatch({ oscAddress })}
          onError={onError}
        />
      </label>
      <div className="osc-args">
        <span className="field-label">Arguments</span>
        {args.map((arg, index) => (
          <OscArgRow
            key={`${index}-${arg.type}`}
            arg={arg}
            onChange={(next) => onPatch({ oscArgs: args.map((item, itemIndex) => (itemIndex === index ? next : item)) })}
            onRemove={() => onPatch({ oscArgs: args.filter((_, itemIndex) => itemIndex !== index) })}
          />
        ))}
        <button
          type="button"
          className="text-btn"
          disabled={args.length >= 32}
          onClick={() => onPatch({ oscArgs: [...args, { type: 'i', value: 0 }] })}
        >
          Add argument
        </button>
      </div>
    </>
  )
}

function OscArgRow({ arg, onChange, onRemove }: { arg: OscArg; onChange: (arg: OscArg) => void; onRemove: () => void }) {
  return (
    <div className="arg-row">
      <select
        aria-label="Argument type"
        value={arg.type}
        onChange={(event) => {
          const type = event.target.value as OscArgType
          if (type === 'T' || type === 'F') onChange({ type })
          else if (type === 's') onChange({ type, value: typeof arg.value === 'string' ? arg.value : '' })
          else onChange({ type, value: typeof arg.value === 'number' ? arg.value : 0 })
        }}
      >
        <option value="i">int</option>
        <option value="f">float</option>
        <option value="s">string</option>
        <option value="T">true</option>
        <option value="F">false</option>
      </select>
      {arg.type === 's' && (
        <TextCommit
          value={typeof arg.value === 'string' ? arg.value : ''}
          ariaLabel="Argument value"
          onCommit={(value) => onChange({ type: 's', value: value.slice(0, 200) })}
        />
      )}
      {arg.type === 'i' && (
        <IntField
          value={typeof arg.value === 'number' ? arg.value : 0}
          min={-2147483648}
          max={2147483647}
          ariaLabel="Argument value"
          onCommit={(value) => onChange({ type: 'i', value })}
        />
      )}
      {arg.type === 'f' && (
        <FloatField value={typeof arg.value === 'number' ? arg.value : 0} onCommit={(value) => onChange({ type: 'f', value })} />
      )}
      <button type="button" className="text-btn" aria-label="Remove argument" onClick={onRemove}>
        ×
      </button>
    </div>
  )
}

function MidiFields({ action, onPatch }: { action: CueAction; onPatch: (patch: ActionPatch) => void }) {
  const message = action.midiMessage ?? 'noteOn'
  const data1Label = message === 'cc' ? 'Controller' : message === 'program' ? 'Program' : 'Note'
  const data2Label = message === 'cc' ? 'Value' : 'Velocity'
  return (
    <>
      <label className="field">
        <span>Message</span>
        <select
          aria-label="MIDI message"
          value={message}
          onChange={(event) => onPatch({ midiMessage: event.target.value as MidiMessageKind })}
        >
          <option value="noteOn">Note on</option>
          <option value="noteOff">Note off</option>
          <option value="cc">Control change</option>
          <option value="program">Program change</option>
        </select>
      </label>
      <label className="field">
        <span>Channel</span>
        <IntField
          value={action.midiChannel ?? 1}
          min={1}
          max={16}
          ariaLabel="MIDI channel"
          onCommit={(midiChannel) => onPatch({ midiChannel })}
        />
      </label>
      <label className="field">
        <span>{data1Label}</span>
        <IntField
          value={action.midiData1 ?? 60}
          min={0}
          max={127}
          ariaLabel={data1Label}
          onCommit={(midiData1) => onPatch({ midiData1 })}
        />
      </label>
      {message !== 'program' && (
        <label className="field">
          <span>{data2Label}</span>
          <IntField
            value={action.midiData2 ?? 127}
            min={0}
            max={127}
            ariaLabel={data2Label}
            onCommit={(midiData2) => onPatch({ midiData2 })}
          />
        </label>
      )}
    </>
  )
}

function IntField({
  value,
  min,
  max,
  ariaLabel,
  onCommit,
  disabled,
}: {
  value: number
  min: number
  max: number
  ariaLabel: string
  onCommit: (value: number) => void
  disabled?: boolean
}) {
  const [draft, setDraft] = useState(String(value))
  const focused = useRef(false)
  useEffect(() => {
    if (!focused.current) setDraft(String(value))
  }, [value])
  return (
    <input
      type="number"
      min={min}
      max={max}
      step={1}
      aria-label={ariaLabel}
      disabled={disabled}
      value={draft}
      onFocus={() => {
        focused.current = true
      }}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        focused.current = false
        const parsed = Number(draft)
        if (!Number.isFinite(parsed)) {
          setDraft(String(value))
          return
        }
        onCommit(Math.min(max, Math.max(min, Math.round(parsed))))
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur()
      }}
    />
  )
}

function FloatField({ value, onCommit }: { value: number; onCommit: (value: number) => void }) {
  const [draft, setDraft] = useState(String(value))
  const focused = useRef(false)
  useEffect(() => {
    if (!focused.current) setDraft(String(value))
  }, [value])
  return (
    <input
      type="number"
      step="any"
      aria-label="Argument value"
      value={draft}
      onFocus={() => {
        focused.current = true
      }}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        focused.current = false
        const parsed = Number(draft)
        if (!Number.isFinite(parsed)) {
          setDraft(String(value))
          return
        }
        onCommit(parsed)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur()
      }}
    />
  )
}

function HostField({
  value,
  onCommit,
  onError,
  disabled,
}: {
  value: string
  onCommit: (host: string) => void
  onError: (message: string) => void
  disabled?: boolean
}) {
  const [draft, setDraft] = useState(value)
  const focused = useRef(false)
  useEffect(() => {
    if (!focused.current) setDraft(value)
  }, [value])
  return (
    <input
      aria-label="OSC host"
      spellCheck={false}
      disabled={disabled}
      value={draft}
      onFocus={() => {
        focused.current = true
      }}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        focused.current = false
        const next = draft.trim()
        if (!next || next === value) {
          setDraft(value)
          return
        }
        if (!isOscHost(next)) {
          setDraft(value)
          onError('Use a hostname or IPv4 address')
          return
        }
        onCommit(next)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur()
      }}
    />
  )
}

function AddressField({
  value,
  onCommit,
  onError,
}: {
  value: string
  onCommit: (address: string) => void
  onError: (message: string) => void
}) {
  const [draft, setDraft] = useState(value)
  const focused = useRef(false)
  useEffect(() => {
    if (!focused.current) setDraft(value)
  }, [value])
  return (
    <input
      className="mono"
      aria-label="OSC address"
      spellCheck={false}
      value={draft}
      onFocus={() => {
        focused.current = true
      }}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        focused.current = false
        const next = draft.trim()
        if (!next || next === value) {
          setDraft(value)
          return
        }
        if (!isOscAddress(next)) {
          setDraft(value)
          onError('OSC address starts with / and has no spaces')
          return
        }
        onCommit(next)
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
