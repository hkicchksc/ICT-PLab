import { randomUUID } from 'node:crypto'
import dgram from 'node:dgram'
import { e131Multicast, type DmxProtocol } from '../shared/protocol'

const SLOT_COUNT = 512
const FADE_FRAME_MS = 25
const KEEPALIVE_MS = 1000
const ACN_ID = Buffer.from('ASC-E1.17\0\0\0', 'ascii')

export interface DmxChange {
  /** 1–512 */
  channel: number
  /** 0–255 */
  value: number
  /** 0 snaps. Longer fades run from the level the channel has right now. */
  durationMs: number
}

export interface DmxEndpoint {
  protocol: DmxProtocol
  /** Empty host on E1.31 means multicast. Art-Net needs a host. */
  host: string
  port: number
  universe: number
  /** E1.31 only. 0–200. */
  priority: number
  label: string
}

/** Art-Net ArtDmx. Universe is the 15-bit port-address. */
export function encodeArtDmx(universe: number, sequence: number, slots: Uint8Array): Buffer {
  const buf = Buffer.alloc(18 + SLOT_COUNT)
  buf.write('Art-Net', 0, 'ascii')
  buf.writeUInt16LE(0x5000, 8)
  buf.writeUInt16BE(14, 10)
  buf[12] = sequence & 0xff
  buf.writeUInt16LE(universe & 0x7fff, 14)
  buf.writeUInt16BE(SLOT_COUNT, 16)
  buf.set(slots.subarray(0, SLOT_COUNT), 18)
  return buf
}

export function readArtDmx(buf: Buffer): { universe: number; sequence: number; slots: Buffer } | null {
  if (buf.length < 18 || buf.toString('ascii', 0, 8) !== 'Art-Net\0') return null
  if (buf.readUInt16LE(8) !== 0x5000) return null
  const length = buf.readUInt16BE(16)
  if (length < 2 || buf.length < 18 + length) return null
  return {
    sequence: buf[12] ?? 0,
    universe: buf.readUInt16LE(14) & 0x7fff,
    slots: Buffer.from(buf.subarray(18, 18 + length)),
  }
}

/** E1.31 data packet for one 512-slot universe. 638 bytes. */
export function encodeE131(options: {
  cid: Buffer
  sourceName: string
  priority: number
  sequence: number
  universe: number
  slots: Uint8Array
  terminated?: boolean
}): Buffer {
  const buf = Buffer.alloc(638)
  buf.writeUInt16BE(0x0010, 0)
  buf.writeUInt16BE(0x0000, 2)
  ACN_ID.copy(buf, 4)
  buf.writeUInt16BE(0x726e, 16)
  buf.writeUInt32BE(0x00000004, 18)
  options.cid.copy(buf, 22, 0, 16)
  buf.writeUInt16BE(0x7258, 38)
  buf.writeUInt32BE(0x00000002, 40)
  const name = Buffer.alloc(64)
  Buffer.from(options.sourceName, 'utf8').subarray(0, 63).copy(name)
  name.copy(buf, 44)
  buf[108] = Math.min(200, Math.max(0, Math.round(options.priority)))
  buf[111] = options.sequence & 0xff
  buf[112] = options.terminated ? 0x40 : 0
  buf.writeUInt16BE(options.universe & 0xffff, 113)
  buf.writeUInt16BE(0x720b, 115)
  buf[117] = 0x02
  buf[118] = 0xa1
  buf.writeUInt16BE(1, 121)
  buf.writeUInt16BE(513, 123)
  buf.set(options.slots.subarray(0, SLOT_COUNT), 126)
  return buf
}

export function readE131(buf: Buffer): { universe: number; sequence: number; priority: number; terminated: boolean; slots: Buffer } | null {
  if (buf.length < 638 || buf.toString('ascii', 4, 16) !== 'ASC-E1.17\0\0\0') return null
  if (buf.readUInt32BE(18) !== 0x00000004 || buf.readUInt32BE(40) !== 0x00000002) return null
  if (buf[117] !== 0x02 || buf[118] !== 0xa1) return null
  const count = buf.readUInt16BE(123)
  if (count < 1 || 126 + (count - 1) > buf.length) return null
  return {
    priority: buf[108] ?? 0,
    sequence: buf[111] ?? 0,
    terminated: ((buf[112] ?? 0) & 0x40) !== 0,
    universe: buf.readUInt16BE(113),
    slots: Buffer.from(buf.subarray(126, 126 + count - 1)),
  }
}

interface FadeChannel {
  index: number
  from: number
  to: number
  durationMs: number
}

