import { useLayoutEffect, useRef, useState } from 'react'
import { outputKindOf, type OutputDef, type OutputKind, type ServerMessage } from '@shared/protocol'
import { openShowSocket, type ShowSocket, type SocketStatus } from '../socket'
import { OutputPlayer } from './player'

interface Readout {
  kind: 'waiting' | 'fired' | 'catchup' | 'clear' | 'fade' | 'panic'
  skewMs?: number
}

function readoutLine(readout: Readout): { text: string; warn: boolean } {
  if (readout.kind === 'fired') {
    const ms = Math.round(readout.skewMs ?? 0)
    return { text: `fired ${ms > 0 ? '+' : ''}${ms} ms from goAt`, warn: Math.abs(ms) > 100 }
  }
  if (readout.kind === 'catchup') return { text: 'catch-up', warn: false }
  if (readout.kind === 'clear') return { text: 'black', warn: false }
  if (readout.kind === 'fade') return { text: 'fading', warn: false }
  if (readout.kind === 'panic') return { text: 'panic', warn: false }
  return { text: 'Waiting for GO', warn: false }
}

type StageMode = 'pending' | 'screen' | 'device' | 'missing'

export function OutputApp({ outputId, projectId }: { outputId: string; projectId?: string | null }) {
  const rootRef = useRef<HTMLDivElement>(null)
  const playerRef = useRef<OutputPlayer | null>(null)
  const [unlocked, setUnlocked] = useState(false)
  const [status, setStatus] = useState<SocketStatus>('connecting')
  const [known, setKnown] = useState(true)
  const [outputName, setOutputName] = useState(outputId)
  const [choices, setChoices] = useState<OutputDef[]>([])
  const [readout, setReadout] = useState<Readout>({ kind: 'waiting' })
  const [clock, setClock] = useState({ ready: false, offsetMs: 0, rttMs: null as number | null })
  const [showDebug, setShowDebug] = useState(true)
  const [mode, setMode] = useState<StageMode>('pending')
  const [deviceKind, setDeviceKind] = useState<OutputKind>('osc')

  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    let player: OutputPlayer | null = null
    let modeNow: StageMode = 'pending'
    const queued: ServerMessage[] = []
    let seq = 0
    let sock: ShowSocket | null = null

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
        projectId: projectId && /^[A-Za-z0-9_-]{1,80}$/.test(projectId) ? projectId : undefined,
      }),
      onStatus: (next) => {
        setStatus(next)
        if (next === 'open') {
          player?.clock.reset()
          sock?.send({ type: 'clock', seq: ++seq, clientSent: Date.now() })
        }
      },
      onMessage: (msg) => {
        if (msg.type === 'state') {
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
      },
    })
    const timer = window.setInterval(() => {
      sock?.send({ type: 'clock', seq: ++seq, clientSent: Date.now() })
      if (player) setClock(player.clock.info())
    }, 1000)
    return () => {
      window.clearInterval(timer)
      sock?.close()
      player?.destroy()
      playerRef.current = null
    }
  }, [outputId, projectId])

  useLayoutEffect(() => {
    document.title = known ? `${outputName} · SyncLab` : 'SyncLab output'
  }, [known, outputName])

  useLayoutEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.code === 'KeyD' && !event.repeat) setShowDebug((value) => !value)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const line = readoutLine(readout)
  const linkText = status === 'closed' ? 'Reconnecting…' : 'Connecting…'

  return (
    <div className="output-app">
      <div className="stage-root" ref={rootRef} />
      {showDebug && mode === 'screen' && (
        <div className={line.warn ? 'debug-readout warn' : 'debug-readout'}>
          <div>{outputName}</div>
          <div>{line.text}</div>
          <div>{clock.ready ? `rtt ${clock.rttMs} ms · offset ${clock.offsetMs} ms` : 'clock waiting'}</div>
        </div>
      )}
      {status !== 'open' && known && unlocked && mode === 'screen' && <div className="link-banner">{linkText}</div>}
      {mode === 'screen' && known && !unlocked && (
        <button
          className="unlock"
          type="button"
          onClick={() => {
            playerRef.current?.unlock()
            setUnlocked(true)
          }}
        >
          <span className="unlock-name">{outputName}</span>
          <span className="unlock-title">Click to enable audio and fullscreen</span>
          <span className="unlock-hint">D hides the sync readout</span>
          {status !== 'open' && <span className="unlock-hint">{linkText}</span>}
        </button>
      )}
      {mode === 'device' && (
        <div className="picker">
          <p className="picker-kicker">SyncLab</p>
          <h1>{outputName}</h1>
          <p className="picker-copy">
            {deviceKind === 'osc'
              ? 'OSC is sent by the show server when a cue fires. Set the address on the controller.'
              : 'MIDI is sent by the show server when a cue fires. Choose the port on the controller.'}
          </p>
          <a className="picker-home" href="/">
            Back to controller
          </a>
        </div>
      )}
      {mode === 'missing' && (
        <div className="picker">
          <p className="picker-kicker">SyncLab</p>
          <h1>This output is not in the show</h1>
          <div className="picker-links">
            {choices.map((output) => (
              <a key={output.id} href={`/out/${encodeURIComponent(output.id)}${projectId ? `?project=${encodeURIComponent(projectId)}` : ''}`}>
                {output.name}
              </a>
            ))}
          </div>
          <a className="picker-home" href="/">
            Back to controller
          </a>
        </div>
      )}
    </div>
  )
}
