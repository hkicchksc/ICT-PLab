import assert from 'node:assert/strict'
import dgram from 'node:dgram'
import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { WebSocket } from 'ws'
import { cueByOscToken, deleteCueIds, groupCueIds, moveCueIds, pasteCueList, placeCueIds, ungroupCueIds } from '../shared/cue-list'
import {
  actionSummary,
  cueWarnings,
  e131Multicast,
  layerFadeMs,
  midiBytes,
  midiPanicBytes,
  parseClientMessage,
  parseServerMessage,
  reduceLook,
  type ClientMessage,
  type Cue,
  type CueAction,
  type ServerMessage,
} from '../shared/protocol'
import { encodeArtDmx, encodeE131, readArtDmx, readE131 } from '../server/dmx'
import { startServer, type RunningServer } from '../server/index'
import { sanitizeShow } from '../server/store'
import { decodeOsc, encodeOsc } from '../server/osc'
import { ProjectLibrary } from '../server/projects'
import { extractProjectZip, writeZip } from '../server/zip'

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
  const keptControl = reduceLook(titled, 'c9', 90, [
    { id: 'play', outputId: '', kind: 'playCue', targetCueId: 'other' },
    { id: 'stop', outputId: '', kind: 'stopCue', targetCueId: 'other' },
  ])
  assert.equal(keptControl?.visual?.titleText, 'Hello', 'play and stop leave the picture alone')
  assert.equal(actionSummary({ id: 'play', outputId: '', kind: 'playCue' }), 'Play cue')
  assert.deepEqual(parseClientMessage({ type: 'addAction', cueId: 'cue-next', kind: 'stopCue' }), {
    type: 'addAction',
    cueId: 'cue-next',
    outputId: '',
    kind: 'stopCue',
  })
  assert.equal(parseClientMessage({ type: 'addAction', cueId: 'cue-next', kind: 'image' }), null)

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
  let n = 0
  const src: Cue = { id: 'src', name: 'Src', continue: 'manual', actions: [{ id: 'sa', outputId: '', kind: 'playCue', targetCueId: 'dst' }] }
  const dst: Cue = { id: 'dst', name: 'Dst', continue: 'manual', actions: [{ id: 'da', outputId: '', kind: 'stopCue', targetCueId: 'src' }] }
  const pastedPair = pasteCueList([], null, [src, dst], () => `copy${n++}`)
  const copySrc = pastedPair.cues.find((cue) => cue.name === 'Src')
  const copyDst = pastedPair.cues.find((cue) => cue.name === 'Dst')
  assert.equal(copySrc?.actions[0]?.targetCueId, copyDst?.id)
  assert.equal(copyDst?.actions[0]?.targetCueId, copySrc?.id)
  const dropped = deleteCueIds(pastedPair.cues, [copyDst?.id ?? ''])
  assert.equal(dropped.find((cue) => cue.name === 'Src')?.actions[0]?.targetCueId, undefined)
  const outside = pasteCueList([plain('keep', 'Keep')], 'keep', [src], () => 'only')
  assert.equal(outside.cues.find((cue) => cue.name === 'Src')?.actions[0]?.targetCueId, undefined)
  const round = sanitizeShow({
    name: 'T',
    outputs: [{ id: 'stage-left', name: 'Stage Left', kind: 'screen' }],
    cues: [
      {
        id: 'a',
        name: 'A',
        continue: 'manual',
        actions: [
          { id: 'p', outputId: '', kind: 'playCue', targetCueId: 'b' },
          { id: 's', outputId: '', kind: 'stopCue', targetCueId: 'gone' },
        ],
      },
      { id: 'b', name: 'B', continue: 'manual', actions: [] },
    ],
    library: [],
  })
  assert.equal(round.cues.find((cue) => cue.id === 'a')?.actions.find((action) => action.kind === 'playCue')?.targetCueId, 'b')
  assert.equal(round.cues.find((cue) => cue.id === 'a')?.actions.find((action) => action.kind === 'stopCue')?.targetCueId, undefined)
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
  const slots = new Uint8Array(512)
  slots[0] = 255
  slots[3] = 10
  const art = encodeArtDmx(7, 1, slots)
  assert.equal(art.subarray(0, 8).toString('ascii'), 'Art-Net\0')
  assert.equal(art.readUInt16LE(8), 0x5000)
  assert.equal(art.readUInt16BE(10), 14)
  assert.equal(art.readUInt16BE(16), 512)
  const artRead = readArtDmx(art)
  assert.equal(artRead?.universe, 7)
  assert.equal(artRead?.sequence, 1)
  assert.equal(artRead?.slots[0], 255)
  assert.equal(artRead?.slots[3], 10)
  assert.equal(artRead?.slots[1], 0)
  assert.equal(e131Multicast(1), '239.255.0.1')
  assert.equal(e131Multicast(256), '239.255.1.0')
  assert.equal(e131Multicast(63999), '239.255.249.255')
  const cid = Buffer.alloc(16, 0xab)
  const e131 = encodeE131({ cid, sourceName: 'Rig', priority: 150, sequence: 4, universe: 7, slots })
  assert.equal(e131.length, 638)
  assert.equal(e131.readUInt16BE(16), 0x726e)
  assert.equal(e131.readUInt16BE(38), 0x7258)
  assert.equal(e131.readUInt16BE(115), 0x720b)
  assert.equal(e131.readUInt16BE(123), 513)
  assert.equal(e131[125], 0)
  assert.equal(e131.subarray(44, 47).toString('utf8'), 'Rig')
  const eRead = readE131(e131)
  assert.equal(eRead?.priority, 150)
  assert.equal(eRead?.universe, 7)
  assert.equal(eRead?.sequence, 4)
  assert.equal(eRead?.terminated, false)
  assert.equal(eRead?.slots[0], 255)
  assert.equal(eRead?.slots[3], 10)
  assert.equal(eRead?.slots.length, 512)
  const ended = encodeE131({ cid, sourceName: 'Rig', priority: 100, sequence: 5, universe: 1, slots, terminated: true })
  assert.equal(readE131(ended)?.terminated, true)
  const saved = sanitizeShow({
    name: 'LX',
    outputs: [{ id: 'rig', name: 'Rig', kind: 'dmx', dmxProtocol: 'e131', dmxUniverse: 7, dmxPriority: 150, port: 5568 }],
    cues: [
      {
        id: 'c1',
        name: 'Wash',
        continue: 'manual',
        actions: [
          {
            id: 'a1',
            outputId: 'rig',
            kind: 'dmx',
            dmxSlots: [
              { channel: 2, value: 8 },
              { channel: 2, value: 9 },
              { channel: 0, value: 1 },
            ],
            durationMs: 500,
          },
        ],
      },
    ],
  })
  assert.equal(saved.outputs[0]?.dmxProtocol, 'e131')
  assert.equal(saved.outputs[0]?.dmxUniverse, 7)
  assert.equal(saved.outputs[0]?.dmxPriority, 150)
  assert.deepEqual(saved.cues[0]?.actions[0]?.dmxSlots, [{ channel: 2, value: 9 }])
  assert.equal(saved.cues[0]?.actions[0]?.durationMs, 500)
  assert.equal(reduceLook(null, 'c1', 1, saved.cues[0]?.actions ?? []), null)
  assert.equal(actionSummary(saved.cues[0]?.actions[0] ?? { id: 'a1', outputId: 'rig', kind: 'dmx' }), '2@9 · 0.5s')
  assert.deepEqual(
    cueWarnings(
      { id: 'c', name: 'C', continue: 'manual', actions: [{ id: 'a', outputId: 'rig', kind: 'dmx', dmxSlots: [] }] },
      [{ id: 'rig', name: 'Rig', kind: 'dmx', dmxProtocol: 'artnet' }],
      [],
    ),
    ['Rig has no DMX channels', 'Rig has no Art-Net address'],
  )
  assert.equal(parseClientMessage({ type: 'addOutput', name: 'Rig', kind: 'dmx' })?.type, 'addOutput')
  assert.equal(parseClientMessage({ type: 'updateOutput', outputId: 'rig', dmxProtocol: 'sacn' }), null)
  assert.equal(parseClientMessage({ type: 'updateOutput', outputId: 'rig', dmxUniverse: 70000 }), null)
  const dmxPatch = parseClientMessage({
    type: 'updateOutput',
    outputId: 'rig',
    dmxProtocol: 'artnet',
    dmxUniverse: 4,
    dmxPriority: 80,
    host: '',
    port: 6454,
  })
  assert.equal(dmxPatch?.type, 'updateOutput')
  console.log('osc, midi, and dmx packets ok')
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

