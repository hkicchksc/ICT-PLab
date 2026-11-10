import { useLayoutEffect, useRef, useState } from 'react'
import type { OutputDef } from '@shared/protocol'
import { openShowSocket, type SocketStatus } from '../socket'
import { OutputPlayer } from './player'

interface Readout {
  kind: 'waiting' | 'fired' | 'catchup' | 'clear' | 'panic'
  skewMs?: number
}

function readoutLine(readout: Readout): { text: string; warn: boolean } {
  if (readout.kind === 'fired') {
    const ms = Math.round(readout.skewMs ?? 0)
    return { text: `fired ${ms > 0 ? '+' : ''}${ms} ms from goAt`, warn: Math.abs(ms) > 100 }
  }
  if (readout.kind === 'catchup') return { text: 'catch-up', warn: false }
  if (readout.kind === 'clear') return { text: 'black', warn: false }
  if (readout.kind === 'panic') return { text: 'panic', warn: false }
  return { text: 'Waiting for GO', warn: false }
}

export function OutputApp({ outputId }: { outputId: string }) {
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

  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    const player = new OutputPlayer(root, (skewMs) => setReadout({ kind: 'fired', skewMs }))
    playerRef.current = player
    let seq = 0
    const sock = openShowSocket({
      hello: () => ({ type: 'hello', role: 'output', outputId }),
      onStatus: (next) => {
        setStatus(next)
        if (next === 'open') {
          player.clock.reset()
          sock.send({ type: 'clock', seq: ++seq, clientSent: Date.now() })
        }
      },
      onMessage: (msg) => {
        if (msg.type === 'state') {
          const output = msg.show.outputs.find((item) => item.id === outputId)
          setKnown(!!output)
          setOutputName(output?.name ?? outputId)
          setChoices(msg.show.outputs)
          return
        }
        if (msg.type === 'clock') {
          player.clock.note(msg.clientSent, msg.serverRecv, msg.serverSent, Date.now())
          setClock(player.clock.info())
          return
        }
        if (msg.type === 'arm') {
          void player.arm(msg.actions).then((result) => {
            if (result === 'stale' || !msg.cueId) return
            sock.send({ type: 'armStatus', cueId: msg.cueId, outputId, ready: result === 'ready' })
          })
          return
        }
        if (msg.type === 'fire') {
          player.scheduleFire(msg.cueId, msg.goAt, msg.actions)
          return
        }
        if (msg.type === 'sync') {
          const changed = player.applyLook(msg.look)
          if (changed) setReadout(msg.look ? { kind: 'catchup' } : { kind: 'clear' })
          return
        }
        if (msg.type === 'panic') {
          player.panic()
          setReadout({ kind: 'panic' })
        }
      },
    })
    const timer = window.setInterval(() => {
      sock.send({ type: 'clock', seq: ++seq, clientSent: Date.now() })
      setClock(player.clock.info())
    }, 1000)
    return () => {
      window.clearInterval(timer)
      sock.close()
      player.destroy()
      playerRef.current = null
    }
  }, [outputId])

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
      {showDebug && (
        <div className={line.warn ? 'debug-readout warn' : 'debug-readout'}>
          <div>{outputName}</div>
          <div>{line.text}</div>
          <div>{clock.ready ? `rtt ${clock.rttMs} ms · offset ${clock.offsetMs} ms` : 'clock waiting'}</div>
        </div>
      )}
      {status !== 'open' && known && unlocked && <div className="link-banner">{linkText}</div>}
      {known && !unlocked && (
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
      {!known && (
        <div className="picker">
          <p className="picker-kicker">SyncLab</p>
          <h1>This output is not in the show</h1>
          <div className="picker-links">
            {choices.map((output) => (
              <a key={output.id} href={`/out/${encodeURIComponent(output.id)}`}>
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