interface Stream {
  endpoint: DmxEndpoint
  levels: Uint8Array
  seq: number
  fade: { started: number; channels: FadeChannel[] } | null
  fadeTimer: ReturnType<typeof setTimeout> | null
  refreshTimer: ReturnType<typeof setInterval> | null
}

/**
 * One 512-channel buffer per output. Cues patch channels into it.
 * E1.31 is refreshed about once a second so receivers keep the source.
 * Panic holds zero. Releasing a stream sends a final zero, and E1.31 also terminates.
 */
export class DmxBus {
  private readonly cid = Buffer.from(randomUUID().replace(/-/g, ''), 'hex')
  private readonly socket = dgram.createSocket('udp4')
  private readonly streams = new Map<string, Stream>()
  private ready = false

  constructor() {
    this.socket.unref()
    this.socket.on('error', (err) => {
      console.error(`DMX socket error: ${err.message}`)
    })
    this.socket.bind(() => {
      try {
        this.socket.setBroadcast(true)
      } catch {
        // Unicast still works when the platform refuses broadcast.
      }
      try {
        this.socket.setMulticastTTL(20)
      } catch {
        // Unicast E1.31 still works when multicast options are refused.
      }
      try {
        this.socket.setMulticastLoopback(true)
      } catch {
        // A listener on this machine may not see multicast.
      }
      this.ready = true
    })
  }

  /** True when this room still has a level up or a fade running. */
  active(prefix: string): boolean {
    for (const [key, stream] of this.streams) {
      if (!key.startsWith(prefix)) continue
      if (stream.fade) return true
      for (const level of stream.levels) if (level !== 0) return true
    }
    return false
  }

  write(key: string, endpoint: DmxEndpoint, changes: readonly DmxChange[]): void {
    if (endpoint.protocol === 'artnet' && !endpoint.host) return
    let stream = this.streams.get(key)
    if (stream && (stream.endpoint.protocol !== endpoint.protocol || stream.endpoint.universe !== endpoint.universe)) {
      this.releaseKey(key)
      stream = undefined
    }
    if (!stream) {
      stream = {
        endpoint,
        levels: new Uint8Array(SLOT_COUNT),
        seq: 0,
        fade: null,
        fadeTimer: null,
        refreshTimer: null,
      }
      this.streams.set(key, stream)
    }
    this.sample(stream)
    if (stream.fadeTimer) clearTimeout(stream.fadeTimer)
    stream.fadeTimer = null
    stream.fade = null
    stream.endpoint = endpoint
    const fading: FadeChannel[] = []
    const seen = new Set<number>()
    for (let i = changes.length - 1; i >= 0; i -= 1) {
      const change = changes[i]
      if (!change) continue
      const channel = Math.round(change.channel)
      if (seen.has(channel)) continue
      seen.add(channel)
      if (channel < 1 || channel > SLOT_COUNT) continue
      const value = Math.min(255, Math.max(0, Math.round(change.value)))
      const index = channel - 1
      const durationMs = Number.isFinite(change.durationMs) ? Math.max(0, Math.round(change.durationMs)) : 0
      if (durationMs <= 0) stream.levels[index] = value
      else fading.push({ index, from: stream.levels[index] ?? 0, to: value, durationMs })
    }
    if (fading.length > 0) {
      stream.fade = { started: Date.now(), channels: fading }
      this.armFade(key, stream)
    }
    this.sendStream(stream, false)
    this.armRefresh(key, stream)
  }

  /** Fade every non-zero channel on these streams down to zero. */
  fadeOut(prefix: string, durationMs: number): void {
    for (const [key, stream] of this.streams) {
      if (!key.startsWith(prefix)) continue
      this.sample(stream)
      const changes: DmxChange[] = []
      for (let index = 0; index < stream.levels.length; index += 1) {
        if (stream.levels[index] === 0) continue
        changes.push({ channel: index + 1, value: 0, durationMs })
      }
      if (changes.length === 0) continue
      this.write(key, stream.endpoint, changes)
    }
  }

  /** Snap these streams to zero and keep transmitting so the blackout holds. Returns the keys that were live. */
  blackout(prefix: string): string[] {
    const hit: string[] = []
    for (const [key, stream] of this.streams) {
      if (!key.startsWith(prefix)) continue
      hit.push(key)
      if (stream.fadeTimer) clearTimeout(stream.fadeTimer)
      stream.fadeTimer = null
      stream.fade = null
      stream.levels.fill(0)
      this.sendStream(stream, false)
      this.armRefresh(key, stream)
    }
    return hit
  }

