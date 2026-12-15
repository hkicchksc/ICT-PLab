import { useLayoutEffect, useRef, useState } from 'react'
import { outputKindOf, type OutputDef, type OutputKind, type ServerMessage } from '@shared/protocol'
import { LangSwitch, t, useI18n } from '../i18n'
import { openShowSocket, type ShowSocket, type SocketStatus } from '../socket'
import { UnlockGate } from '../UnlockGate'
import { readUnlockToken, writeUnlockToken } from '../unlock'
import { MapOutput } from './map-stage'
import { OutputPlayer } from './player'

interface Readout {
  kind: 'waiting' | 'fired' | 'catchup' | 'clear' | 'fade' | 'panic'
  skewMs?: number
}

function readoutLine(readout: Readout): { text: string; warn: boolean } {
  if (readout.kind === 'fired') {
    const ms = Math.round(readout.skewMs ?? 0)
    return { text: t('fired {ms} ms from goAt', { ms: `${ms > 0 ? '+' : ''}${ms}` }), warn: Math.abs(ms) > 100 }
  }
  if (readout.kind === 'catchup') return { text: t('catch-up'), warn: false }
  if (readout.kind === 'clear') return { text: t('black'), warn: false }
  if (readout.kind === 'fade') return { text: t('fading'), warn: false }
  if (readout.kind === 'panic') return { text: t('panic'), warn: false }
  return { text: t('Waiting for GO'), warn: false }
}

type StageMode = 'pending' | 'screen' | 'map' | 'device' | 'missing'

