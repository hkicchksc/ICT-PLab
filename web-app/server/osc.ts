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
