export type LogLevel = 'info' | 'warn' | 'error'

export interface LogEntry {
  id: number
  at: number
  level: LogLevel
  message: string
}

const MAX_ENTRIES = 1000

type Listener = (entry: LogEntry) => void

class ShowLog {
  private nextId = 1
  private entries: LogEntry[] = []
  private listeners = new Set<Listener>()

  info(message: string): void {
    this.push('info', message)
  }

  warn(message: string): void {
    this.push('warn', message)
  }

  error(message: string): void {
    this.push('error', message)
  }

  recent(limit = 200, afterId = 0): LogEntry[] {
    const capped = Math.min(Math.max(1, limit), MAX_ENTRIES)
    const slice = afterId > 0 ? this.entries.filter((entry) => entry.id > afterId) : this.entries
    return slice.slice(-capped)
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private push(level: LogLevel, message: string): void {
    const entry: LogEntry = { id: this.nextId++, at: Date.now(), level, message }
    this.entries.push(entry)
    if (this.entries.length > MAX_ENTRIES) this.entries.splice(0, this.entries.length - MAX_ENTRIES)
    const line = `[SyncLab] ${message}`
    if (level === 'error') console.error(line)
    else if (level === 'warn') console.warn(line)
    else console.log(line)
    for (const listener of this.listeners) listener(entry)
  }
}

export const showLog = new ShowLog()
