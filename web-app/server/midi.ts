import { createRequire } from 'node:module'

interface MidiPort {
  openPortByName(name: string): void
  closePort(): void
  isPortOpen(): boolean
  sendMessage(message: number[]): void
  destroy(): void
}

interface MidiModule {
  Output: {
    new (): MidiPort
    getPortNames(): string[]
  }
}

function loadMidi(): MidiModule['Output'] | null {
  try {
    const require = createRequire(import.meta.url)
    const midi = require('@julusian/midi') as MidiModule
    return midi.Output
  } catch (err) {
    console.error(`MIDI output unavailable: ${err instanceof Error ? err.message : err}`)
    return null
  }
}

/** Holds the show server's MIDI output ports open so a cue can send on time. */
export class MidiBus {
  private readonly OutputCtor = loadMidi()
  private readonly ports = new Map<string, MidiPort>()
  private readonly warned = new Set<string>()

  list(): string[] {
    if (!this.OutputCtor) return []
    try {
      return this.OutputCtor.getPortNames()
    } catch (err) {
      if (!this.warned.has('list')) {
        this.warned.add('list')
        console.error(`MIDI port scan failed: ${err instanceof Error ? err.message : err}`)
      }
      return []
    }
  }

  retain(names: ReadonlySet<string>): void {
    for (const name of this.ports.keys()) {
      if (!names.has(name)) this.close(name)
    }
    for (const name of names) this.open(name)
  }

  send(name: string, message: number[]): void {
    const port = this.open(name)
    if (!port) return
    try {
      port.sendMessage(message)
    } catch (err) {
      console.error(`MIDI send failed on ${name}: ${err instanceof Error ? err.message : err}`)
      this.close(name)
    }
  }

  closeAll(): void {
    for (const name of this.ports.keys()) this.close(name)
  }

  private open(name: string): MidiPort | null {
    const existing = this.ports.get(name)
    if (existing?.isPortOpen()) return existing
    this.close(name)
    if (!this.OutputCtor) return null
    let port: MidiPort | null = null
    try {
      port = new this.OutputCtor()
      port.openPortByName(name)
      if (!port.isPortOpen()) {
        this.noteMissing(name)
        port.destroy()
        return null
      }
      this.warned.delete(name)
      this.ports.set(name, port)
      return port
    } catch (err) {
      this.noteMissing(name, err)
      try {
        port?.destroy()
      } catch {
        // The native port was not created.
      }
      return null
    }
  }

  private close(name: string): void {
    const port = this.ports.get(name)
    if (!port) return
    this.ports.delete(name)
    try {
      if (port.isPortOpen()) port.closePort()
    } catch {
      // Already closed by the driver.
    }
    try {
      port.destroy()
    } catch {
      // The native handle is already released.
    }
  }

  private noteMissing(name: string, err?: unknown): void {
    if (this.warned.has(name)) return
    this.warned.add(name)
    const detail = err instanceof Error ? `: ${err.message}` : ''
    console.error(`MIDI port unavailable: ${name}${detail}`)
  }
}
