import assert from 'node:assert/strict'
import dgram from 'node:dgram'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { WebSocket } from 'ws'
import { cueByOscToken, deleteCueIds, groupCueIds, moveCueIds, pasteCueList, placeCueIds, ungroupCueIds } from '../shared/cue-list'
import {
  cueWarnings,
  layerFadeMs,
  midiBytes,
  midiPanicBytes,
  parseServerMessage,
  reduceLook,
  type ClientMessage,
  type Cue,
  type CueAction,
  type ServerMessage,
} from '../shared/protocol'
import { startServer, type RunningServer } from '../server/index'
import { decodeOsc, encodeOsc } from '../server/osc'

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
  const oscOnly = reduceLook(keptVisual, 'c5', 50, [{ id: 'o', outputId: 'stage-left', kind: 'osc', oscAddress: '/cue', oscArgs: [] }])
  assert.equal(oscOnly?.visual?.kind, 'video')
  assert.equal(oscOnly?.audio?.src, '/media/a.wav')
  assert.equal(reduceLook(null, 'c6', 60, [{ id: 'o', outputId: 'x', kind: 'midi', midiMessage: 'noteOn' }]), null)

  const ducked = reduceLook(keptVisual, 'c7', 70, [{ id: 'f', outputId: 'stage-left', kind: 'fade', volume: 0.25, durationMs: 1000 }])
  assert.equal(ducked?.visual?.kind, 'video')
  assert.equal(ducked?.audio?.src, '/media/a.wav')
  assert.equal(ducked?.audioLevel, 0.25)
  assert.equal(ducked?.visualLevel, 0.25)
  const titled = reduceLook(null, 'c8', 80, [{ id: 't', outputId: 'stage-left', kind: 'title', titleText: 'Hello' }])
  assert.equal(titled?.visual?.titleText, 'Hello')
  assert.equal(titled?.audio, null)

  const bed: CueAction = { id: 'bed', outputId: 'stage-left', kind: 'audio', src: '/media/a.wav', fadeOutMs: 400 }
  const over: CueAction = { id: 'over', outputId: 'stage-left', kind: 'audio', src: '/media/b.wav', fadeInMs: 800, fadeOthers: true }
  assert.deepEqual(layerFadeMs(bed, over), { outMs: 800, inMs: 800 })
  assert.deepEqual(layerFadeMs(bed, { ...over, fadeOthers: false, fadeInMs: 200 }), { outMs: 400, inMs: 200 })
  const missing = cueWarnings(
    { id: 'w', name: 'Warn', continue: 'follow', actions: [{ id: 'img', outputId: 'stage-left', kind: 'image' }] },
    [{ id: 'stage-left', name: 'Stage Left', kind: 'screen' }],
    [],
  )
  assert.ok(missing.some((warning) => warning.includes('missing a file')))
  assert.ok(missing.some((warning) => warning.includes('Follow')))
  console.log('look folding ok')
}

function plain(id: string, name = id): Cue {
  return { id, name, continue: 'manual', actions: [{ id: `${id}-a`, outputId: 'stage-left', kind: 'blackout' }] }
}

