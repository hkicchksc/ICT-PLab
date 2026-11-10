import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { WebSocket } from 'ws'
import { parseServerMessage, reduceLook, type ClientMessage, type CueAction, type ServerMessage } from '../shared/protocol'
import { startServer, type RunningServer } from '../server/index'

function checkLookFolding(): void {
  const image: CueAction = { id: 'i', outputId: 'stage-left', kind: 'image', src: '/media/a.png' }
  const audio: CueAction = { id: 'a', outputId: 'stage-left', kind: 'audio', src: '/media/a.wav', volume: 0.5 }
  const video: CueAction = { id: 'v', outputId: 'stage-left', kind: 'video', src: '/media/a.mp4' }
  const blackout: CueAction = { id: 'b', outputId: 'stage-left', kind: 'blackout' }

  const both = reduceLook(null, 'c1', 10, [image, audio])
  assert.equal(both?.visual?.src, '/media/a.png')
  assert.equal(both?.audio?.volume, 0.5)
  image.src = '/media/changed.png'
  assert.equal(both?.visual?.src, '/media/a.png', 'a live look keeps the file that was fired')

  const keptAudio = reduceLook(both, 'c2', 20, [video])
  assert.equal(keptAudio?.visual?.kind, 'video')
  assert.equal(keptAudio?.audio?.src, '/media/a.wav', 'a video cue leaves the audio bed running')

  const keptVisual = reduceLook(keptAudio, 'c3', 30, [audio])
  assert.equal(keptVisual?.visual?.kind, 'video')
  assert.equal(reduceLook(keptVisual, 'c4', 40, [blackout]), null)
  console.log('look folding ok')
}

class Peer {
  readonly messages: ServerMessage[] = []
  private socket: WebSocket | null = null
  private cursor = 0

  constructor(private readonly port: number) {}

  async open(): Promise<void> {
    const socket = new WebSocket(`ws://127.0.0.1:${this.port}/ws`)
    this.socket = socket
    socket.on('message', (data) => {
      const text = data.toString()
      let raw: unknown
      try {
        raw = JSON.parse(text)
      } catch {
        throw new Error(`bad json ${text}`)
      }
      const msg = parseServerMessage(raw)
      if (!msg) throw new Error(`unparsed ${text}`)
      this.messages.push(msg)
    })
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve())
      socket.once('error', reject)
    })
  }

  send(msg: ClientMessage): void {
    this.socket?.send(JSON.stringify(msg))
  }

  mark(): void {
    this.cursor = this.messages.length
  }

  since(type: ServerMessage['type']): ServerMessage[] {
    return this.messages.slice(this.cursor).filter((msg) => msg.type === type)
  }

  latestState(): Extract<ServerMessage, { type: 'state' }> | undefined {
    for (let i = this.messages.length - 1; i >= 0; i -= 1) {
      const msg = this.messages[i]
      if (msg.type === 'state') return msg
    }
    return undefined
  }

  async until(label: string, pred: () => boolean): Promise<void> {
    const start = Date.now()
    while (Date.now() - start < 3000) {
      if (pred()) return
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error(`${label}\n${JSON.stringify(this.messages.slice(-5), null, 2)}`)
  }

  close(): void {
    this.socket?.close()
  }
}

function clients(peer: Peer, outputId: string): number {
  return peer.latestState()?.live.outputs.find((output) => output.outputId === outputId)?.clients ?? -1
}

function armOf(peer: Peer, outputId: string): string {
  return peer.latestState()?.live.outputs.find((output) => output.outputId === outputId)?.arm ?? ''
}

function replyReady(peer: Peer, outputId: string): void {
  const arm = [...peer.messages].reverse().find((msg) => msg.type === 'arm' && msg.cueId)
  if (!arm || arm.type !== 'arm' || !arm.cueId) throw new Error(`no arm for ${outputId}`)
  peer.send({ type: 'armStatus', cueId: arm.cueId, outputId, ready: true })
}