async function checkArchive(): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'synclab-zip-'))
  try {
    const media = path.join(dir, 'media')
    await mkdir(media)
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    )
    await writeFile(path.join(media, 'dot.png'), png)
    const show = { format: 'synclab-project', version: 1, show: { name: 'Packed', outputs: [], cues: [], library: [] } }
    const zipPath = path.join(dir, 'packed.synclab.zip')
    const out = createWriteStream(zipPath)
    const mapDoc = { assets: [], projectors: { '1': { name: 'A' } }, virtualProjectors: {} }
    await writeZip(out, [
      { name: 'synclab-project.json', data: Buffer.from(JSON.stringify(show)) },
      { name: 'media/dot.png', filePath: path.join(media, 'dot.png') },
      { name: 'map.json', data: Buffer.from(JSON.stringify(mapDoc)) },
    ])
    await new Promise<void>((resolve, reject) => {
      out.on('error', reject)
      out.end(() => resolve())
    })
    const extracted = path.join(dir, 'out')
    await mkdir(extracted)
    const unpacked = await extractProjectZip(zipPath, extracted)
    const json = JSON.parse(unpacked.project.toString('utf8')) as { show: { name: string } }
    assert.equal(json.show.name, 'Packed')
    assert.deepEqual(await readFile(path.join(extracted, 'dot.png')), png)
    assert.equal(JSON.parse(unpacked.map?.toString('utf8') ?? '{}').projectors['1'].name, 'A')
    console.log('project zip round-trip ok')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function checkProjects(): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'synclab-projects-'))
  try {
    await writeFile(
      path.join(dir, 'show.json'),
      JSON.stringify({
        name: 'Legacy',
        outputs: [{ id: 'stage-left', name: 'Stage Left' }],
        cues: [
          {
            id: 'cue-1',
            name: 'One',
            continue: 'manual',
            actions: [{ id: 'a1', outputId: 'stage-left', kind: 'image', src: '/media/dot.png', fileName: 'Dot.png' }],
          },
        ],
      }),
    )
    await mkdir(path.join(dir, 'media'))
    await writeFile(path.join(dir, 'media', 'dot.png'), Buffer.from('png'))
    const lib = new ProjectLibrary(dir)
    assert.equal(lib.data.name, 'Legacy')
    assert.equal(await readFile(path.join(dir, 'projects', lib.activeId, 'show.json'), 'utf8').then((text) => text.includes('Legacy')), true)
    const dot = lib.data.library.find((item) => item.src === '/media/dot.png')
    assert.equal(dot?.fileName, 'Dot.png')
    assert.equal(dot?.kind, 'image')
    const second = lib.create('Second')
    assert.equal(lib.list().length, 2)
    assert.equal(lib.open(second.id), true)
    assert.equal(lib.data.name, 'Second')
    assert.equal(lib.data.library.length, 0)
    const legacy = lib.list().find((item) => item.name === 'Legacy')
    assert.ok(legacy)
    assert.equal(lib.open(legacy.id), true)
    assert.equal(lib.data.cues[0]?.name, 'One')
    const removed = lib.remove(second.id)
    assert.equal(removed.ok, true)
    const kept = lib.remove(legacy.id)
    assert.equal(kept.ok, false)
    console.log('project library and legacy migrate ok')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function near(actual: number | undefined, expected: number, label: string): void {
  assert.equal(typeof actual, 'number', label)
  assert.ok(Math.abs((actual ?? Number.NaN) - expected) < 1e-6, `${label} ${actual} vs ${expected}`)
}

async function checkMap(): Promise<void> {
  assert.deepEqual(parseClientMessage({ type: 'addAction', cueId: 'cue-next', kind: 'map' }), {
    type: 'addAction',
    cueId: 'cue-next',
    outputId: '',
    kind: 'map',
  })
  assert.equal(parseClientMessage({ type: 'saveMap', map: [], preview: false }), null)
  const dir = await mkdtemp(path.join(tmpdir(), 'synclab-map-'))
  let server: RunningServer | null = null
  const peers: Peer[] = []
  try {
    server = await startServer({ port: 0, host: '127.0.0.1', dataDir: dir, oscListen: 0 })
    const ctl = new Peer(server.port)
    const mapper = new Peer(server.port)
    const screen = new Peer(server.port)
    peers.push(ctl, mapper, screen)
    for (const peer of peers) await peer.open()
    ctl.send({ type: 'hello', role: 'controller', name: 'Ada', clientId: 'ada-map' })
    mapper.send({ type: 'hello', role: 'mapper' })
    screen.send({ type: 'hello', role: 'output', outputId: 'stage-left' })
    await mapper.until('mapper hello', () => mapper.messages.some((msg) => msg.type === 'map' && msg.revision >= 1))
    const projectId = await (async () => {
      await ctl.until('controller', () => !!ctl.latestState()?.live.activeProjectId)
      return ctl.latestState()?.live.activeProjectId ?? ''
    })()
    const map = {
      assets: [],
      projectors: {
        p1: {
          name: 'Left',
          resolution: { w: 1000, h: 500 },
          groups: [{ id: 'scene-a', name: 'Solo', layers: [{ id: 'layer-a', src: 'grid' }], transition: 'cut', transDuration: 0 }],
          activeGroupId: 'scene-a',
        },
        p2: {
          name: 'Right',
          resolution: { w: 1000, h: 500 },
          groups: [{ id: 'scene-b', name: 'Other', layers: [], transition: 'cut', transDuration: 0 }],
          activeGroupId: 'scene-b',
        },
      },
      virtualProjectors: {
        VP1: {
          name: 'Both',
          members: [
            { projId: 'p1', x: 0, y: 0, blend: { left: 100, right: 0, top: 0, bottom: 0, gamma: 2 } },
            { projId: 'p2', x: 800, y: 0, blend: { left: 200, right: 0, top: 0, bottom: 0, gamma: 1.5 } },
          ],
          groups: [{ id: 'scene-vp', name: 'Blend', layers: [{ id: 'layer-vp', src: 'wide' }], transition: 'fade', transDuration: 0.5 }],
          activeGroupId: 'scene-vp',
          greyscaleMask: true,
          surfaceGeo: {
            warpMode: 'corner',
            corners: {
              topLeft: { x: -0.9, y: 0.9 },
              topRight: { x: 0.9, y: 0.9 },
              bottomLeft: { x: -0.9, y: -0.9 },
              bottomRight: { x: 0.9, y: -0.9 },
            },
          },
        },
      },
    }
    ctl.send({ type: 'saveMap', map, preview: false })
    await ctl.until('map outputs', () => (ctl.latestState()?.show.outputs.filter((output) => output.kind === 'map').length ?? 0) === 2)
    const savedState = ctl.latestState()
    assert.ok(savedState)
    assert.equal(JSON.stringify(savedState.live).includes('layer-vp'), false)
    assert.equal(savedState.live.surfaces.find((surface) => surface.id === 'VP1')?.kind, 'vp')
    assert.ok(savedState.live.surfaces.find((surface) => surface.id === 'p1')?.scenes.some((scene) => scene.id === 'scene-a'))
    const leftOut = savedState.show.outputs.find((output) => output.kind === 'map' && output.name === 'Left')
    const rightOut = savedState.show.outputs.find((output) => output.kind === 'map' && output.name === 'Right')
    assert.ok(leftOut && rightOut)
    assert.ok(savedState.show.outputs.some((output) => output.id === 'stage-left' && output.kind === 'screen'))
    const mapPath = path.join(dir, 'projects', projectId, 'map.json')
    const onDisk = JSON.parse(await readFile(mapPath, 'utf8')) as { projectors: { p1: { outputId: string }; p2: { outputId: string } } }
    assert.equal(onDisk.projectors.p1.outputId, leftOut.id)
    assert.equal(onDisk.projectors.p2.outputId, rightOut.id)
    const exported = await fetch(`http://127.0.0.1:${server.port}/api/projects/${projectId}/export`)
    assert.equal(exported.status, 200)
    const zipPath = path.join(dir, 'export.synclab.zip')
    await writeFile(zipPath, Buffer.from(await exported.arrayBuffer()))
    const unzipped = path.join(dir, 'unzipped')
    await mkdir(unzipped)
    const bundle = await extractProjectZip(zipPath, unzipped)
    const zippedMap = JSON.parse(bundle.map?.toString('utf8') ?? '{}') as { virtualProjectors: { VP1?: { name: string } } }
    assert.equal(zippedMap.virtualProjectors.VP1?.name, 'Both')

    const left = new Peer(server.port)
    const right = new Peer(server.port)
    peers.push(left, right)
    await left.open()
    await right.open()
    left.send({ type: 'hello', role: 'output', outputId: leftOut.id, projectId })
    right.send({ type: 'hello', role: 'output', outputId: rightOut.id, projectId })
    await ctl.until('projectors joined', () => clients(ctl, leftOut.id) === 1 && clients(ctl, rightOut.id) === 1)

    ctl.send({ type: 'addCue' })
    await ctl.until('map cue', () => ctl.latestState()?.show.cues.some((cue) => cue.name === 'New cue') ?? false)
    const mapCue = ctl.latestState()?.show.cues.find((cue) => cue.name === 'New cue')
    assert.ok(mapCue)
    ctl.send({ type: 'updateCue', cueId: mapCue.id, name: 'Blend' })
    await ctl.until('blend name', () => ctl.latestState()?.show.cues.find((cue) => cue.id === mapCue.id)?.name === 'Blend')
    ctl.send({ type: 'addAction', cueId: mapCue.id, outputId: '', kind: 'map' })
    await ctl.until('map action', () => ctl.latestState()?.show.cues.find((cue) => cue.id === mapCue.id)?.actions.some((action) => action.kind === 'map') ?? false)
    const mapAction = ctl.latestState()?.show.cues.find((cue) => cue.id === mapCue.id)?.actions.find((action) => action.kind === 'map')
    assert.ok(mapAction)
    assert.equal(mapAction.outputId, '')
    ctl.send({ type: 'updateAction', cueId: mapCue.id, actionId: mapAction.id, patch: { surfaceId: 'VP1', sceneId: 'scene-vp' } })
    ctl.send({ type: 'addCue' })
    await ctl.until('screen cue', () => ctl.latestState()?.show.cues.some((cue) => cue.id !== mapCue.id && cue.name === 'New cue') ?? false)
    const screenCue = ctl.latestState()?.show.cues.find((cue) => cue.id !== mapCue.id && cue.name === 'New cue')
    assert.ok(screenCue)
    ctl.send({ type: 'updateCue', cueId: screenCue.id, name: 'House' })
    ctl.send({ type: 'addAction', cueId: screenCue.id, outputId: leftOut.id, kind: 'blackout' })
    ctl.send({ type: 'addAction', cueId: screenCue.id, outputId: 'stage-left', kind: 'blackout' })
    await ctl.until('house blackout', () => {
      const cue = ctl.latestState()?.show.cues.find((item) => item.id === screenCue.id)
      return !!cue && cue.actions.some((action) => action.outputId === 'stage-left' && action.kind === 'blackout') && !cue.actions.some((action) => action.outputId === leftOut.id)
    })
    ctl.send({ type: 'setStandby', cueId: mapCue.id })
    await left.until('arm slice', () => {
      const arm = [...left.messages].reverse().find((msg) => msg.type === 'arm')
      return arm?.type === 'arm' && arm.mapSlice?.surfaceId === 'VP1' && arm.mapSlice.cropOffset?.left === -1
    })
    left.mark()
    right.mark()
    ctl.send({ type: 'go', cueId: mapCue.id })
    await left.until('left fire', () => left.since('fire').length === 1)
    await right.until('right fire', () => right.since('fire').length === 1)
    const leftFire = left.since('fire')[0]
    const rightFire = right.since('fire')[0]
    assert.equal(leftFire.type, 'fire')
    assert.equal(rightFire.type, 'fire')
    assert.equal(leftFire.type === 'fire' && leftFire.mapSlice?.projectorId, 'p1')
    assert.equal(rightFire.type === 'fire' && rightFire.mapSlice?.projectorId, 'p2')
    if (leftFire.type === 'fire' && rightFire.type === 'fire') {
      near(leftFire.mapSlice?.cropOffset?.left, -1, 'p1 left')
      near(leftFire.mapSlice?.cropOffset?.right, 1 / 9, 'p1 right')
      near(leftFire.mapSlice?.cropOffset?.top, 1, 'p1 top')
      near(leftFire.mapSlice?.cropOffset?.bottom, -1, 'p1 bottom')
      near(leftFire.mapSlice?.edgeBlend?.left, 0.1, 'p1 blend')
      near(leftFire.mapSlice?.edgeBlend?.gamma, 2, 'p1 blend gamma')
      near(rightFire.mapSlice?.cropOffset?.left, -1 / 9, 'p2 left')
      near(rightFire.mapSlice?.cropOffset?.right, 1, 'p2 right')
      near(rightFire.mapSlice?.edgeBlend?.left, 0.2, 'p2 blend')
      near(rightFire.mapSlice?.edgeBlend?.gamma, 1.5, 'p2 blend gamma')
      assert.equal(leftFire.mapSlice?.greyscaleMask, true)
      assert.equal(leftFire.mapSlice?.transition?.type, 'fade')
      assert.equal(leftFire.mapSlice?.transition?.duration, 0.5)
      assert.equal((leftFire.mapSlice?.layers[0] as { src?: string } | undefined)?.src, 'wide')
      const houseCorners = (leftFire.mapSlice?.layers[0] as { corners?: { topLeft?: { x: number } } } | undefined)?.corners
      near(houseCorners?.topLeft?.x, -0.9, 'surfaceGeo corners')
    }
    await ctl.until('map look', () => ctl.latestState()?.live.looks[leftOut.id]?.map?.sceneId === 'scene-vp')
    const standby = ctl.latestState()?.live.standbyCueId
    const looks = JSON.stringify(ctl.latestState()?.live.looks)
    const previewDoc = JSON.parse(await readFile(mapPath, 'utf8')) as typeof map
    previewDoc.virtualProjectors.VP1.groups[0].layers = [{ id: 'layer-vp', src: 'preview-layer' }]
    left.mark()
    right.mark()
    ctl.send({ type: 'saveMap', map: previewDoc, preview: true })
    await left.until('preview', () => left.since('preview').some((msg) => msg.type === 'preview' && (msg.mapSlice.layers[0] as { src?: string }).src === 'preview-layer'))
    await right.until('preview right', () => right.since('preview').length === 1)
    assert.equal(left.since('fire').length, 0)
    assert.equal(ctl.latestState()?.live.standbyCueId, standby)
    assert.equal(JSON.stringify(ctl.latestState()?.live.looks), looks)
    left.mark()
    right.mark()
    ctl.send({ type: 'saveMap', map: previewDoc, preview: false })
    await left.until('audition off', () => left.since('sync').some((msg) => msg.type === 'sync' && (msg.mapSlice?.layers[0] as { src?: string } | undefined)?.src === 'preview-layer'))
    assert.equal(ctl.latestState()?.live.standbyCueId, standby)
    assert.equal(JSON.stringify(ctl.latestState()?.live.looks), looks)
    const late = new Peer(server.port)
    peers.push(late)
    await late.open()
    late.send({ type: 'hello', role: 'output', outputId: leftOut.id, projectId })
    await late.until('resync', () => late.messages.some((msg) => msg.type === 'sync' && msg.look?.map?.sceneId === 'scene-vp' && (msg.mapSlice?.layers[0] as { src?: string } | undefined)?.src === 'preview-layer'))

    ctl.send({ type: 'setStandby', cueId: mapCue.id })
    ctl.send({ type: 'updateAction', cueId: mapCue.id, actionId: mapAction.id, patch: { surfaceId: 'p1', sceneId: 'scene-a' } })
    await ctl.until('physical action', () => ctl.latestState()?.show.cues.find((cue) => cue.id === mapCue.id)?.actions[0]?.surfaceId === 'p1')
    left.mark()
    right.mark()
    ctl.send({ type: 'go', cueId: mapCue.id })
    await left.until('physical fire', () => left.since('fire').length === 1)
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.equal(right.since('fire').length, 0)
    const physical = left.since('fire')[0]
    assert.equal(physical.type === 'fire' && physical.mapSlice?.projectorId, 'p1')
    assert.equal(physical.type === 'fire' && physical.mapSlice?.cropOffset, undefined)
    assert.equal(physical.type === 'fire' && (physical.mapSlice?.layers[0] as { src?: string } | undefined)?.src, 'grid')

    ctl.send({
      type: 'updateAction',
      cueId: mapCue.id,
      actionId: mapAction.id,
      patch: { surfaceId: 'p1', sceneId: null, src: '/media/dot.png', fileName: 'dot.png' },
    })
    await ctl.until(
      'map library media',
      () => {
        const action = ctl.latestState()?.show.cues.find((cue) => cue.id === mapCue.id)?.actions[0]
        return !!action?.src?.endsWith('/dot.png') && !action.sceneId
      },
    )
    const mediaSrc = ctl.latestState()?.show.cues.find((cue) => cue.id === mapCue.id)?.actions[0]?.src
    assert.ok(mediaSrc)
    left.mark()
    ctl.send({ type: 'setStandby', cueId: mapCue.id })
    ctl.send({ type: 'go', cueId: mapCue.id })
    await left.until('media fire', () => left.since('fire').length === 1)
    const mediaFire = left.since('fire')[0]
    assert.equal(mediaFire.type === 'fire' && (mediaFire.mapSlice?.layers[0] as { src?: string } | undefined)?.src, mediaSrc)
    assert.equal(mediaFire.type === 'fire' && mediaFire.mapSlice?.sceneId, '')
    assert.equal(ctl.latestState()?.live.looks[leftOut.id]?.map?.src, mediaSrc)
    assert.equal(ctl.latestState()?.live.looks[leftOut.id]?.map?.sceneId, undefined)

    ctl.send({ type: 'setLocked', locked: true })
    await ctl.until('locked', () => ctl.latestState()?.show.locked === true)
    const beforeLock = await readFile(mapPath, 'utf8')
    ctl.mark()
    ctl.send({
      type: 'saveMap',
      map: { assets: [], projectors: { p9: { name: 'Nope', resolution: { w: 10, h: 10 }, groups: [] } }, virtualProjectors: {} },
      preview: false,
    })
    await ctl.until('rejected', () => ctl.since('rejected').some((msg) => msg.type === 'rejected'))
    assert.equal(await readFile(mapPath, 'utf8'), beforeLock)
    assert.equal(ctl.latestState()?.show.outputs.some((output) => output.name === 'Nope'), false)
    assert.equal(ctl.latestState()?.live.looks[leftOut.id]?.map?.surfaceId, 'p1')
    left.mark()
    ctl.send({ type: 'panic' })
    await ctl.until('panic look', () => ctl.latestState()?.live.looks[leftOut.id] == null)
    await left.until('panic message', () => left.since('panic').length === 1)
    ctl.send({ type: 'setStandby', cueId: screenCue.id })
    await ctl.until('house standby', () => ctl.latestState()?.live.standbyCueId === screenCue.id)
    screen.mark()
    ctl.send({ type: 'go', cueId: screenCue.id })
    await screen.until('screen fire', () => screen.since('fire').some((msg) => msg.type === 'fire' && msg.actions.some((action) => action.kind === 'blackout' && action.outputId === 'stage-left')))
    console.log('map fan-out, preview, lock, and panic ok')
  } finally {
    for (const peer of peers) peer.close()
    if (server) await server.close()
    await rm(dir, { recursive: true, force: true })
  }
}

async function checkPasswordProtection(): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'synclab-password-'))
  let server: RunningServer | null = null
  const peers: Peer[] = []
  try {
    server = await startServer({ port: 0, host: '127.0.0.1', dataDir: dir, oscListen: 0 })
    const ctl = new Peer(server.port)
    peers.push(ctl)
    await ctl.open()
    ctl.send({ type: 'hello', role: 'controller', name: 'Ada', clientId: 'pw-client' })
    await ctl.until('joined', () => !!ctl.latestState()?.live.activeProjectId)
    const projectId = ctl.latestState()?.live.activeProjectId
    assert.ok(projectId)

    const setRes = await fetch(`http://127.0.0.1:${server.port}/api/projects/${projectId}/password`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-synclab-client': 'pw-client' },
      body: JSON.stringify({ password: 'show-secret' }),
    })
    const setBody = (await setRes.json()) as { token?: string; error?: string }
    assert.equal(setRes.status, 200, setBody.error || 'set password')
    assert.ok(setBody.token)
    const tokenA = setBody.token

    const deniedOpen = await fetch(`http://127.0.0.1:${server.port}/api/projects/${projectId}/open`, {
      method: 'POST',
      headers: { 'x-synclab-client': 'pw-client' },
    })
    assert.equal(deniedOpen.status, 401)

    const wrong = await fetch(`http://127.0.0.1:${server.port}/api/projects/${projectId}/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'nope' }),
    })
    assert.equal(wrong.status, 401)

    const unlocked = await fetch(`http://127.0.0.1:${server.port}/api/projects/${projectId}/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'show-secret' }),
    })
    const unlockBody = (await unlocked.json()) as { token?: string }
    assert.equal(unlocked.status, 200)
    assert.ok(unlockBody.token)
    const tokenB = unlockBody.token

    const deniedExport = await fetch(`http://127.0.0.1:${server.port}/api/projects/${projectId}/export`)
    assert.equal(deniedExport.status, 401)

    const okExport = await fetch(`http://127.0.0.1:${server.port}/api/projects/${projectId}/export`, {
      headers: { 'x-synclab-unlock': tokenB },
    })
    assert.equal(okExport.status, 200)

    const stranger = new Peer(server.port)
    peers.push(stranger)
    await stranger.open()
    stranger.send({ type: 'hello', role: 'controller', name: 'Eve', clientId: 'eve-client', projectId })
    await stranger.until('auth gate', () => stranger.messages.some((msg) => msg.type === 'authRequired' && msg.projectId === projectId))
    assert.equal(stranger.latestState(), undefined)

    stranger.send({
      type: 'hello',
      role: 'controller',
      name: 'Eve',
      clientId: 'eve-client',
      projectId,
      unlockToken: tokenB,
    })
    await stranger.until('unlocked join', () => stranger.latestState()?.live.activeProjectId === projectId)

    const other = await fetch(`http://127.0.0.1:${server.port}/api/projects`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-synclab-client': 'eve-client',
        'x-synclab-unlock': tokenB,
      },
      body: JSON.stringify({ name: 'Open Side' }),
    })
    assert.equal(other.status, 200)
    await stranger.until('side project', () => stranger.latestState()?.show.name === 'Open Side')
    const sideId = stranger.latestState()?.live.activeProjectId
    assert.ok(sideId && sideId !== projectId)

    const setSide = await fetch(`http://127.0.0.1:${server.port}/api/projects/${sideId}/password`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-synclab-client': 'eve-client' },
      body: JSON.stringify({ password: 'side-secret' }),
    })
    assert.equal(setSide.status, 200)
    const sideDenied = await fetch(`http://127.0.0.1:${server.port}/api/projects/${sideId}/export`, {
      headers: { 'x-synclab-unlock': tokenB },
    })
    assert.equal(sideDenied.status, 401, 'unlock token for project A must not unlock project B')

    const clear = await fetch(`http://127.0.0.1:${server.port}/api/projects/${projectId}/password`, {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        'x-synclab-client': 'pw-client',
        'x-synclab-unlock': tokenB,
      },
      body: '{}',
    })
    assert.equal(clear.status, 200)

    const openAgain = await fetch(`http://127.0.0.1:${server.port}/api/projects/${projectId}/open`, {
      method: 'POST',
      headers: { 'x-synclab-client': 'pw-client' },
    })
    assert.equal(openAgain.status, 200)
    assert.ok(tokenA)
    console.log('project password protection ok')
  } finally {
    for (const peer of peers) peer.close()
    if (server) await server.close()
    await rm(dir, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  checkLookFolding()
  checkPackets()
  checkCueList()
  await checkArchive()
  await checkProjects()
  await checkMap()
  await checkPasswordProtection()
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

    ctl.send({ type: 'hello', role: 'controller', name: 'Ada', clientId: 'ada-client' })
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

    await left.until('bars armed message', () => left.messages.some((msg) => msg.type === 'arm' && msg.actions.some((action) => action.src?.endsWith('/bars.svg'))))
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
    const catalog = JSON.parse(await readFile(path.join(dir, 'projects.json'), 'utf8')) as { activeId: string }
    const saved = JSON.parse(await readFile(path.join(dir, 'projects', catalog.activeId, 'show.json'), 'utf8')) as {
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
      rejoined.messages.some((msg) => msg.type === 'sync' && msg.look?.visual?.src?.endsWith('/bars.svg')),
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
    const uploaded = await fetch(`http://127.0.0.1:${server.port}/api/media`, {
      method: 'POST',
      headers: { 'x-synclab-client': 'ada-client' },
      body: form,
    })
    const payload = (await uploaded.json()) as { url: string; fileName: string; id?: string }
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
    await left.until('upload armed', () => left.messages.some((msg) => msg.type === 'arm' && msg.actions.some((action) => action.src?.endsWith(`/${payload.url.split('/').pop()}`))))
    await ctl.until('library has upload', () => (ctl.latestState()?.show.library.length ?? 0) > 0)
    const libraryId = payload.id ?? ctl.latestState()?.show.library.find((item) => item.fileName === 'dot.png')?.id
    assert.ok(libraryId)
    const renamed = await fetch(`http://127.0.0.1:${server.port}/api/media/${encodeURIComponent(libraryId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-synclab-client': 'ada-client' },
      body: JSON.stringify({ fileName: 'Spot.png' }),
    })
    const renameBody = (await renamed.json()) as { fileName?: string; url?: string; error?: string }
    assert.equal(renamed.status, 200, renameBody.error ?? '')
    assert.equal(renameBody.fileName, 'Spot.png')
    await ctl.until('library renamed', () => {
      const state = ctl.latestState()
      const asset = state?.show.library.find((item) => item.id === libraryId)
      const action = state?.show.cues.find((cue) => cue.id === 'cue-next')?.actions.find((item) => item.id === actionId)
      return asset?.fileName === 'Spot.png' && !!asset.src && action?.fileName === 'Spot.png' && action.src === asset.src
    })
    for (const peer of [left, right]) peer.mark()
    ctl.send({ type: 'go', cueId: 'cue-next' })
    await ctl.until('advanced past next', () => ctl.latestState()?.live.standbyCueId === null)
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(left.since('fire').length, 1)
    assert.equal(right.since('fire').length, 0)
    console.log('upload, rename, arm, and single-output GO ok')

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

    const playSource = await addCueId()
    const playNext = await addCueId()
    const playOther = await addCueId()
    ctl.send({ type: 'addAction', cueId: playSource, outputId: 'stage-left', kind: 'blackout' })
    ctl.send({ type: 'addAction', cueId: playOther, outputId: 'stage-right', kind: 'blackout' })
    ctl.send({ type: 'updateCue', cueId: playSource, continue: 'auto', autoAfterMs: 700 })
    await ctl.until('play chain stored', () => {
      const cue = ctl.latestState()?.show.cues.find((item) => item.id === playSource)
      return cue?.continue === 'auto' && (cue.actions.length ?? 0) > 0
    })
    ctl.send({ type: 'setStandby', cueId: playSource })
    await ctl.until('play source standby', () => ctl.latestState()?.live.standbyCueId === playSource && ctl.latestState()?.live.pendingAuto === null)
    left.mark()
    right.mark()
    ctl.send({ type: 'go', cueId: playSource })
    await ctl.until(
      'auto next is waiting',
      () => ctl.latestState()?.live.standbyCueId === playNext && ctl.latestState()?.live.pendingAuto?.cueId === playNext,
    )
    const heldGoAt = ctl.latestState()?.live.pendingAuto?.goAt
    ctl.send({ type: 'playCue', cueId: playOther })
    await right.until('played other cue', () => right.since('fire').some((msg) => msg.type === 'fire' && msg.cueId === playOther))
    assert.equal(ctl.latestState()?.live.standbyCueId, playNext, 'play leaves standby')
    assert.equal(ctl.latestState()?.live.pendingAuto?.cueId, playNext, 'play leaves auto next')
    assert.equal(ctl.latestState()?.live.pendingAuto?.goAt, heldGoAt)
    assert.equal(right.since('fire').filter((msg) => msg.type === 'fire' && msg.cueId === playOther).length, 1)
    await ctl.until(
      'auto next still fired',
      () => ctl.latestState()?.live.standbyCueId === playOther && ctl.latestState()?.live.pendingAuto === null,
    )
    assert.equal(right.since('fire').filter((msg) => msg.type === 'fire' && msg.cueId === playOther).length, 1, 'auto next does not replay the played cue')
    console.log('play cue holds standby and auto next')

    ctl.send({ type: 'setStandby', cueId: playSource })
    await ctl.until('play source standby again', () => ctl.latestState()?.live.standbyCueId === playSource && ctl.latestState()?.live.pendingAuto === null)
    left.mark()
    ctl.send({ type: 'go', cueId: playSource })
    await ctl.until('following cue is queued', () => ctl.latestState()?.live.pendingAuto?.cueId === playNext && ctl.latestState()?.live.standbyCueId === playNext)
    ctl.send({ type: 'playCue', cueId: playSource })
    await ctl.until(
      'play stops the following cue',
      () => ctl.latestState()?.live.pendingAuto === null && ctl.latestState()?.live.standbyCueId === playNext,
    )
    await new Promise((resolve) => setTimeout(resolve, 900))
    assert.equal(ctl.latestState()?.live.standbyCueId, playNext, 'play leaves standby on the following cue')
    assert.equal(ctl.latestState()?.live.pendingAuto, null, 'play does not let the following cue run')
    assert.equal(left.since('fire').filter((msg) => msg.type === 'fire' && msg.cueId === playNext).length, 0)
    console.log('play does not run the following cue')

    const hold = await addCueId()
    const holdNext = await addCueId()
    ctl.send({ type: 'addAction', cueId: hold, outputId: 'stage-left', kind: 'title' })
    ctl.send({ type: 'updateCue', cueId: hold, continue: 'auto', autoAfterMs: 800 })
    await ctl.until('stop cue stored', () => {
      const cue = ctl.latestState()?.show.cues.find((item) => item.id === hold)
      return cue?.continue === 'auto' && cue.actions.some((action) => action.kind === 'title')
    })
    ctl.send({ type: 'setStandby', cueId: hold })
    await ctl.until('stop cue standby', () => ctl.latestState()?.live.standbyCueId === hold && ctl.latestState()?.live.pendingAuto === null)
    left.mark()
    right.mark()
    ctl.send({ type: 'go', cueId: hold })
    await ctl.until(
      'stop cue is playing',
      () =>
        ctl.latestState()?.live.looks['stage-left']?.cueId === hold &&
        ctl.latestState()?.live.standbyCueId === holdNext &&
        ctl.latestState()?.live.pendingAuto?.cueId === holdNext,
    )
    ctl.send({ type: 'stopCue', cueId: hold })
    await ctl.until(
      'stop cleared the cue',
      () => ctl.latestState()?.live.looks['stage-left'] == null && ctl.latestState()?.live.pendingAuto === null && ctl.latestState()?.live.standbyCueId === holdNext,
    )
    await left.until('screen stopped', () => left.since('panic').length === 1)
    await new Promise((resolve) => setTimeout(resolve, 1000))
    assert.equal(right.since('panic').length, 0, 'stop leaves other outputs alone')
    assert.equal(ctl.latestState()?.live.standbyCueId, holdNext, 'stop leaves standby')
    assert.equal(ctl.latestState()?.live.pendingAuto, null, 'stop does not let the following cue run')
    console.log('stop playing cue ok')

    const bed = await addCueId()
    const sting = await addCueId()
    const both = await addCueId()
    ctl.send({ type: 'addAction', cueId: bed, outputId: 'stage-left', kind: 'title' })
    ctl.send({ type: 'addAction', cueId: sting, outputId: 'stage-right', kind: 'title' })
    ctl.send({ type: 'addAction', cueId: both, outputId: 'main-audio', kind: 'blackout' })
    ctl.send({ type: 'addAction', cueId: both, outputId: '', kind: 'playCue' })
    ctl.send({ type: 'addAction', cueId: both, outputId: '', kind: 'stopCue' })
    ctl.send({ type: 'updateCue', cueId: sting, continue: 'auto', autoAfterMs: 5000 })
    await ctl.until('cue controls stored', () => {
      const cue = ctl.latestState()?.show.cues.find((item) => item.id === both)
      const actions = cue?.actions ?? []
      return (
        actions.some((action) => action.kind === 'playCue') &&
        actions.some((action) => action.kind === 'stopCue') &&
        actions.some((action) => action.kind === 'blackout') &&
        ctl.latestState()?.show.cues.find((item) => item.id === sting)?.continue === 'auto'
      )
    })
    const playAction = ctl.latestState()?.show.cues.find((item) => item.id === both)?.actions.find((action) => action.kind === 'playCue')
    const stopAction = ctl.latestState()?.show.cues.find((item) => item.id === both)?.actions.find((action) => action.kind === 'stopCue')
    if (!playAction || !stopAction) throw new Error('missing cue control')
    ctl.send({ type: 'updateAction', cueId: both, actionId: playAction.id, patch: { targetCueId: sting } })
    ctl.send({ type: 'updateAction', cueId: both, actionId: stopAction.id, patch: { targetCueId: bed } })
    await ctl.until('targets stored', () => {
      const actions = ctl.latestState()?.show.cues.find((item) => item.id === both)?.actions ?? []
      return actions.find((action) => action.kind === 'playCue')?.targetCueId === sting && actions.find((action) => action.kind === 'stopCue')?.targetCueId === bed
    })
    ctl.send({ type: 'setStandby', cueId: bed })
    await ctl.until('bed standby', () => ctl.latestState()?.live.standbyCueId === bed && ctl.latestState()?.live.pendingAuto === null)
    ctl.send({ type: 'go', cueId: bed })
    await ctl.until('bed is up', () => ctl.latestState()?.live.looks['stage-left']?.cueId === bed)
    ctl.send({ type: 'setStandby', cueId: both })
    await ctl.until('both standby', () => ctl.latestState()?.live.standbyCueId === both && ctl.latestState()?.live.pendingAuto === null)
    left.mark()
    right.mark()
    audio.mark()
    ctl.send({ type: 'go', cueId: both })
    await ctl.until(
      'sting played and bed stopped',
      () => ctl.latestState()?.live.looks['stage-right']?.cueId === sting && ctl.latestState()?.live.looks['stage-left'] == null,
    )
    const rightFires = right.since('fire').filter((msg) => msg.type === 'fire')
    const audioFires = audio.since('fire').filter((msg) => msg.type === 'fire')
    assert.equal(rightFires.length, 1)
    assert.equal(audioFires.length, 1)
    assert.equal(rightFires[0]?.type === 'fire' ? rightFires[0].cueId : '', sting)
    assert.equal(audioFires[0]?.type === 'fire' ? audioFires[0].cueId : '', both)
    assert.equal(audioFires[0]?.type === 'fire' ? audioFires[0].actions.some((action) => action.kind === 'playCue' || action.kind === 'stopCue') : true, false)
    const rightGo = rightFires[0]?.type === 'fire' ? rightFires[0].goAt : 0
    const audioGo = audioFires[0]?.type === 'fire' ? audioFires[0].goAt : 1
    assert.equal(rightGo, audioGo, 'the other cue starts at the same time')
    await left.until('stopped bed', () => left.since('panic').length === 1)
    assert.equal(ctl.latestState()?.live.standbyCueId === sting, false, 'playing another cue does not move standby onto it')
    assert.equal(ctl.latestState()?.live.pendingAuto, null, 'the played cue does not run its auto follow')
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.equal(ctl.latestState()?.live.pendingAuto, null)
    assert.equal(right.since('fire').filter((msg) => msg.type === 'fire').length, 1, 'the played cue does not fire again')
    console.log('play and stop cue actions ok')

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
      ctl.send({ type: 'addOutput', name: 'Spare', kind: 'osc' })
      await ctl.until('spare output', () => !!ctl.latestState()?.show.outputs.some((output) => output.name === 'Spare'))
      const spare = ctl.latestState()?.show.outputs.find((output) => output.name === 'Spare')
      if (!spare) throw new Error('missing spare')
      ctl.send({ type: 'removeOutput', outputId: spare.id })
      await ctl.until('spare removed', () => !ctl.latestState()?.show.outputs.some((output) => output.id === spare.id))
      ctl.send({ type: 'updateOutput', outputId: lights.id, host: '127.0.0.1', port: udp.port })
      await ctl.until('osc destination', () => ctl.latestState()?.show.outputs.find((output) => output.id === lights.id)?.port === udp.port)
      const oscCue = await addCueId()
      ctl.send({ type: 'addAction', cueId: oscCue, outputId: lights.id, kind: 'image' })
      await new Promise((resolve) => setTimeout(resolve, 80))
      assert.equal(ctl.latestState()?.show.cues.find((cue) => cue.id === oscCue)?.actions.length ?? 0, 0, 'screen media cannot target an OSC output')
      ctl.send({ type: 'addAction', cueId: oscCue, outputId: lights.id, kind: 'osc' })
      await ctl.until('osc action', () => (ctl.latestState()?.show.cues.find((cue) => cue.id === oscCue)?.actions.length ?? 0) === 1)
      ctl.mark()
      ctl.send({ type: 'removeOutput', outputId: lights.id })
      await ctl.until('used output rejected', () => ctl.since('rejected').length === 1)
      const refused = ctl.since('rejected')[0]
      assert.equal(refused?.type === 'rejected' ? refused.reason : '', 'That output is still used in a cue')
      assert.ok(ctl.latestState()?.show.outputs.some((output) => output.id === lights.id))
      assert.equal(ctl.latestState()?.show.cues.find((cue) => cue.id === oscCue)?.actions.length, 1)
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

      ctl.send({
        type: 'updateOscEmergency',
        oscPanic: [{ address: '/house/panic', args: [{ type: 'i', value: 1 }] }, { address: '/blackout' }],
        oscHardStop: [{ address: '/house/stop' }],
      })
      await ctl.until(
        'osc emergency saved',
        () =>
          (ctl.latestState()?.show.oscPanic?.length ?? 0) === 2 &&
          (ctl.latestState()?.show.oscHardStop?.length ?? 0) === 1,
      )
      const panicA = udp.next()
      const panicB = udp.next()
      ctl.send({ type: 'panic' })
      const panicPackets = [await panicA, await panicB].map((buf) => buf.toString('hex')).sort()
      assert.deepEqual(
        panicPackets,
        [
          encodeOsc('/blackout', []).toString('hex'),
          encodeOsc('/house/panic', [{ type: 'i', value: 1 }]).toString('hex'),
        ].sort(),
      )
      await ctl.until('panic sent label', () => ctl.latestState()?.live.sent?.[lights.id] === '/house/panic 1 · /blackout')
      console.log('panic OSC fans out to OSC outputs')

      ctl.send({ type: 'updateAction', cueId: 'cue-bars', actionId: 'act-bars-l', patch: { fadeOutMs: 250 } })
      ctl.send({ type: 'setStandby', cueId: 'cue-bars' })
      await ctl.until('bars standby for hard stop', () => ctl.latestState()?.live.standbyCueId === 'cue-bars')
      replyReady(left, 'stage-left')
      left.mark()
      ctl.send({ type: 'go', cueId: 'cue-bars' })
      await left.until('bars up for hard stop', () => left.since('fire').some((msg) => msg.type === 'fire' && msg.cueId === 'cue-bars'))
      const stopPacket = udp.next()
      ctl.send({ type: 'fadeStop' })
      await ctl.until('fade started', () => (ctl.latestState()?.live.fadingUntil ?? 0) > Date.now())
      ctl.send({ type: 'fadeStop' })
      assert.equal((await stopPacket).toString('hex'), encodeOsc('/house/stop', []).toString('hex'))
      await ctl.until('hard stop sent label', () => ctl.latestState()?.live.sent?.[lights.id] === '/house/stop')
      console.log('hard stop OSC fans out on Esc cut')

      ctl.send({ type: 'updateOscEmergency', oscPanic: [], oscHardStop: [] })
      await ctl.until('osc emergency cleared', () => !ctl.latestState()?.show.oscPanic && !ctl.latestState()?.show.oscHardStop)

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

    const dmxUdp = await listenUdp()
    try {
      ctl.send({ type: 'addOutput', name: 'Rig', kind: 'dmx' })
      await ctl.until('dmx output', () => !!ctl.latestState()?.show.outputs.some((output) => output.name === 'Rig'))
      const rig = ctl.latestState()?.show.outputs.find((output) => output.name === 'Rig')
      if (!rig) throw new Error('missing rig')
      assert.equal(rig.dmxProtocol ?? 'e131', 'e131')
      assert.equal(rig.port, 5568)
      ctl.send({ type: 'addAction', cueId: 'cue-next', outputId: rig.id, kind: 'image' })
      await new Promise((resolve) => setTimeout(resolve, 80))
      assert.equal(
        ctl.latestState()?.show.cues.find((cue) => cue.id === 'cue-next')?.actions.some((action) => action.outputId === rig.id) ?? false,
        false,
        'screen media cannot target a DMX output',
      )
      const dmxCue = await addCueId()
      ctl.send({ type: 'addAction', cueId: dmxCue, outputId: rig.id, kind: 'dmx' })
      await ctl.until('dmx action', () => (ctl.latestState()?.show.cues.find((cue) => cue.id === dmxCue)?.actions.length ?? 0) === 1)
      const dmxActionId = ctl.latestState()?.show.cues.find((cue) => cue.id === dmxCue)?.actions[0]?.id
      if (!dmxActionId) throw new Error('missing dmx action')
      ctl.send({
        type: 'updateOutput',
        outputId: rig.id,
        dmxProtocol: 'artnet',
        dmxUniverse: 7,
        host: '127.0.0.1',
        port: dmxUdp.port,
      })
      await ctl.until(
        'artnet destination',
        () => {
          const output = ctl.latestState()?.show.outputs.find((item) => item.id === rig.id)
          return output?.dmxProtocol === 'artnet' && output.port === dmxUdp.port && output.dmxUniverse === 7 && output.host === '127.0.0.1'
        },
      )
      ctl.send({ type: 'setStandby', cueId: dmxCue })
      await ctl.until(
        'dmx armed',
        () => ctl.latestState()?.live.standbyCueId === dmxCue && armOf(ctl, rig.id) === 'armed',
      )
      let seen = 0
      const countPacket = () => {
        seen += 1
      }
      dmxUdp.socket.on('message', countPacket)
      ctl.send({ type: 'go', cueId: dmxCue })
      ctl.send({ type: 'panic' })
      await new Promise((resolve) => setTimeout(resolve, 400))
      dmxUdp.socket.off('message', countPacket)
      assert.equal(seen, 0, 'panic cancels DMX that has not reached goAt')
      assert.equal(ctl.latestState()?.live.sent?.[rig.id] ?? null, null)
      ctl.send({
        type: 'updateAction',
        cueId: dmxCue,
        actionId: dmxActionId,
        patch: {
          dmxSlots: [
            { channel: 1, value: 255 },
            { channel: 4, value: 10 },
          ],
          durationMs: 0,
        },
      })
      await ctl.until('dmx slots', () => ctl.latestState()?.show.cues.find((cue) => cue.id === dmxCue)?.actions[0]?.dmxSlots?.[1]?.value === 10)
      ctl.send({ type: 'setStandby', cueId: dmxCue })
      await ctl.until('dmx standby', () => ctl.latestState()?.live.standbyCueId === dmxCue && ctl.latestState()?.live.pendingAuto === null)
      left.mark()
      const snapWait = dmxUdp.next()
      ctl.send({ type: 'go', cueId: dmxCue })
      const snap = readArtDmx(await snapWait)
      assert.equal(snap?.universe, 7)
      assert.equal(snap?.slots[0], 255)
      assert.equal(snap?.slots[3], 10)
      assert.equal(snap?.slots[1], 0)
      await new Promise((resolve) => setTimeout(resolve, 50))
      assert.equal(left.since('fire').length, 0, 'a DMX cue does not fire screens')
      assert.equal(ctl.latestState()?.live.sent?.[rig.id], '1@255 4@10')
      const holdCue = await addCueId()
      ctl.send({ type: 'addAction', cueId: holdCue, outputId: rig.id, kind: 'dmx' })
      await ctl.until('hold action', () => (ctl.latestState()?.show.cues.find((cue) => cue.id === holdCue)?.actions.length ?? 0) === 1)
      const holdActionId = ctl.latestState()?.show.cues.find((cue) => cue.id === holdCue)?.actions[0]?.id
      if (!holdActionId) throw new Error('missing hold action')
      ctl.send({
        type: 'updateAction',
        cueId: holdCue,
        actionId: holdActionId,
        patch: { dmxSlots: [{ channel: 4, value: 0 }], durationMs: 0 },
      })
      await ctl.until('hold slot', () => ctl.latestState()?.show.cues.find((cue) => cue.id === holdCue)?.actions[0]?.dmxSlots?.[0]?.value === 0)
      ctl.send({ type: 'setStandby', cueId: holdCue })
      await ctl.until('hold standby', () => ctl.latestState()?.live.standbyCueId === holdCue)
      const holdWait = dmxUdp.next()
      ctl.send({ type: 'go', cueId: holdCue })
      let held = readArtDmx(await holdWait)
      for (let i = 0; i < 5 && held && !(held.slots[0] === 255 && held.slots[3] === 0); i += 1) held = readArtDmx(await dmxUdp.next())
      assert.equal(held?.slots[0], 255, 'channels the cue does not mention stay')
      assert.equal(held?.slots[3], 0)
      ctl.send({ type: 'panic' })
      let black = readArtDmx(await dmxUdp.next())
      for (let i = 0; i < 5 && black && black.slots.some((level) => level !== 0); i += 1) black = readArtDmx(await dmxUdp.next())
      assert.ok(black && black.slots.every((level) => level === 0), 'panic zeros the universe')
      await ctl.until('dmx blackout label', () => ctl.latestState()?.live.sent?.[rig.id] === 'Blackout')
      const fadeCue = await addCueId()
      ctl.send({ type: 'addAction', cueId: fadeCue, outputId: rig.id, kind: 'dmx' })
      await ctl.until('fade action', () => (ctl.latestState()?.show.cues.find((cue) => cue.id === fadeCue)?.actions.length ?? 0) === 1)
      const fadeActionId = ctl.latestState()?.show.cues.find((cue) => cue.id === fadeCue)?.actions[0]?.id
      if (!fadeActionId) throw new Error('missing fade action')
      ctl.send({
        type: 'updateAction',
        cueId: fadeCue,
        actionId: fadeActionId,
        patch: { dmxSlots: [{ channel: 1, value: 255 }], durationMs: 300 },
      })
      await ctl.until('fade slot', () => ctl.latestState()?.show.cues.find((cue) => cue.id === fadeCue)?.actions[0]?.durationMs === 300)
      ctl.send({ type: 'setStandby', cueId: fadeCue })
      await ctl.until('fade standby', () => ctl.latestState()?.live.standbyCueId === fadeCue && ctl.latestState()?.live.pendingAuto === null)
      ctl.send({ type: 'go', cueId: fadeCue })
      let sawStart = false
      let sawMid = false
      let finalLevel = -1
      for (let i = 0; i < 40; i += 1) {
        const frame = readArtDmx(await dmxUdp.next())
        const level = frame?.slots[0]
        if (level === undefined || frame?.slots[3] !== 0) continue
        if (!sawStart) {
          if (level === 0) sawStart = true
          continue
        }
        if (level > 0 && level < 255) sawMid = true
        if (level === 255) {
          finalLevel = 255
          break
        }
      }
      assert.equal(finalLevel, 255)
      assert.ok(sawMid, 'a DMX fade sends intermediate levels')
      ctl.send({
        type: 'updateOutput',
        outputId: rig.id,
        dmxProtocol: 'e131',
        dmxUniverse: 7,
        dmxPriority: 150,
        host: '127.0.0.1',
        port: dmxUdp.port,
      })
      await ctl.until('e131 destination', () => ctl.latestState()?.show.outputs.find((output) => output.id === rig.id)?.dmxProtocol === 'e131')
      ctl.send({ type: 'setStandby', cueId: dmxCue })
      await ctl.until('e131 standby', () => ctl.latestState()?.live.standbyCueId === dmxCue && ctl.latestState()?.live.pendingAuto === null)
      ctl.send({ type: 'go', cueId: dmxCue })
      let sacn: ReturnType<typeof readE131> = null
      for (let i = 0; i < 20 && !sacn; i += 1) sacn = readE131(await dmxUdp.next())
      assert.ok(sacn, 'E1.31 packet arrived')
      assert.equal(sacn?.universe, 7)
      assert.equal(sacn?.priority, 150)
      assert.equal(sacn?.terminated, false)
      assert.equal(sacn?.slots[0], 255)
      assert.equal(sacn?.slots[3], 10)
      console.log('dmx output ok')
    } finally {
      dmxUdp.socket.close()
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

    ctl.send({ type: 'setStandby', cueId: followCue })
    await ctl.until('follow standby again', () => ctl.latestState()?.live.standbyCueId === followCue && ctl.latestState()?.live.pendingAuto === null)
    ctl.send({ type: 'go', cueId: followCue })
    await ctl.until(
      'follow armed again',
      () => ctl.latestState()?.live.pendingAuto?.followCueId === followCue && ctl.latestState()?.live.standbyCueId === afterCue,
    )
    ctl.send({ type: 'playCue', cueId: followCue })
    await ctl.until('play drops after this cue', () => ctl.latestState()?.live.pendingAuto === null && ctl.latestState()?.live.standbyCueId === afterCue)
    left.send({ type: 'ended', cueId: followCue, actionId: followActionId })
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.equal(ctl.latestState()?.live.standbyCueId, afterCue, 'play does not run After this cue')
    assert.equal(ctl.latestState()?.live.pendingAuto, null)
    console.log('play ignores after this cue')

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

    ctl.send({ type: 'setStandby', cueId: 'cue-blackout' })
    await ctl.until(
      'group sequences idle',
      () => ctl.latestState()?.live.standbyCueId === 'cue-blackout' && ctl.latestState()?.live.pendingAuto === null && (ctl.latestState()?.live.groupRuns.length ?? 1) === 0,
    )

    async function groupPair(outputId: string, mode: 'auto' | 'manual' | 'follow', autoAfterMs = 400) {
      const firstId = await addCueId()
      const secondId = await addCueId()
      ctl.send({ type: 'addAction', cueId: firstId, outputId, kind: mode === 'follow' ? 'video' : 'blackout' })
      ctl.send({ type: 'addAction', cueId: secondId, outputId, kind: 'blackout' })
      await ctl.until(`group pair actions ${firstId}`, () => {
        const cues = ctl.latestState()?.show.cues ?? []
        return (cues.find((cue) => cue.id === firstId)?.actions.length ?? 0) > 0 && (cues.find((cue) => cue.id === secondId)?.actions.length ?? 0) > 0
      })
      const actionId = ctl.latestState()?.show.cues.find((cue) => cue.id === firstId)?.actions[0]?.id
      if (!actionId) throw new Error('missing group action')
      if (mode === 'follow') {
        ctl.send({ type: 'updateAction', cueId: firstId, actionId, patch: { src: '/media/bars.svg', fileName: 'bars.svg' } })
        ctl.send({ type: 'updateCue', cueId: firstId, continue: 'follow' })
        await ctl.until(`follow pair ${firstId}`, () => {
          const cue = ctl.latestState()?.show.cues.find((item) => item.id === firstId)
          return cue?.continue === 'follow' && !!cue.actions[0]?.src
        })
      } else if (mode === 'auto') {
        ctl.send({ type: 'updateCue', cueId: firstId, continue: 'auto', autoAfterMs })
        await ctl.until(`auto pair ${firstId}`, () => ctl.latestState()?.show.cues.find((cue) => cue.id === firstId)?.continue === 'auto')
      }
      ctl.send({ type: 'groupCues', cueIds: [firstId, secondId] })
      await ctl.until(`grouped ${firstId}`, () => {
        const cues = ctl.latestState()?.show.cues ?? []
        return cues.some((cue) => cue.role === 'group' && cues.some((child) => child.parentId === cue.id && child.id === firstId))
      })
      const groupId = ctl.latestState()?.show.cues.find((cue) => cue.role === 'group' && ctl.latestState()?.show.cues.some((child) => child.parentId === cue.id && child.id === firstId))?.id
      if (!groupId) throw new Error('missing play group')
      return { groupId, firstId, secondId, actionId }
    }

    function firesOf(peer: Peer, cueId: string): Extract<ServerMessage, { type: 'fire' }>[] {
      return peer.since('fire').filter((msg): msg is Extract<ServerMessage, { type: 'fire' }> => msg.type === 'fire' && msg.cueId === cueId)
    }

    const pairA = await groupPair('stage-left', 'auto', 400)
    const pairB = await groupPair('stage-right', 'auto', 400)
    left.mark()
    right.mark()
    ctl.send({ type: 'playCue', cueId: pairA.groupId })
    ctl.send({ type: 'playCue', cueId: pairB.groupId })
    await ctl.until('both groups waiting on the next cue', () => {
      const runs = ctl.latestState()?.live.groupRuns ?? []
      return (
        runs.some((run) => run.groupId === pairA.groupId && run.pending?.cueId === pairA.secondId) &&
        runs.some((run) => run.groupId === pairB.groupId && run.pending?.cueId === pairB.secondId)
      )
    })
    assert.equal(ctl.latestState()?.live.standbyCueId, 'cue-blackout', 'group play leaves standby')
    assert.equal(ctl.latestState()?.live.pendingAuto, null, 'group play leaves the main After this cue')
    await ctl.until('both groups finished', () => {
      const runs = ctl.latestState()?.live.groupRuns ?? []
      return (
        !runs.some((run) => run.groupId === pairA.groupId || run.groupId === pairB.groupId) &&
        firesOf(left, pairA.secondId).length === 1 &&
        firesOf(right, pairB.secondId).length === 1
      )
    })
    const gapA = (firesOf(left, pairA.secondId)[0]?.goAt ?? 0) - (firesOf(left, pairA.firstId)[0]?.goAt ?? 0)
    const gapB = (firesOf(right, pairB.secondId)[0]?.goAt ?? 0) - (firesOf(right, pairB.firstId)[0]?.goAt ?? 0)
    assert.ok(gapA >= 350 && gapA < 2000, `group A gap ${gapA}`)
    assert.ok(gapB >= 350 && gapB < 2000, `group B gap ${gapB}`)
    assert.equal(ctl.latestState()?.live.standbyCueId, 'cue-blackout', 'finished groups leave standby')
    console.log('two groups play with After this cue')

    const stepped = await groupPair('stage-left', 'manual')
    left.mark()
    ctl.send({ type: 'playCue', cueId: stepped.groupId })
    await left.until('group stepped once', () => firesOf(left, stepped.firstId).length === 1)
    await ctl.until(
      'group holds for the next play',
      () => ctl.latestState()?.live.groupRuns.some((run) => run.groupId === stepped.groupId && run.nextCueId === stepped.secondId && run.pending === null) === true,
    )
    await new Promise((resolve) => setTimeout(resolve, 500))
    assert.equal(firesOf(left, stepped.secondId).length, 0, 'wait for GO inside a group does not auto-advance')
    ctl.send({ type: 'playCue', cueId: stepped.groupId })
    await left.until('group stepped twice', () => firesOf(left, stepped.secondId).length === 1)
    assert.equal(ctl.latestState()?.live.standbyCueId, 'cue-blackout')
    console.log('group wait steps on the next play')

    const chained = await groupPair('stage-left', 'follow')
    ctl.send({ type: 'playCue', cueId: chained.groupId })
    await ctl.until(
      'group follow armed',
      () => ctl.latestState()?.live.groupRuns.some((run) => run.groupId === chained.groupId && run.pending?.followCueId === chained.firstId) === true,
    )
    left.mark()
    left.send({ type: 'ended', cueId: chained.firstId, actionId: chained.actionId })
    await left.until('group follow advanced', () => firesOf(left, chained.secondId).length === 1)
    assert.equal(ctl.latestState()?.live.pendingAuto, null)
    assert.equal(ctl.latestState()?.live.standbyCueId, 'cue-blackout', 'group follow leaves standby')
    console.log('group follow ok')

    const solo = await groupPair('stage-right', 'auto', 400)
    right.mark()
    ctl.send({ type: 'playCue', cueId: solo.firstId })
    await right.until('solo child fired', () => firesOf(right, solo.firstId).length === 1)
    await new Promise((resolve) => setTimeout(resolve, 700))
    assert.equal(firesOf(right, solo.secondId).length, 0, 'play on a cue inside a group does not run After this cue')
    assert.equal(ctl.latestState()?.live.groupRuns.some((run) => run.groupId === solo.groupId), false)
    console.log('play inside a group stays on that cue')

    const stopA = await groupPair('stage-left', 'auto', 700)
    const stopB = await groupPair('stage-right', 'auto', 700)
    left.mark()
    right.mark()
    ctl.send({ type: 'playCue', cueId: stopA.groupId })
    ctl.send({ type: 'playCue', cueId: stopB.groupId })
    await ctl.until('stop pair waiting', () => {
      const runs = ctl.latestState()?.live.groupRuns ?? []
      return runs.some((run) => run.groupId === stopA.groupId && run.pending?.cueId === stopA.secondId) && runs.some((run) => run.groupId === stopB.groupId && run.pending?.cueId === stopB.secondId)
    })
    ctl.send({ type: 'stopCue', cueId: stopA.groupId })
    await ctl.until('stopped group dropped', () => ctl.latestState()?.live.groupRuns.some((run) => run.groupId === stopA.groupId) === false)
    await right.until('other group still finished', () => firesOf(right, stopB.secondId).length === 1)
    await new Promise((resolve) => setTimeout(resolve, 500))
    assert.equal(firesOf(left, stopA.secondId).length, 0, 'stop cancels that group only')
    assert.equal(ctl.latestState()?.live.standbyCueId, 'cue-blackout')
    console.log('stopping one group leaves the other playing')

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
    await ctl.until('osc cue marked', () => ctl.latestState()?.live.oscCueId === 'cue-bars')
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
    await sendOsc(server.oscListen, '/plab/go', [{ type: 'f', value: 0 }])
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(ctl.latestState()?.live.standbyCueId, 'cue-blackout', 'a release does not fire')
    assert.equal(ctl.latestState()?.live.oscCueId, 'cue-bars', 'a release does not mark another cue')
    left.mark()
    await sendOsc(server.oscListen, '/plab/go', [{ type: 'f', value: 1 }])
    await sendOsc(server.oscListen, '/plab/go', [{ type: 'f', value: 1 }])
    await ctl.until('osc go', () => ctl.latestState()?.live.standbyCueId === 'cue-bars')
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(ctl.latestState()?.live.standbyCueId, 'cue-bars', 'holding go does not fire the next cue')
    assert.equal(ctl.latestState()?.live.oscCueId, 'cue-blackout')
    assert.equal(left.since('fire').filter((msg) => msg.type === 'fire' && msg.cueId === 'cue-blackout').length, 1)

    left.mark()
    await sendOsc(server.oscListen, '/plab/cue', [{ type: 's', value: 'Color bars' }])
    await left.until('osc cue by name', () => left.since('fire').some((msg) => msg.type === 'fire' && msg.cueId === 'cue-bars'))
    await ctl.until('named cue advanced', () => ctl.latestState()?.live.standbyCueId === afterBars)
    assert.equal(ctl.latestState()?.live.oscCueId, 'cue-bars')
    await sendOsc(server.oscListen, '/plab/panic', [])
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
    ctl.mark()
    ctl.send({ type: 'undo' })
    await ctl.until('lock rejects undo', () => ctl.since('rejected').some((msg) => msg.type === 'rejected' && msg.reason === 'Show is locked'))
    ctl.send({ type: 'setLocked', locked: false })
    await ctl.until('show unlocked', () => ctl.latestState()?.show.locked === false)
    console.log('edit lock ok')

    const showName = ctl.latestState()?.show.name
    assert.ok(showName)
    ctl.send({ type: 'renameShow', name: 'Undo Check' })
    await ctl.until('rename for undo', () => ctl.latestState()?.show.name === 'Undo Check' && ctl.latestState()?.live.canUndo === true && ctl.latestState()?.live.canRedo === false)
    ctl.send({ type: 'undo' })
    await ctl.until('undo rename', () => ctl.latestState()?.show.name === showName && ctl.latestState()?.live.canRedo === true)
    ctl.send({ type: 'redo' })
    await ctl.until('redo rename', () => ctl.latestState()?.show.name === 'Undo Check' && ctl.latestState()?.live.canUndo === true)
    ctl.send({ type: 'undo' })
    await ctl.until('undo restored', () => ctl.latestState()?.show.name === showName && ctl.latestState()?.live.canRedo === true)
    console.log('undo redo ok')

    const activeId = ctl.latestState()?.live.activeProjectId
    assert.ok(activeId)
    assert.ok(ctl.latestState()?.show.library.some((item) => item.fileName === 'Spot.png'))
    const exported = await fetch(`http://127.0.0.1:${server.port}/api/projects/${activeId}/export`)
    assert.equal(exported.status, 200)
    assert.match(exported.headers.get('content-disposition') ?? '', /synclab\.zip/)
    const zipBytes = new Uint8Array(await exported.arrayBuffer())
    const importForm = new FormData()
    importForm.append('file', new Blob([zipBytes]), 'evening.synclab.zip')
    const imported = await fetch(`http://127.0.0.1:${server.port}/api/projects/import`, {
      method: 'POST',
      headers: { 'x-synclab-client': 'ada-client' },
      body: importForm,
    })
    const importedBody = await imported.text()
    assert.equal(imported.status, 200, importedBody)
    await ctl.until('imported project', () => ctl.latestState()?.live.activeProjectId !== activeId && ctl.latestState()?.show.name === 'Evening')
    const importedId = ctl.latestState()?.live.activeProjectId
    const importedMedia = ctl.latestState()?.show.library.find((item) => item.fileName === 'Spot.png')
    assert.ok(importedId && importedMedia)
    const mediaRes = await fetch(`http://127.0.0.1:${server.port}${importedMedia.src}`)
    assert.equal(mediaRes.status, 200)
    const createdRes = await fetch(`http://127.0.0.1:${server.port}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-synclab-client': 'ada-client' },
      body: JSON.stringify({ name: 'Matinee' }),
    })
    assert.equal(createdRes.status, 200)
    await ctl.until('created project', () => ctl.latestState()?.show.name === 'Matinee')
    const createdId = ctl.latestState()?.live.activeProjectId
    assert.ok(createdId && createdId !== importedId)
    const back = await fetch(`http://127.0.0.1:${server.port}/api/projects/${activeId}/open`, {
      method: 'POST',
      headers: { 'x-synclab-client': 'ada-client' },
    })
    assert.equal(back.status, 200)
    await ctl.until('back to original', () => {
      const state = ctl.latestState()
      return state?.live.activeProjectId === activeId && (state?.show.cues.some((cue) => cue.id === 'cue-blackout') ?? false)
    })
    assert.equal(ctl.latestState()?.live.canRedo, true, 'undo history stays with the project')
    const deletedNew = await fetch(`http://127.0.0.1:${server.port}/api/projects/${createdId}`, {
      method: 'DELETE',
      headers: { 'x-synclab-client': 'ada-client' },
    })
    assert.equal(deletedNew.status, 200)
    await ctl.until('new project gone', () => !ctl.latestState()?.live.projects.some((item) => item.id === createdId))
    const deletedImport = await fetch(`http://127.0.0.1:${server.port}/api/projects/${importedId}`, {
      method: 'DELETE',
      headers: { 'x-synclab-client': 'ada-client' },
    })
    assert.equal(deletedImport.status, 200)
    await ctl.until('one project left', () => ctl.latestState()?.live.projects.length === 1)
    const kept = await fetch(`http://127.0.0.1:${server.port}/api/projects/${activeId}`, {
      method: 'DELETE',
      headers: { 'x-synclab-client': 'ada-client' },
    })
    assert.equal(kept.status, 400)
    console.log('projects, library, and export ok')

    const adaProject = ctl.latestState()?.live.activeProjectId
    const adaName = ctl.latestState()?.show.name
    assert.ok(adaProject && adaName)
    const side = new Peer(server.port)
    peers.push(side)
    await side.open()
    side.send({ type: 'hello', role: 'controller', name: 'Side', clientId: 'side-client' })
    await side.until('side joined', () => (side.latestState()?.live.controllers.length ?? 0) >= 1)
    assert.equal(side.latestState()?.live.activeProjectId, adaProject)
    for (const peer of [left, mirror, right, audio]) peer.mark()
    const sideProject = await fetch(`http://127.0.0.1:${server.port}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-synclab-client': 'side-client' },
      body: JSON.stringify({ name: 'Side Show' }),
    })
    assert.equal(sideProject.status, 200)
    await side.until('side show', () => side.latestState()?.show.name === 'Side Show' && side.latestState()?.live.activeProjectId !== adaProject)
    assert.equal(ctl.latestState()?.live.activeProjectId, adaProject, 'opening a project must not switch the other client')
    assert.equal(ctl.latestState()?.show.name, adaName)
    assert.equal(left.since('panic').length, 0, 'the other client\'s outputs stay up')
    const sideId = side.latestState()?.live.activeProjectId
    assert.ok(sideId)
    const houseStandby = ctl.latestState()?.live.standbyCueId
    assert.ok(houseStandby)
    side.send({ type: 'setStandby', cueId: 'cue-blackout' })
    await side.until('side blackout standby', () => side.latestState()?.live.standbyCueId === 'cue-blackout')
    await new Promise((resolve) => setTimeout(resolve, 450))
    await sendOsc(server.oscListen, `/plab/${sideId}/go`, [{ type: 'f', value: 1 }])
    await side.until('project-id osc go', () => side.latestState()?.live.standbyCueId === 'cue-bars')
    assert.equal(ctl.latestState()?.live.standbyCueId, houseStandby, 'scoped OSC must not move house standby')
    await new Promise((resolve) => setTimeout(resolve, 450))
    await sendOsc(server.oscListen, `/plab/project/${sideId}/panic`, [])
    await side.until('project-scoped panic', () => side.latestState()?.live.looks['stage-left'] === null)
    assert.equal(ctl.latestState()?.live.standbyCueId, houseStandby)
    side.send({ type: 'updateCue', cueId: 'cue-bars', oscTrigger: '/side/unique' })
    await side.until('side osc trigger stored', () => side.latestState()?.show.cues.find((cue) => cue.id === 'cue-bars')?.oscTrigger === '/side/unique')
    await new Promise((resolve) => setTimeout(resolve, 450))
    await sendOsc(server.oscListen, '/side/unique', [])
    await side.until('unique custom trigger hits side', () => side.latestState()?.live.oscCueId === 'cue-bars')
    assert.equal(ctl.latestState()?.live.standbyCueId, houseStandby, 'unique custom OSC stays on its project')
    console.log('project-scoped osc ok')

    const houseMapPath = path.join(dir, 'projects', adaProject, 'map.json')
    const sideMapPath = path.join(dir, 'projects', sideId, 'map.json')
    const houseMapBefore = await readFile(houseMapPath, 'utf8').catch(() => '')
    const sideMapDoc = {
      assets: [],
      projectors: {
        sideP1: {
          name: 'Side Beam',
          resolution: { w: 1280, h: 720 },
          groups: [{ id: 'side-scene', name: 'Side Scene', layers: [{ id: 'side-layer', src: 'side-only' }], transition: 'cut', transDuration: 0 }],
          activeGroupId: 'side-scene',
        },
      },
      virtualProjectors: {},
    }
    side.send({ type: 'saveMap', map: sideMapDoc, preview: false })
    await side.until('side map outputs', () => (side.latestState()?.show.outputs.filter((output) => output.kind === 'map').length ?? 0) === 1)
    assert.equal(await readFile(houseMapPath, 'utf8').catch(() => ''), houseMapBefore, 'side saveMap must not rewrite house map.json')
    const sideOnDisk = JSON.parse(await readFile(sideMapPath, 'utf8')) as { projectors: { sideP1?: { name?: string; outputId?: string } } }
    assert.equal(sideOnDisk.projectors.sideP1?.name, 'Side Beam')
    assert.equal((ctl.latestState()?.show.outputs.filter((output) => output.kind === 'map').length ?? 0), 0, 'house show must not gain side map outputs')
    const sideMapOut = side.latestState()?.show.outputs.find((output) => output.kind === 'map' && output.name === 'Side Beam')
    assert.ok(sideMapOut)
    assert.equal(sideOnDisk.projectors.sideP1?.outputId, sideMapOut.id)
    const sideProj = new Peer(server.port)
    peers.push(sideProj)
    await sideProj.open()
    sideProj.send({ type: 'hello', role: 'output', outputId: sideMapOut.id, projectId: sideId })
    await side.until('side projector joined', () => clients(side, sideMapOut.id) === 1)
    side.send({ type: 'addCue' })
    await side.until('side map cue', () => side.latestState()?.show.cues.some((cue) => cue.name === 'New cue') ?? false)
    const sideMapCue = side.latestState()?.show.cues.find((cue) => cue.name === 'New cue')
    assert.ok(sideMapCue)
    side.send({ type: 'updateCue', cueId: sideMapCue.id, name: 'Side Map' })
    side.send({ type: 'addAction', cueId: sideMapCue.id, outputId: '', kind: 'map' })
    await side.until('side map action', () => side.latestState()?.show.cues.find((cue) => cue.id === sideMapCue.id)?.actions.some((action) => action.kind === 'map') ?? false)
    const sideMapAction = side.latestState()?.show.cues.find((cue) => cue.id === sideMapCue.id)?.actions.find((action) => action.kind === 'map')
    assert.ok(sideMapAction)
    side.send({ type: 'updateAction', cueId: sideMapCue.id, actionId: sideMapAction.id, patch: { surfaceId: 'sideP1', sceneId: 'side-scene' } })
    side.send({ type: 'setStandby', cueId: sideMapCue.id })
    await side.until('side map standby', () => side.latestState()?.live.standbyCueId === sideMapCue.id)
    await sideProj.until('side map armed', () =>
      sideProj.messages.some(
        (msg) => msg.type === 'arm' && msg.cueId === sideMapCue.id && msg.mapSlice?.projectorId === 'sideP1',
      ),
    )
    left.mark()
    sideProj.mark()
    // Release the earlier /plab/<id>/go hold, then fire via the project/… form (distinct OSC key).
    await sendOsc(server.oscListen, `/plab/${sideId}/go`, [{ type: 'f', value: 0 }])
    await new Promise((resolve) => setTimeout(resolve, 450))
    await sendOsc(server.oscListen, `/plab/project/${sideId}/go`, [{ type: 'f', value: 1 }])
    await sideProj.until('side map fire', () =>
      sideProj.since('fire').some((msg) => msg.type === 'fire' && msg.mapSlice?.projectorId === 'sideP1'),
    )
    assert.equal(left.since('fire').length, 0, 'house screen must not receive the other project\'s map GO')
    assert.equal(ctl.latestState()?.live.standbyCueId, houseStandby, 'side map OSC must leave house standby')
    console.log('concurrent map isolation ok')

    ctl.send({ type: 'renameShow', name: 'Ada Only' })
    await ctl.until('ada rename stays local', () => ctl.latestState()?.show.name === 'Ada Only')
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.equal(side.latestState()?.show.name, 'Side Show', 'an edit must not change the other client\'s project')
    ctl.send({ type: 'undo' })
    await ctl.until('ada name restored', () => ctl.latestState()?.show.name === adaName)
    const removedSide = await fetch(`http://127.0.0.1:${server.port}/api/projects/${sideId}`, {
      method: 'DELETE',
      headers: { 'x-synclab-client': 'side-client' },
    })
    assert.equal(removedSide.status, 200)
    await ctl.until('side project removed', () => !ctl.latestState()?.live.projects.some((item) => item.id === sideId))
    assert.equal(ctl.latestState()?.show.name, adaName)
    side.close()
    console.log('clients keep their own project')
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