  /**
   * Point a live stream at a new destination.
   * A protocol or universe change ends the old stream instead of copying levels across.
   */
  retarget(key: string, endpoint: DmxEndpoint): void {
    const stream = this.streams.get(key)
    if (!stream) return
    const prev = stream.endpoint
    if (prev.protocol !== endpoint.protocol || prev.universe !== endpoint.universe) {
      this.releaseKey(key)
      return
    }
    const same = prev.host === endpoint.host && prev.port === endpoint.port && prev.priority === endpoint.priority && prev.label === endpoint.label
    stream.endpoint = endpoint
    if (!same) this.sendStream(stream, false)
  }

  releaseKey(key: string): void {
    this.releaseStream(key)
  }

  releasePrefix(prefix: string): void {
    for (const key of [...this.streams.keys()]) {
      if (key.startsWith(prefix)) this.releaseStream(key)
    }
  }

  /** Drop streams in this room that no longer belong to a live output. */
  releaseMissing(prefix: string, keep: ReadonlySet<string>): void {
    for (const key of [...this.streams.keys()]) {
      if (key.startsWith(prefix) && !keep.has(key)) this.releaseStream(key)
    }
  }

  close(): void {
    for (const key of [...this.streams.keys()]) this.releaseStream(key)
    try {
      this.socket.close()
    } catch {
      // The socket is already closed during shutdown.
    }
  }

  private releaseStream(key: string): void {
    const stream = this.streams.get(key)
    if (!stream) return
    if (stream.fadeTimer) clearTimeout(stream.fadeTimer)
    stream.fadeTimer = null
    stream.fade = null
    if (stream.refreshTimer) clearInterval(stream.refreshTimer)
    stream.refreshTimer = null
    this.streams.delete(key)
    stream.levels.fill(0)
    this.sendStream(stream, false)
    if (stream.endpoint.protocol === 'e131') this.sendStream(stream, true)
  }

  private sample(stream: Stream, now = Date.now()): boolean {
    const fade = stream.fade
    if (!fade) return false
    let pending = false
    for (const channel of fade.channels) {
      const t = channel.durationMs <= 0 ? 1 : Math.min(1, Math.max(0, (now - fade.started) / channel.durationMs))
      stream.levels[channel.index] = Math.round(channel.from + (channel.to - channel.from) * t)
      if (t < 1) pending = true
    }
    if (!pending) stream.fade = null
    return pending
  }

  private armFade(key: string, stream: Stream): void {
    if (stream.fadeTimer) return
    const tick = () => {
      stream.fadeTimer = null
      if (this.streams.get(key) !== stream) return
      const pending = this.sample(stream)
      this.sendStream(stream, false)
      if (!pending || !stream.fade) return
      const timer = setTimeout(tick, FADE_FRAME_MS)
      timer.unref()
      stream.fadeTimer = timer
    }
    const timer = setTimeout(tick, FADE_FRAME_MS)
    timer.unref()
    stream.fadeTimer = timer
  }

  private armRefresh(key: string, stream: Stream): void {
    if (stream.refreshTimer) return
    const timer = setInterval(() => {
      if (this.streams.get(key) !== stream || stream.fade) return
      this.sendStream(stream, false)
    }, KEEPALIVE_MS)
    timer.unref()
    stream.refreshTimer = timer
  }

  private sendStream(stream: Stream, terminated: boolean): void {
    const endpoint = stream.endpoint
    const host = endpoint.protocol === 'e131' ? endpoint.host || e131Multicast(endpoint.universe) : endpoint.host
    if (!host || !endpoint.port) return
    const sequence = this.takeSeq(stream, endpoint.protocol)
    const packet =
      endpoint.protocol === 'artnet'
        ? encodeArtDmx(endpoint.universe, sequence, stream.levels)
        : encodeE131({
            cid: this.cid,
            sourceName: endpoint.label || 'PLab',
            priority: endpoint.priority,
            sequence,
            universe: endpoint.universe,
            slots: stream.levels,
            terminated,
          })
    this.sendTo(host, endpoint.port, packet)
  }

  private takeSeq(stream: Stream, protocol: DmxProtocol): number {
    if (protocol === 'artnet') {
      const seq = stream.seq >= 1 && stream.seq <= 255 ? stream.seq : 1
      stream.seq = seq >= 255 ? 1 : seq + 1
      return seq
    }
    const seq = stream.seq & 0xff
    stream.seq = (seq + 1) & 0xff
    return seq
  }

  private sendTo(host: string, port: number, packet: Buffer): void {
    const deliver = () => {
      this.socket.send(packet, port, host, (err) => {
        if (err) console.error(`DMX send failed ${host}:${port}: ${err.message}`)
      })
    }
    if (this.ready) deliver()
    else this.socket.once('listening', deliver)
  }
}
