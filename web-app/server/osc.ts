import dgram from 'node:dgram'
import type { OscArg } from '../shared/protocol'

function oscString(value: string): Buffer {
  const raw = Buffer.from(`${value}\0`, 'utf8')
  const pad = (4 - (raw.length % 4)) % 4
  return pad === 0 ? raw : Buffer.concat([raw, Buffer.alloc(pad)])
}

/** OSC 1.0 message: address, type tag, then 4-byte-aligned arguments. */
export function encodeOsc(address: string, args: readonly OscArg[]): Buffer {
  let tags = ','
  const body: Buffer[] = []
  for (const arg of args) {
    if (arg.type === 'i') {
      tags += 'i'
      const buf = Buffer.alloc(4)
      buf.writeInt32BE(Math.trunc(typeof arg.value === 'number' ? arg.value : 0))
      body.push(buf)
    } else if (arg.type === 'f') {
      tags += 'f'
      const buf = Buffer.alloc(4)
      buf.writeFloatBE(typeof arg.value === 'number' ? arg.value : 0)
      body.push(buf)
    } else if (arg.type === 's') {
      tags += 's'
      body.push(oscString(typeof arg.value === 'string' ? arg.value : ''))
    } else if (arg.type === 'T' || arg.type === 'F') {
      tags += arg.type
    }
  }
  return Buffer.concat([oscString(address), oscString(tags), ...body])
}

export type OscInArg = number | string | boolean | null

export interface OscInMessage {
  address: string
  args: OscInArg[]
}

function readOscString(buf: Buffer, offset: number): [string, number] | null {
  if (offset >= buf.length) return null
  let end = offset
  while (end < buf.length && buf[end] !== 0) end += 1
  const text = buf.toString('utf8', offset, end)
  return [text, Math.ceil((end + 1) / 4) * 4]
}

/** OSC 1.0 message or bundle. A short or truncated packet yields nothing. */
export function decodeOsc(buf: Buffer): OscInMessage[] {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return []
  if (buf.toString('utf8', 0, 7) === '#bundle') {
    const messages: OscInMessage[] = []
    let offset = 16
    while (offset + 4 <= buf.length) {
      const size = buf.readInt32BE(offset)
      offset += 4
      if (size <= 0 || offset + size > buf.length) break
      messages.push(...decodeOsc(buf.subarray(offset, offset + size)))
      offset += size
    }
    return messages
  }
  const addressRead = readOscString(buf, 0)
  if (!addressRead || !addressRead[0].startsWith('/')) return []
  const [address, tagAt] = addressRead
  const tagsRead = readOscString(buf, tagAt)
  if (!tagsRead || !tagsRead[0].startsWith(',')) return [{ address, args: [] }]
  const [tags, start] = tagsRead
  let cursor = start
  const args: OscInArg[] = []
  for (const tag of tags.slice(1)) {
    if (tag === 's') {
      const read = readOscString(buf, cursor)
      if (!read) break
      args.push(read[0])
      cursor = read[1]
    } else if (tag === 'f') {
      if (cursor + 4 > buf.length) break
      args.push(buf.readFloatBE(cursor))
      cursor += 4
    } else if (tag === 'i' || tag === 'h') {
      const width = tag === 'h' ? 8 : 4
      if (cursor + width > buf.length) break
      args.push(tag === 'h' ? Number(buf.readBigInt64BE(cursor)) : buf.readInt32BE(cursor))
      cursor += width
    } else if (tag === 'T') args.push(true)
    else if (tag === 'F') args.push(false)
    else if (tag === 'N' || tag === 'I') args.push(null)
    else if (tag === 'b') {
      if (cursor + 4 > buf.length) break
      const size = buf.readInt32BE(cursor)
      cursor += 4 + Math.ceil(Math.max(0, size) / 4) * 4
    } else break
  }
  return [{ address, args }]
}

const OSC_GAP_MS = 400

/**
 * A press is no argument, true, or a number at 0.5 or more.
 * A latched button (number or boolean) fires on the rising edge.
 * The same key is ignored again for 400 ms, so holding does not repeat.
 */
export function acceptOscPress(
  gap: Map<string, number>,
  held: Map<string, boolean>,
  key: string,
  args: readonly OscInArg[],
  now = Date.now(),
): boolean {
  const first = args[0]
  const latched = args.length > 0 && (typeof first === 'number' || typeof first === 'boolean')
  const down = oscDown(args)
  if (!latched) {
    if (!down) return false
    if (now - (gap.get(key) ?? 0) < OSC_GAP_MS) return false
    gap.set(key, now)
    return true
  }
  const was = held.get(key) === true
  held.set(key, down)
  if (!down || was) return false
  if (now - (gap.get(key) ?? 0) < OSC_GAP_MS) return false
  gap.set(key, now)
  return true
}

function oscDown(args: readonly OscInArg[]): boolean {
  if (args.length === 0) return true
  const first = args[0]
  if (typeof first === 'number') return first >= 0.5
  if (typeof first === 'boolean') return first
  if (first == null) return false
  return true
}

export class OscListener {
  port = 0
  private socket: dgram.Socket | null = null

  constructor(private readonly onMessage: (address: string, args: OscInArg[]) => void) {}

  open(port: number): Promise<void> {
    return new Promise((resolve) => {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
      let settled = false
      const fail = (err: Error) => {
        if (settled) return
        settled = true
        console.error(`OSC in ${err.message}`)
        try {
          socket.close()
        } catch {
          // The bind already failed.
        }
        this.port = 0
        resolve()
      }
      socket.once('error', fail)
      socket.on('message', (msg) => {
        try {
          for (const message of decodeOsc(msg)) this.onMessage(message.address, message.args)
        } catch (err) {
          console.error(`OSC in ${err instanceof Error ? err.message : err}`)
        }
      })
      socket.bind(port, '0.0.0.0', () => {
        if (settled) return
        settled = true
        socket.removeListener('error', fail)
        socket.on('error', (err) => {
          console.error(`OSC in ${err.message}`)
        })
        const address = socket.address()
        this.socket = socket
        this.port = typeof address === 'object' ? address.port : port
        console.log(`OSC in udp://0.0.0.0:${this.port}`)
        resolve()
      })
    })
  }

  close(): void {
    const socket = this.socket
    this.socket = null
    this.port = 0
    if (!socket) return
    try {
      socket.close()
    } catch {
      // The socket is already closed during shutdown.
    }
  }
}

export class OscSender {
  private readonly socket = dgram.createSocket('udp4')
  private ready = false

  constructor() {
    this.socket.unref()
    this.socket.on('error', (err) => {
      console.error(`OSC socket error: ${err.message}`)
    })
    this.socket.bind(() => {
      try {
        this.socket.setBroadcast(true)
      } catch {
        // Unicast still works when the platform refuses broadcast.
      }
      this.ready = true
    })
  }

  send(host: string, port: number, address: string, args: readonly OscArg[]): void {
    let packet: Buffer
    try {
      packet = encodeOsc(address, args)
    } catch (err) {
      console.error(`OSC encode failed ${address}: ${err instanceof Error ? err.message : err}`)
      return
    }
    const deliver = () => {
      this.socket.send(packet, port, host, (err) => {
        if (err) console.error(`OSC send failed ${host}:${port}: ${err.message}`)
      })
    }
    if (this.ready) deliver()
    else this.socket.once('listening', deliver)
  }

  close(): void {
    try {
      this.socket.close()
    } catch {
      // The socket is already closed during shutdown.
    }
  }
}