function checkCueList(): void {
  const grouped = groupCueIds([plain('a', 'One'), plain('b', 'Two'), plain('c', 'Three')], ['a', 'c'], 'g')
  assert.ok(grouped)
  assert.deepEqual(grouped?.map((cue) => cue.id), ['g', 'a', 'c', 'b'])
  assert.equal(grouped?.find((cue) => cue.id === 'a')?.parentId, 'g')
  assert.equal(grouped?.find((cue) => cue.id === 'g')?.role, 'group')
  const moved = moveCueIds(grouped ?? [], ['g'], 'down')
  assert.deepEqual(moved.map((cue) => cue.id), ['b', 'g', 'a', 'c'])
  const childMoved = moveCueIds(moved, ['c'], 'up')
  assert.deepEqual(
    childMoved.filter((cue) => cue.parentId === 'g').map((cue) => cue.id),
    ['c', 'a'],
  )
  const draggedOut = placeCueIds(childMoved, ['a'], 'b', 'before')
  assert.equal(draggedOut.find((cue) => cue.id === 'a')?.parentId, undefined)
  assert.deepEqual(draggedOut.map((cue) => cue.id), ['a', 'b', 'g', 'c'])
  const draggedIn = placeCueIds(draggedOut, ['b'], 'g', 'into')
  assert.equal(draggedIn.find((cue) => cue.id === 'b')?.parentId, 'g')
  assert.deepEqual(
    draggedIn.filter((cue) => cue.parentId === 'g').map((cue) => cue.id),
    ['c', 'b'],
  )
  const reordered = placeCueIds(draggedIn, ['b'], 'c', 'before')
  assert.deepEqual(
    reordered.filter((cue) => cue.parentId === 'g').map((cue) => cue.id),
    ['b', 'c'],
  )
  const pasted = pasteCueList(reordered, 'a', [plain('x', 'One')], () => 'new')
  assert.equal(pasted.ids.length, 1)
  assert.notEqual(pasted.ids[0], 'a')
  assert.equal(pasted.cues.find((cue) => cue.id === pasted.ids[0])?.actions[0]?.kind, 'blackout')
  const ungrouped = ungroupCueIds(pasted.cues, ['g'])
  assert.equal(ungrouped.some((cue) => cue.role === 'group'), false)
  assert.equal(ungrouped.some((cue) => cue.parentId), false)
  const removed = deleteCueIds(grouped ?? [], ['g'])
  assert.deepEqual(removed.map((cue) => cue.id), ['b'])
  assert.equal(cueByOscToken(grouped ?? [], '1.1')?.id, 'a')
  assert.equal(cueByOscToken(grouped ?? [], '2')?.id, 'b')
  assert.equal(cueByOscToken(grouped ?? [], 'one')?.id, 'a')
  console.log('cue list edit helpers ok')
}

function checkPackets(): void {
  assert.equal(encodeOsc('/cue', [{ type: 'i', value: 1 }]).toString('hex'), '2f637565000000002c69000000000001')
  assert.equal(encodeOsc('/go', [{ type: 's', value: 'go' }]).toString('hex'), '2f676f002c730000676f0000')
  assert.equal(encodeOsc('/f', [{ type: 'f', value: 1 }]).toString('hex'), '2f6600002c6600003f800000')
  assert.equal(encodeOsc('/b', [{ type: 'T' }]).toString('hex'), '2f6200002c540000')
  assert.deepEqual(decodeOsc(encodeOsc('/cue', [{ type: 'i', value: 1 }])), [{ address: '/cue', args: [1] }])
  assert.deepEqual(decodeOsc(encodeOsc('/go', [{ type: 's', value: 'go' }])), [{ address: '/go', args: ['go'] }])
  assert.deepEqual(decodeOsc(encodeOsc('/f', [{ type: 'f', value: 1 }])), [{ address: '/f', args: [1] }])
  assert.deepEqual(decodeOsc(encodeOsc('/b', [{ type: 'T' }])), [{ address: '/b', args: [true] }])
  const message = encodeOsc('/go', [])
  const size = Buffer.alloc(4)
  size.writeInt32BE(message.length)
  const head = Buffer.alloc(16)
  head.write('#bundle\0', 0, 'ascii')
  assert.deepEqual(decodeOsc(Buffer.concat([head, size, message])), [{ address: '/go', args: [] }])
  assert.deepEqual(
    midiBytes({ id: 'm', outputId: 'x', kind: 'midi', midiMessage: 'noteOn', midiChannel: 2, midiData1: 60, midiData2: 100 }),
    [0x91, 60, 100],
  )
  assert.deepEqual(midiBytes({ id: 'm', outputId: 'x', kind: 'midi', midiMessage: 'program', midiChannel: 1, midiData1: 4 }), [0xc0, 4])
  assert.equal(midiPanicBytes().length, 32)
  assert.deepEqual(midiPanicBytes()[0], [0xb0, 120, 0])
  console.log('osc and midi packets ok')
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

function listenUdp(): Promise<{ port: number; socket: dgram.Socket; next: () => Promise<Buffer> }> {
  const socket = dgram.createSocket('udp4')
  const inbox: Buffer[] = []
  const waiters: ((buf: Buffer) => void)[] = []
  socket.on('message', (msg) => {
    const copy = Buffer.from(msg)
    const waiter = waiters.shift()
    if (waiter) waiter(copy)
    else inbox.push(copy)
  })
  return new Promise((resolve) => {
    socket.bind(0, '127.0.0.1', () => {
      const address = socket.address()
      resolve({
        port: address.port,
        socket,
        next: () =>
          new Promise((done) => {
            const queued = inbox.shift()
            if (queued) done(queued)
            else waiters.push(done)
          }),
      })
    })
  })
}

function sendOsc(port: number, address: string, args: Parameters<typeof encodeOsc>[1]): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4')
    socket.send(encodeOsc(address, args), port, '127.0.0.1', (err) => {
      socket.close()
      if (err) reject(err)
      else resolve()
    })
  })
}