async function main(): Promise<void> {
  checkLookFolding()
  const dir = await mkdtemp(path.join(tmpdir(), 'synclab-'))
  let server: RunningServer | null = null
  const peers: Peer[] = []
  try {
    server = await startServer({ port: 0, host: '127.0.0.1', dataDir: dir })
    const ctl = new Peer(server.port)
    const left = new Peer(server.port)
    const mirror = new Peer(server.port)
    const right = new Peer(server.port)
    const audio = new Peer(server.port)
    peers.push(ctl, left, mirror, right, audio)
    for (const peer of peers) await peer.open()

    ctl.send({ type: 'hello', role: 'controller', name: 'Ada' })
    left.send({ type: 'hello', role: 'output', outputId: 'stage-left' })
    mirror.send({ type: 'hello', role: 'output', outputId: 'stage-left' })
    right.send({ type: 'hello', role: 'output', outputId: 'stage-right' })
    audio.send({ type: 'hello', role: 'output', outputId: 'main-audio' })

    await ctl.until('presence', () => clients(ctl, 'stage-left') === 2 && clients(ctl, 'stage-right') === 1 && clients(ctl, 'main-audio') === 1)
    assert.equal(armOf(ctl, 'stage-left'), 'loading', 'two mirrors stay loading until both have armed')
    replyReady(left, 'stage-left')
    await ctl.until('still loading', () => armOf(ctl, 'stage-left') === 'loading')
    replyReady(mirror, 'stage-left')
    replyReady(right, 'stage-right')
    replyReady(audio, 'main-audio')
    await ctl.until('armed', () => armOf(ctl, 'stage-left') === 'armed' && armOf(ctl, 'stage-right') === 'armed' && armOf(ctl, 'main-audio') === 'armed')
    console.log('arm gate ok')

    left.send({ type: 'clock', seq: 7, clientSent: Date.now() })
    await left.until('clock', () => left.messages.some((msg) => msg.type === 'clock' && msg.seq === 7))
    console.log('clock ok')

    for (const peer of [left, mirror, right, audio]) peer.mark()
    const t0 = Date.now()
    ctl.send({ type: 'go', cueId: 'cue-blackout' })
    ctl.send({ type: 'go', cueId: 'cue-blackout' })
    await ctl.until('standby advanced once', () => ctl.latestState()?.live.standbyCueId === 'cue-bars')
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.equal(ctl.latestState()?.live.standbyCueId, 'cue-bars')
    const fires = [left, mirror, right, audio].map((peer) => peer.since('fire'))
    for (const list of fires) assert.equal(list.length, 1)
    const goAt = fires[0][0].type === 'fire' ? fires[0][0].goAt : 0
    for (const list of fires) {
      assert.equal(list[0].type === 'fire' ? list[0].goAt : 0, goAt)
    }
    const lead = goAt - t0
    assert.ok(lead >= 140 && lead < 2000, `goAt lead ${lead}`)
    console.log(`double GO deduped, shared goAt lead ${lead} ms`)

    await left.until('bars armed message', () => left.messages.some((msg) => msg.type === 'arm' && msg.actions.some((action) => action.src === '/media/bars.svg')))
    replyReady(left, 'stage-left')
    replyReady(mirror, 'stage-left')
    replyReady(right, 'stage-right')
    await ctl.until('bars armed', () => armOf(ctl, 'stage-left') === 'armed' && armOf(ctl, 'main-audio') === 'holding')

    for (const peer of [left, mirror, right, audio]) peer.mark()
    ctl.send({ type: 'go', cueId: 'cue-bars' })
    await ctl.until('next standby', () => ctl.latestState()?.live.standbyCueId === 'cue-next')
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(left.since('fire').length, 1)
    assert.equal(mirror.since('fire').length, 1)
    assert.equal(right.since('fire').length, 1)
    assert.equal(audio.since('fire').length, 0, 'a cue leaves outputs it does not mention alone')
    const bars = left.since('fire')[0]
    assert.equal(bars.type === 'fire' ? bars.actions[0].kind : '', 'image')
    const saved = JSON.parse(await readFile(path.join(dir, 'show.json'), 'utf8')) as {
      standbyCueId: string
      looks: Record<string, { visual?: { src?: string } }>
    }
    assert.equal(saved.standbyCueId, 'cue-next')
    assert.equal(saved.looks['stage-left']?.visual?.src, '/media/bars.svg')
    assert.equal(saved.looks['main-audio'], undefined)
    console.log('partial cue and saved look ok')

    const rejoined = new Peer(server.port)
    peers.push(rejoined)
    await rejoined.open()
    rejoined.send({ type: 'hello', role: 'output', outputId: 'stage-left' })
    await rejoined.until('catch-up', () =>
      rejoined.messages.some((msg) => msg.type === 'sync' && msg.look?.visual?.src === '/media/bars.svg'),
    )
    console.log('reconnect catch-up ok')

    const standbyBeforePanic = ctl.latestState()?.live.standbyCueId
    for (const peer of [left, mirror, right, audio, rejoined]) peer.mark()
    ctl.send({ type: 'panic' })
    await ctl.until('panic state', () => ctl.latestState()?.live.looks['stage-left'] === null && ctl.latestState()?.live.standbyCueId === standbyBeforePanic)
    await left.until('panic message', () => left.since('panic').length === 1)
    await rejoined.until('panic message', () => rejoined.since('panic').length === 1)
    console.log('panic keeps the standby cue')

    for (const peer of [left, right]) peer.mark()
    ctl.send({ type: 'go', cueId: 'cue-bars' })
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(left.since('fire').length, 0)
    assert.equal(ctl.latestState()?.live.standbyCueId, 'cue-next')
    console.log('stale GO ignored')

    const booth = new Peer(server.port)
    peers.push(booth)
    await booth.open()
    booth.send({ type: 'hello', role: 'controller', name: 'Booth' })
    await ctl.until('second controller', () => !!ctl.latestState()?.live.controllers.some((controller) => controller.name === 'Booth'))
    booth.send({ type: 'renameShow', name: 'Evening' })
    await ctl.until('rename', () => ctl.latestState()?.show.name === 'Evening')
    console.log('two controllers share the show')

    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    )
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'dot.png')
    const uploaded = await fetch(`http://127.0.0.1:${server.port}/api/media`, { method: 'POST', body: form })
    const payload = (await uploaded.json()) as { url: string; fileName: string }
    assert.equal(uploaded.status, 200)
    assert.equal(payload.fileName, 'dot.png')
    const file = await fetch(`http://127.0.0.1:${server.port}${payload.url}`)
    assert.equal(file.status, 200)

    const deniedForm = new FormData()
    deniedForm.append('file', new Blob(['nope'], { type: 'text/plain' }), 'note.txt')
    const denied = await fetch(`http://127.0.0.1:${server.port}/api/media`, { method: 'POST', body: deniedForm })
    assert.equal(denied.status, 400)

    ctl.send({ type: 'addAction', cueId: 'cue-next', outputId: 'stage-left', kind: 'image' })
    await ctl.until('action added', () => (ctl.latestState()?.show.cues.find((cue) => cue.id === 'cue-next')?.actions.length ?? 0) > 0)
    const actionId = ctl.latestState()?.show.cues.find((cue) => cue.id === 'cue-next')?.actions[0]?.id
    assert.ok(actionId)
    ctl.send({ type: 'updateAction', cueId: 'cue-next', actionId, patch: { src: 'javascript:alert(1)' } })
    await ctl.until('rejected script url', () => ctl.messages.some((msg) => msg.type === 'rejected'))
    ctl.send({ type: 'updateAction', cueId: 'cue-next', actionId, patch: { src: payload.url, fileName: payload.fileName } })
    await left.until('upload armed', () => left.messages.some((msg) => msg.type === 'arm' && msg.actions.some((action) => action.src === payload.url)))
    for (const peer of [left, right]) peer.mark()
    ctl.send({ type: 'go', cueId: 'cue-next' })
    await ctl.until('advanced past next', () => ctl.latestState()?.live.standbyCueId === null)
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(left.since('fire').length, 1)
    assert.equal(right.since('fire').length, 0)
    console.log('upload, arm, and single-output GO ok')

    ctl.send({ type: 'addCue' })
    await ctl.until('cue added', () => (ctl.latestState()?.show.cues.length ?? 0) === 4)
    const created = ctl.latestState()?.show.cues.at(-1)
    assert.equal(created?.name, 'New cue')
    assert.equal(ctl.latestState()?.live.standbyCueId, created?.id, 'the first cue after an empty standby becomes standby')
    if (created) ctl.send({ type: 'moveCue', cueId: created.id, direction: 'up' })
    await ctl.until('moved', () => ctl.latestState()?.show.cues.at(-2)?.id === created?.id)
    console.log('cue list edit ok')
    console.log('verify-sync: ok')
  } finally {
    for (const peer of peers) peer.close()
    await server?.close()
    await rm(dir, { recursive: true, force: true })
  }
}

main().catch((err: unknown) => {
  console.error(err)
  process.exitCode = 1
})