export function OutputApp({ outputId, projectId }: { outputId: string; projectId?: string | null }) {
  const { locale } = useI18n()
  const rootRef = useRef<HTMLDivElement>(null)
  const playerRef = useRef<OutputPlayer | null>(null)
  const mapRef = useRef<MapOutput | null>(null)
  const sockRef = useRef<ShowSocket | null>(null)
  const [unlocked, setUnlocked] = useState(false)
  const [authProjectId, setAuthProjectId] = useState<string | null>(null)
  const [status, setStatus] = useState<SocketStatus>('connecting')
  const [known, setKnown] = useState(true)
  const [outputName, setOutputName] = useState(outputId)
  const [choices, setChoices] = useState<OutputDef[]>([])
  const [readout, setReadout] = useState<Readout>({ kind: 'waiting' })
  const [clock, setClock] = useState({ ready: false, offsetMs: 0, rttMs: null as number | null })
  const [showDebug, setShowDebug] = useState(false)
  const [mode, setMode] = useState<StageMode>('pending')
  const [deviceKind, setDeviceKind] = useState<OutputKind>('osc')

  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    let player: OutputPlayer | null = null
    let mapStage: MapOutput | null = null
    let modeNow: StageMode = 'pending'
    const queued: ServerMessage[] = []
    let seq = 0
    let sock: ShowSocket | null = null
    const targetProject = projectId && /^[A-Za-z0-9_-]{1,80}$/.test(projectId) ? projectId : undefined

    const ensurePlayer = () => {
      if (player) return player
      player = new OutputPlayer(
        root,
        (skewMs) => setReadout({ kind: 'fired', skewMs }),
        (cueId, actionId) => sock?.send({ type: 'ended', cueId, actionId }),
      )
      playerRef.current = player
      return player
    }

    const ensureMap = () => {
      if (mapStage) return mapStage
      mapStage = new MapOutput(root, (skewMs) => setReadout({ kind: 'fired', skewMs }))
      mapRef.current = mapStage
      return mapStage
    }

    const handleMap = (msg: ServerMessage) => {
      const current = mapStage
      if (!current || !sock) return
      if (msg.type === 'clock') {
        current.clock.note(msg.clientSent, msg.serverRecv, msg.serverSent, Date.now())
        setClock(current.clock.info())
        return
      }
      if (msg.type === 'arm') {
        void current.arm().then((result) => {
          if (result === 'stale' || !msg.cueId) return
          sock?.send({ type: 'armStatus', cueId: msg.cueId, outputId, ready: result === 'ready' })
        })
        return
      }
      if (msg.type === 'fire') {
        current.scheduleFire(msg.goAt, msg.mapSlice)
        return
      }
      if (msg.type === 'sync') {
        current.applyNow(msg.mapSlice)
        setReadout(msg.mapSlice ? { kind: 'catchup' } : { kind: 'clear' })
        return
      }
      if (msg.type === 'preview') {
        current.applyNow(msg.mapSlice)
        return
      }
      if (msg.type === 'fadeOut') {
        setReadout({ kind: 'fade' })
        return
      }
      if (msg.type === 'panic') {
        current.panic()
        setReadout({ kind: 'panic' })
      }
    }

    const handle = (msg: ServerMessage) => {
      const current = player
      if (!current || !sock) return
      if (msg.type === 'clock') {
        current.clock.note(msg.clientSent, msg.serverRecv, msg.serverSent, Date.now())
        setClock(current.clock.info())
        return
      }
      if (msg.type === 'arm') {
        void current.arm(msg.actions).then((result) => {
          if (result === 'stale' || !msg.cueId) return
          sock?.send({ type: 'armStatus', cueId: msg.cueId, outputId, ready: result === 'ready' })
        })
        return
      }
      if (msg.type === 'fire') {
        current.scheduleFire(msg.cueId, msg.goAt, msg.actions)
        return
      }
      if (msg.type === 'sync') {
        const changed = current.applyLook(msg.look)
        if (changed) setReadout(msg.look ? { kind: 'catchup' } : { kind: 'clear' })
        return
      }
      if (msg.type === 'fadeOut') {
        current.fadeOut(msg.doneAt)
        setReadout({ kind: 'fade' })
        return
      }
      if (msg.type === 'panic') {
        current.panic()
        setReadout({ kind: 'panic' })
      }
    }

    sock = openShowSocket({
      hello: () => ({
        type: 'hello',
        role: 'output',
        outputId,
        projectId: targetProject,
        unlockToken: targetProject ? readUnlockToken(targetProject) : undefined,
      }),
      onStatus: (next) => {
        setStatus(next)
        if (next === 'open') {
          player?.clock.reset()
          mapStage?.clock.reset()
          sock?.send({ type: 'clock', seq: ++seq, clientSent: Date.now() })
        }
      },
      onMessage: (msg) => {
        if (msg.type === 'authRequired') {
          const token = readUnlockToken(msg.projectId)
          if (token) {
            sock?.send({
              type: 'hello',
              role: 'output',
              outputId,
              projectId: msg.projectId,
              unlockToken: token,
            })
            return
          }
          setAuthProjectId(msg.projectId)
          return
        }
        if (msg.type === 'state') {
          setAuthProjectId(null)
          const output = msg.show.outputs.find((item) => item.id === outputId)
          setChoices(msg.show.outputs)
          if (!output) {
            modeNow = 'missing'
            setMode('missing')
            setKnown(false)
            return
          }
          setKnown(true)
          setOutputName(output.name)
          const kind = outputKindOf(output)
          if (kind === 'map') {
            const first = modeNow !== 'map'
            modeNow = 'map'
            setMode('map')
            ensureMap()
            if (first) {
              for (const item of queued) handleMap(item)
              queued.length = 0
            }
            return
          }
          if (kind !== 'screen') {
            modeNow = 'device'
            setDeviceKind(kind)
            setMode('device')
            queued.length = 0
            return
          }
          const first = modeNow !== 'screen'
          modeNow = 'screen'
          setMode('screen')
          ensurePlayer()
          if (first) {
            for (const item of queued) handle(item)
            queued.length = 0
          }
          return
        }
        if (modeNow === 'pending') {
          queued.push(msg)
          return
        }
        if (modeNow === 'screen') handle(msg)
        if (modeNow === 'map') handleMap(msg)
      },
    })
    sockRef.current = sock
    const timer = window.setInterval(() => {
      sock?.send({ type: 'clock', seq: ++seq, clientSent: Date.now() })
      const active = player ?? mapStage
      if (active) setClock(active.clock.info())
    }, 1000)
    return () => {
      window.clearInterval(timer)
      sock?.close()
      sockRef.current = null
      player?.destroy()
      mapStage?.destroy()
      playerRef.current = null
      mapRef.current = null
    }
  }, [outputId, projectId])

  useLayoutEffect(() => {
    document.title = known ? `${outputName} · PLab` : t('PLab output')
  }, [known, outputName, locale])

  useLayoutEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.code === 'KeyD' && !event.repeat) setShowDebug((value) => !value)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const line = readoutLine(readout)
  const linkText = status === 'closed' ? t('Reconnecting…') : t('Connecting…')

  if (authProjectId) {
    return (
      <div className="output-app">
        <UnlockGate
          projectId={authProjectId}
          onUnlocked={(token) => {
            writeUnlockToken(authProjectId, token)
            setAuthProjectId(null)
            const target = projectId && /^[A-Za-z0-9_-]{1,80}$/.test(projectId) ? projectId : authProjectId
            sockRef.current?.send({
              type: 'hello',
              role: 'output',
              outputId,
              projectId: target,
              unlockToken: token,
            })
          }}
        />
        <div className="output-lang">
          <LangSwitch />
        </div>
      </div>
    )
  }

  return (
    <div className="output-app">
      <div className="stage-root" ref={rootRef} />
      {showDebug && (mode === 'screen' || mode === 'map') && (
        <div className={line.warn ? 'debug-readout warn' : 'debug-readout'}>
          <div>{outputName}</div>
          <div>{line.text}</div>
          <div>{clock.ready ? t('rtt {rtt} ms · offset {offset} ms', { rtt: clock.rttMs ?? '—', offset: clock.offsetMs ?? '—' }) : t('clock waiting')}</div>
        </div>
      )}
      {status !== 'open' && known && unlocked && (mode === 'screen' || mode === 'map') && <div className="link-banner">{linkText}</div>}
      {(mode === 'screen' || mode === 'map') && known && !unlocked && (
        <button
          className="unlock"
          type="button"
          onClick={() => {
            playerRef.current?.unlock()
            mapRef.current?.unlock()
            setUnlocked(true)
          }}
        >
          <span className="unlock-name">{outputName}</span>
          <span className="unlock-title">{t('Click to enable audio and fullscreen')}</span>
          <span className="unlock-hint">{t('D shows the sync readout')}</span>
          {status !== 'open' && <span className="unlock-hint">{linkText}</span>}
        </button>
      )}
      {mode === 'device' && (
        <div className="picker">
          <img className="picker-mark" src="/favicon.svg" alt="" />
          <p className="picker-kicker">PLab</p>
          <h1>{outputName}</h1>
          <p className="picker-copy">
            {deviceKind === 'osc'
              ? t('OSC is sent by the show server when a cue fires. Set the address on the controller.')
              : deviceKind === 'midi'
                ? t('MIDI is sent by the show server when a cue fires. Choose the port on the controller.')
                : t('DMX is sent by the show server when a cue fires. Set the universe on the controller.')}
          </p>
          <a className="picker-home" href="/">
            {t('Back to controller')}
          </a>
        </div>
      )}
      {mode === 'missing' && (
        <div className="picker">
          <img className="picker-mark" src="/favicon.svg" alt="" />
          <p className="picker-kicker">PLab</p>
          <h1>{t('This output is not in the show')}</h1>
          <div className="picker-links">
            {choices.map((output) => (
              <a key={output.id} href={`/out/${encodeURIComponent(output.id)}${projectId ? `?project=${encodeURIComponent(projectId)}` : ''}`}>
                {output.name}
              </a>
            ))}
          </div>
          <a className="picker-home" href="/">
            {t('Back to controller')}
          </a>
        </div>
      )}
      {((mode !== 'screen' && mode !== 'map') || !unlocked) && (
        <div className="output-lang">
          <LangSwitch />
        </div>
      )}
    </div>
  )
}