async function main(): Promise<void> {
  checkLookFolding()
  checkPackets()
  checkCueList()
  const dir = await mkdtemp(path.join(tmpdir(), 'synclab-'))
  let server: RunningServer | null = null
  const peers: Peer[] = []
  try {
    server = await startServer({ port: 0, host: '127.0.0.1', dataDir: dir, oscListen: 0 })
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

    async function addCueId(): Promise<string> {
      const before = new Set(ctl.latestState()?.show.cues.map((cue) => cue.id))
      ctl.send({ type: 'addCue' })
      await ctl.until('cue added for follow', () => (ctl.latestState()?.show.cues.length ?? 0) > before.size)
      const id = ctl.latestState()?.show.cues.find((cue) => !before.has(cue.id))?.id
      if (!id) throw new Error('missing cue')
      return id
    }

    function fireIds(peer: Peer): string[] {
      return peer.since('fire').flatMap((msg) => (msg.type === 'fire' ? [msg.cueId] : []))
    }

    ctl.send({ type: 'addCue' })
    await ctl.until('tail cue', () => (ctl.latestState()?.show.cues.length ?? 0) === 5)
    const tailId = ctl.latestState()?.show.cues.at(-1)?.id
    const autoCueId = ctl.latestState()?.live.standbyCueId
    if (!tailId || !autoCueId) throw new Error('missing auto chain')
    ctl.send({ type: 'addAction', cueId: autoCueId, outputId: 'stage-left', kind: 'blackout' })
    await ctl.until('auto action', () => (ctl.latestState()?.show.cues.find((cue) => cue.id === autoCueId)?.actions.length ?? 0) > 0)
    ctl.send({ type: 'updateCue', cueId: autoCueId, continue: 'auto', autoAfterMs: 400 })
    await ctl.until('auto setting', () => ctl.latestState()?.show.cues.find((cue) => cue.id === autoCueId)?.continue === 'auto')
    left.mark()
    ctl.send({ type: 'go', cueId: autoCueId })
    await ctl.until(
      'auto follow landed',
      () => ctl.latestState()?.live.standbyCueId === tailId && ctl.latestState()?.live.pendingAuto === null,
    )
    const followed = left.since('fire').filter((msg) => msg.type === 'fire')
    assert.equal(followed.length, 2)
    assert.equal(followed[0].type === 'fire' ? followed[0].cueId : '', autoCueId)
    assert.equal(followed[1].type === 'fire' ? followed[1].cueId : '', 'cue-next')
    const gap = (followed[1].type === 'fire' ? followed[1].goAt : 0) - (followed[0].type === 'fire' ? followed[0].goAt : 0)
    assert.ok(gap >= 350 && gap < 2000, `auto gap ${gap}`)
    console.log('auto next ok')

    ctl.send({ type: 'addAction', cueId: tailId, outputId: 'stage-right', kind: 'blackout' })
    await ctl.until('loop action', () => (ctl.latestState()?.show.cues.find((cue) => cue.id === tailId)?.actions.length ?? 0) > 0)
    ctl.send({ type: 'updateCue', cueId: tailId, continue: 'auto', autoAfterMs: 400, loopToCueId: tailId })
    ctl.send({ type: 'setStandby', cueId: tailId })
    await ctl.until(
      'loop standby',
      () =>
        ctl.latestState()?.live.standbyCueId === tailId &&
        ctl.latestState()?.show.cues.find((cue) => cue.id === tailId)?.loopToCueId === tailId,
    )
    right.mark()
    ctl.send({ type: 'go', cueId: tailId })
    await right.until('loop fired twice', () => right.since('fire').length >= 2)
    const loopFires = right.since('fire').length
    ctl.send({ type: 'setStandby', cueId: 'cue-blackout' })
    await ctl.until(
      'loop cancelled',
      () => ctl.latestState()?.live.standbyCueId === 'cue-blackout' && ctl.latestState()?.live.pendingAuto === null,
    )
    await new Promise((resolve) => setTimeout(resolve, 700))
    assert.equal(right.since('fire').length, loopFires, 'set standby stops the loop')
    assert.ok(loopFires >= 2)
    console.log('loop ok')

    const cueA = await addCueId()
    const cueB = await addCueId()
    const cueC = await addCueId()
    for (const cueId of [cueA, cueB, cueC]) {
      ctl.send({ type: 'addAction', cueId, outputId: 'main-audio', kind: 'blackout' })
      await ctl.until(`action ${cueId}`, () => (ctl.latestState()?.show.cues.find((cue) => cue.id === cueId)?.actions.length ?? 0) > 0)
    }
    ctl.send({ type: 'updateCue', cueId: cueA, continue: 'auto', autoAfterMs: 1000 })
    ctl.send({ type: 'updateCue', cueId: cueB, continue: 'auto', autoAfterMs: 1000 })
    await ctl.until('chain settings', () => ctl.latestState()?.show.cues.find((cue) => cue.id === cueB)?.continue === 'auto')
    ctl.send({ type: 'setStandby', cueId: cueA })
    await ctl.until('standby A', () => ctl.latestState()?.live.standbyCueId === cueA && ctl.latestState()?.live.pendingAuto === null)
    audio.mark()
    ctl.send({ type: 'go', cueId: cueA })
    await ctl.until(
      'waiting on B',
      () => ctl.latestState()?.live.standbyCueId === cueB && ctl.latestState()?.live.pendingAuto?.cueId === cueB,
    )
    ctl.send({ type: 'go', cueId: cueB })
    await ctl.until(
      'interrupted at C',
      () => ctl.latestState()?.live.standbyCueId === cueC && ctl.latestState()?.live.pendingAuto === null,
    )
    await new Promise((resolve) => setTimeout(resolve, 1300))
    assert.deepEqual(fireIds(audio), [cueA, cueB])
    assert.equal(ctl.latestState()?.live.standbyCueId, cueC)
    console.log('interrupting GO ok')

    ctl.send({ type: 'setStandby', cueId: cueA })
    await ctl.until('standby A again', () => ctl.latestState()?.live.standbyCueId === cueA && ctl.latestState()?.live.pendingAuto === null)
    audio.mark()
    ctl.send({ type: 'go', cueId: cueA })
    await ctl.until('waiting on B again', () => ctl.latestState()?.live.pendingAuto?.cueId === cueB)
    ctl.send({ type: 'setStandby', cueId: cueC })
    await ctl.until(
      'moved off the follow',
      () => ctl.latestState()?.live.standbyCueId === cueC && ctl.latestState()?.live.pendingAuto === null,
    )
    await new Promise((resolve) => setTimeout(resolve, 1300))
    assert.deepEqual(fireIds(audio), [cueA])
    console.log('set standby cancels follow ok')

    const udp = await listenUdp()
    try {
      ctl.send({ type: 'addOutput', name: 'Lights', kind: 'osc' })
      await ctl.until('osc output', () => !!ctl.latestState()?.show.outputs.some((output) => output.name === 'Lights'))
      const lights = ctl.latestState()?.show.outputs.find((output) => output.name === 'Lights')
      if (!lights) throw new Error('missing lights')
      ctl.send({ type: 'updateOutput', outputId: lights.id, host: '127.0.0.1', port: udp.port })
      await ctl.until('osc destination', () => ctl.latestState()?.show.outputs.find((output) => output.id === lights.id)?.port === udp.port)
      const oscCue = await addCueId()
      ctl.send({ type: 'addAction', cueId: oscCue, outputId: lights.id, kind: 'image' })
      await new Promise((resolve) => setTimeout(resolve, 80))
      assert.equal(ctl.latestState()?.show.cues.find((cue) => cue.id === oscCue)?.actions.length ?? 0, 0, 'screen media cannot target an OSC output')
      ctl.send({ type: 'addAction', cueId: oscCue, outputId: lights.id, kind: 'osc' })
      await ctl.until('osc action', () => (ctl.latestState()?.show.cues.find((cue) => cue.id === oscCue)?.actions.length ?? 0) === 1)
      const oscActionId = ctl.latestState()?.show.cues.find((cue) => cue.id === oscCue)?.actions[0]?.id
      if (!oscActionId) throw new Error('missing osc action')
      ctl.send({
        type: 'updateAction',
        cueId: oscCue,
        actionId: oscActionId,
        patch: { oscAddress: '/cue/go', oscArgs: [{ type: 'i', value: 3 }, { type: 's', value: 'go' }] },
      })
      await ctl.until('osc patched', () => ctl.latestState()?.show.cues.find((cue) => cue.id === oscCue)?.actions[0]?.oscAddress === '/cue/go')
      ctl.mark()
      ctl.send({ type: 'updateAction', cueId: oscCue, actionId: oscActionId, patch: { oscAddress: 'cue' } })
      await ctl.until('bad osc address', () => ctl.since('rejected').length === 1)
      ctl.send({ type: 'setStandby', cueId: oscCue })
      await ctl.until(
        'osc armed',
        () =>
          ctl.latestState()?.live.standbyCueId === oscCue &&
          ctl.latestState()?.live.outputs.find((output) => output.outputId === lights.id)?.arm === 'armed',
      )
      left.mark()
      let seen = 0
      udp.socket.on('message', () => {
        seen += 1
      })
      ctl.send({ type: 'go', cueId: oscCue })
      ctl.send({ type: 'panic' })
      await new Promise((resolve) => setTimeout(resolve, 400))
      assert.equal(seen, 0, 'panic cancels OSC that has not reached goAt')
      assert.equal(left.since('fire').length, 0)
      assert.equal(ctl.latestState()?.live.sent?.[lights.id] ?? null, null)
      ctl.send({ type: 'setStandby', cueId: oscCue })
      await ctl.until('osc standby again', () => ctl.latestState()?.live.standbyCueId === oscCue && ctl.latestState()?.live.pendingAuto === null)
      left.mark()
      const expected = udp.next()
      const started = Date.now()
      ctl.send({ type: 'go', cueId: oscCue })
      const packet = await expected
      const elapsed = Date.now() - started
      assert.ok(elapsed >= 80 && elapsed < 1000, `osc arrived in ${elapsed} ms`)
      assert.equal(packet.toString('hex'), encodeOsc('/cue/go', [{ type: 'i', value: 3 }, { type: 's', value: 'go' }]).toString('hex'))
      await new Promise((resolve) => setTimeout(resolve, 50))
      assert.equal(left.since('fire').length, 0, 'an OSC cue does not fire screens')
      assert.equal(ctl.latestState()?.live.sent?.[lights.id], '/cue/go 3 "go"')
      console.log(`osc output ok, packet at ${elapsed} ms`)

      ctl.send({ type: 'addOutput', name: 'Desk', kind: 'midi' })
      await ctl.until('midi output', () => !!ctl.latestState()?.show.outputs.some((output) => output.name === 'Desk'))
      const desk = ctl.latestState()?.show.outputs.find((output) => output.name === 'Desk')
      if (!desk) throw new Error('missing desk')
      const midiCue = await addCueId()
      ctl.send({ type: 'addAction', cueId: midiCue, outputId: desk.id, kind: 'midi' })
      await ctl.until('midi action', () => (ctl.latestState()?.show.cues.find((cue) => cue.id === midiCue)?.actions.length ?? 0) === 1)
      const midiActionId = ctl.latestState()?.show.cues.find((cue) => cue.id === midiCue)?.actions[0]?.id
      if (!midiActionId) throw new Error('missing midi action')
      ctl.send({ type: 'setStandby', cueId: midiCue })
      await ctl.until(
        'midi needs a port',
        () => ctl.latestState()?.live.standbyCueId === midiCue && ctl.latestState()?.live.outputs.find((output) => output.outputId === desk.id)?.arm === 'loading',
      )
      const midiPort = ctl.latestState()?.live.midiPorts[0]
      if (midiPort) {
        ctl.send({
          type: 'updateAction',
          cueId: midiCue,
          actionId: midiActionId,
          patch: { midiMessage: 'program', midiChannel: 1, midiData1: 0 },
        })
        ctl.send({ type: 'updateOutput', outputId: desk.id, midiPort })
        await ctl.until(
          'midi armed',
          () =>
            ctl.latestState()?.show.outputs.find((output) => output.id === desk.id)?.midiPort === midiPort &&
            ctl.latestState()?.live.outputs.find((output) => output.outputId === desk.id)?.arm === 'armed',
        )
        left.mark()
        ctl.send({ type: 'go', cueId: midiCue })
        await ctl.until('midi fired', () => (ctl.latestState()?.live.sent?.[desk.id] ?? '').startsWith('Program 0'))
        await new Promise((resolve) => setTimeout(resolve, 200))
        assert.equal(left.since('fire').length, 0, 'a MIDI cue does not fire screens')
        console.log(`midi output ok via ${midiPort}`)
      } else {
        console.log('midi output ok, no local ports to open')
      }
    } finally {
      udp.socket.close()
    }

    const preCue = await addCueId()
    ctl.send({ type: 'updateCue', cueId: preCue, preWaitMs: 400, note: 'House open' })
    ctl.send({ type: 'addAction', cueId: preCue, outputId: 'stage-left', kind: 'blackout' })
    await ctl.until('pre-wait stored', () => {
      const cue = ctl.latestState()?.show.cues.find((item) => item.id === preCue)
      return cue?.preWaitMs === 400 && cue.note === 'House open' && (cue.actions.length ?? 0) > 0
    })
    ctl.send({ type: 'setStandby', cueId: preCue })
    await ctl.until('pre-wait standby', () => ctl.latestState()?.live.standbyCueId === preCue)
    const sentAt = Date.now()
    left.mark()
    ctl.send({ type: 'go', cueId: preCue })
    await left.until('pre-wait fire', () => left.since('fire').some((msg) => msg.type === 'fire' && msg.cueId === preCue))
    const preFire = left.since('fire').find((msg) => msg.type === 'fire' && msg.cueId === preCue)
    if (preFire?.type !== 'fire') throw new Error('missing pre-wait fire')
    const preLead = preFire.goAt - sentAt
    assert.ok(preLead >= 500 && preLead < 1500, `pre-wait goAt was ${preLead}ms after GO`)
    console.log('pre-wait ok')

    const followCue = await addCueId()
    const afterCue = await addCueId()
    const tailCue = await addCueId()
    ctl.send({ type: 'updateCue', cueId: followCue, continue: 'follow' })
    ctl.send({ type: 'addAction', cueId: followCue, outputId: 'stage-left', kind: 'video' })
    await ctl.until('follow action', () => (ctl.latestState()?.show.cues.find((cue) => cue.id === followCue)?.actions.length ?? 0) === 1)
    const followActionId = ctl.latestState()?.show.cues.find((cue) => cue.id === followCue)?.actions[0]?.id
    if (!followActionId) throw new Error('missing follow action')
    ctl.send({
      type: 'updateAction',
      cueId: followCue,
      actionId: followActionId,
      patch: { src: '/media/bars.svg', fileName: 'bars.svg' },
    })
    await ctl.until('follow file', () => !!ctl.latestState()?.show.cues.find((cue) => cue.id === followCue)?.actions[0]?.src)
    ctl.send({ type: 'setStandby', cueId: followCue })
    await ctl.until('follow standby', () => ctl.latestState()?.live.standbyCueId === followCue)
    ctl.send({ type: 'go', cueId: followCue })
    await ctl.until(
      'follow armed',
      () => ctl.latestState()?.live.pendingAuto?.followCueId === followCue && ctl.latestState()?.live.standbyCueId === afterCue,
    )
    left.send({ type: 'ended', cueId: followCue, actionId: followActionId })
    await ctl.until('follow advanced', () => ctl.latestState()?.live.standbyCueId === tailCue && ctl.latestState()?.live.pendingAuto === null)
    console.log('auto-follow ok')

    ctl.send({ type: 'setStandby', cueId: 'cue-bars' })
    await ctl.until('bars standby', () => ctl.latestState()?.live.standbyCueId === 'cue-bars')
    ctl.send({ type: 'updateAction', cueId: 'cue-bars', actionId: 'act-bars-l', patch: { fadeOutMs: 400 } })
    await ctl.until(
      'fade out stored',
      () => ctl.latestState()?.show.cues.find((cue) => cue.id === 'cue-bars')?.actions.find((action) => action.id === 'act-bars-l')?.fadeOutMs === 400,
    )
    left.mark()
    ctl.send({ type: 'go', cueId: 'cue-bars' })
    await left.until('bars playing', () => left.since('fire').some((msg) => msg.type === 'fire' && msg.cueId === 'cue-bars'))
    left.mark()
    ctl.send({ type: 'fadeStop' })
    await left.until('esc fades', () => left.since('fadeOut').length === 1)
    ctl.send({ type: 'fadeStop' })
    await left.until('second esc cuts', () => left.since('panic').length === 1)
    await ctl.until('fade cleared the look', () => ctl.latestState()?.live.looks['stage-left'] === null && ctl.latestState()?.live.fadingUntil === null)
    console.log('esc fade then cut ok')

    const leftCue = await addCueId()
    const rightCue = await addCueId()
    ctl.send({ type: 'addAction', cueId: leftCue, outputId: 'stage-left', kind: 'blackout' })
    ctl.send({ type: 'addAction', cueId: rightCue, outputId: 'stage-right', kind: 'blackout' })
    await ctl.until(
      'group actions ready',
      () =>
        (ctl.latestState()?.show.cues.find((cue) => cue.id === leftCue)?.actions.length ?? 0) > 0 &&
        (ctl.latestState()?.show.cues.find((cue) => cue.id === rightCue)?.actions.length ?? 0) > 0,
    )
    ctl.send({ type: 'groupCues', cueIds: [leftCue, rightCue] })
    await ctl.until('cues grouped', () => {
      const cues = ctl.latestState()?.show.cues ?? []
      const group = cues.find((cue) => cue.role === 'group' && cues.some((child) => child.parentId === cue.id && child.id === leftCue))
      if (!group) return false
      const index = cues.findIndex((cue) => cue.id === group.id)
      return cues[index + 1]?.id === leftCue && cues[index + 2]?.id === rightCue
    })
    const group = ctl.latestState()?.show.cues.find((cue) => cue.role === 'group' && ctl.latestState()?.show.cues.some((child) => child.parentId === cue.id && child.id === leftCue))
    if (!group) throw new Error('missing group')
    ctl.send({ type: 'setStandby', cueId: group.id })
    await ctl.until('group standby', () => ctl.latestState()?.live.standbyCueId === group.id)
    left.mark()
    right.mark()
    ctl.send({ type: 'go', cueId: group.id })
    await left.until('group fired left', () => left.since('fire').some((msg) => msg.type === 'fire' && msg.cueId === group.id))
    await right.until('group fired right', () => right.since('fire').some((msg) => msg.type === 'fire' && msg.cueId === group.id))
    await ctl.until('group advanced past itself', () => ctl.latestState()?.live.standbyCueId !== group.id && ctl.latestState()?.live.standbyCueId !== leftCue && ctl.latestState()?.live.standbyCueId !== rightCue)
    const beforePaste = new Set(ctl.latestState()?.show.cues.map((cue) => cue.id))
    const snapshot = (ctl.latestState()?.show.cues ?? []).filter((cue) => cue.id === group.id || cue.parentId === group.id)
    ctl.send({ type: 'pasteCues', afterCueId: group.id, cues: snapshot })
    await ctl.until('group pasted', () => (ctl.latestState()?.show.cues.length ?? 0) > beforePaste.size)
    const pasted = (ctl.latestState()?.show.cues ?? []).filter((cue) => !beforePaste.has(cue.id))
    assert.equal(pasted.filter((cue) => cue.role === 'group').length, 1)
    assert.equal(pasted.filter((cue) => cue.parentId).length, 2)
    assert.ok(pasted.some((cue) => cue.actions.some((action) => action.kind === 'blackout')))
    ctl.send({ type: 'ungroupCues', cueIds: [group.id] })
    await ctl.until('group removed', () => !ctl.latestState()?.show.cues.some((cue) => cue.id === group.id))
    assert.equal(ctl.latestState()?.show.cues.find((cue) => cue.id === leftCue)?.parentId, undefined)
    ctl.send({ type: 'deleteCues', cueIds: [leftCue, rightCue] })
    await ctl.until('selection deleted', () => !ctl.latestState()?.show.cues.some((cue) => cue.id === leftCue || cue.id === rightCue))
    console.log('group, paste, and multi-delete ok')

    assert.ok(server.oscListen > 0, 'osc listener bound')
    const order = ctl.latestState()?.show.cues ?? []
    assert.equal(order[0]?.id, 'cue-blackout')
    assert.equal(order[1]?.id, 'cue-bars')
    const afterBars = order[order.findIndex((cue) => cue.id === 'cue-bars') + 1]?.id
    assert.ok(afterBars)
    ctl.send({ type: 'updateCue', cueId: 'cue-bars', oscTrigger: '/house/bars' })
    await ctl.until('osc trigger stored', () => ctl.latestState()?.show.cues.find((cue) => cue.id === 'cue-bars')?.oscTrigger === '/house/bars')
    assert.equal(ctl.latestState()?.show.cues.find((cue) => cue.id === 'cue-bars')?.oscTriggerStandby, undefined)
    ctl.send({ type: 'setStandby', cueId: 'cue-next' })
    await ctl.until('osc target is not standby', () => ctl.latestState()?.live.standbyCueId === 'cue-next')
    left.mark()
    await sendOsc(server.oscListen, '/house/bars', [])
    await left.until('osc trigger fired', () => left.since('fire').some((msg) => msg.type === 'fire' && msg.cueId === 'cue-bars'))
    assert.equal(ctl.latestState()?.live.standbyCueId, 'cue-next', 'osc trigger leaves standby until change standby is checked')
    ctl.send({ type: 'updateCue', cueId: 'cue-bars', oscTriggerStandby: true })
    await ctl.until('change standby stored', () => ctl.latestState()?.show.cues.find((cue) => cue.id === 'cue-bars')?.oscTriggerStandby === true)
    await new Promise((resolve) => setTimeout(resolve, 450))
    left.mark()
    await sendOsc(server.oscListen, '/house/bars', [])
    await left.until('osc trigger fired with standby', () => left.since('fire').some((msg) => msg.type === 'fire' && msg.cueId === 'cue-bars'))
    await ctl.until('osc trigger advanced', () => ctl.latestState()?.live.standbyCueId === afterBars)

    ctl.send({ type: 'setStandby', cueId: 'cue-blackout' })
    await ctl.until('blackout standby', () => ctl.latestState()?.live.standbyCueId === 'cue-blackout')
    await sendOsc(server.oscListen, '/synclab/go', [{ type: 'f', value: 0 }])
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(ctl.latestState()?.live.standbyCueId, 'cue-blackout', 'a release does not fire')
    left.mark()
    await sendOsc(server.oscListen, '/synclab/go', [{ type: 'f', value: 1 }])
    await sendOsc(server.oscListen, '/synclab/go', [{ type: 'f', value: 1 }])
    await ctl.until('osc go', () => ctl.latestState()?.live.standbyCueId === 'cue-bars')
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(ctl.latestState()?.live.standbyCueId, 'cue-bars', 'holding go does not fire the next cue')
    assert.equal(left.since('fire').filter((msg) => msg.type === 'fire' && msg.cueId === 'cue-blackout').length, 1)

    left.mark()
    await sendOsc(server.oscListen, '/synclab/cue', [{ type: 's', value: 'Color bars' }])
    await left.until('osc cue by name', () => left.since('fire').some((msg) => msg.type === 'fire' && msg.cueId === 'cue-bars'))
    await ctl.until('named cue advanced', () => ctl.latestState()?.live.standbyCueId === afterBars)
    await sendOsc(server.oscListen, '/synclab/panic', [])
    await ctl.until('osc panic', () => ctl.latestState()?.live.looks['stage-left'] === null && ctl.latestState()?.live.standbyCueId === afterBars)
    console.log('osc cue trigger ok')

    const beforeLock = ctl.latestState()?.show.cues.length ?? 0
    ctl.send({ type: 'setLocked', locked: true })
    await ctl.until('show locked', () => ctl.latestState()?.show.locked === true)
    ctl.mark()
    ctl.send({ type: 'addCue' })
    await ctl.until('lock rejects edits', () => ctl.since('rejected').some((msg) => msg.type === 'rejected' && msg.reason === 'Show is locked'))
    assert.equal(ctl.latestState()?.show.cues.length, beforeLock)
    ctl.send({ type: 'setStandby', cueId: 'cue-blackout' })
    await ctl.until('standby while locked', () => ctl.latestState()?.live.standbyCueId === 'cue-blackout')
    ctl.send({ type: 'setLocked', locked: false })
    await ctl.until('show unlocked', () => ctl.latestState()?.show.locked === false)
    console.log('edit lock ok')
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
