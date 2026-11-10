import { randomUUID } from 'node:crypto'
import {
  GO_LEAD_MS,
  parseClientMessage,
  reduceLook,
  type ArmState,
  type ClientMessage,
  type CueAction,
  type LiveSnapshot,
  type OutputLook,
  type ServerMessage,
  type ShowFile,
} from '../shared/protocol'
import type { ShowStore } from './store'

interface SocketLike {
  send(data: string): void
  readyState: number
}

interface Conn {
  id: string
  ws: SocketLike
  role: 'pending' | 'controller' | 'output'
  name: string
  outputId: string | null
  armCueId: string | null
  armReady: boolean
}

export class Hub {
  private conns: Conn[] = []
  private revision = 1

  constructor(private readonly store: ShowStore) {}

  add(ws: SocketLike): Conn {
    const conn: Conn = {
      id: randomUUID(),
      ws,
      role: 'pending',
      name: 'Operator',
      outputId: null,
      armCueId: null,
      armReady: false,
    }
    this.conns.push(conn)
    return conn
  }

  remove(conn: Conn): void {
    const before = this.conns.length
    this.conns = this.conns.filter((item) => item !== conn)
    if (this.conns.length !== before && conn.role !== 'pending') this.broadcastState()
  }

  handle(conn: Conn, raw: unknown): void {
    const msg = parseClientMessage(raw)
    if (!msg) {
      this.reject(conn, 'Unrecognized message')
      return
    }
    if (conn.role === 'pending' && msg.type !== 'hello') {
      this.reject(conn, 'Say hello first')
      return
    }
    switch (msg.type) {
      case 'hello':
        this.hello(conn, msg)
        return
      case 'rename':
        if (conn.role !== 'controller') return
        if (!msg.name) return this.reject(conn, 'Name is required')
        conn.name = msg.name
        this.broadcastState()
        return
      case 'clock':
        this.send(conn, {
          type: 'clock',
          seq: msg.seq,
          clientSent: msg.clientSent,
          serverRecv: Date.now(),
          serverSent: Date.now(),
        })
        return
      case 'armStatus':
        this.armStatus(conn, msg)
        return
      case 'go':
        this.go(msg.cueId)
        return
      case 'panic':
        this.panic()
        return
      case 'setStandby':
        this.setStandby(msg.cueId)
        return
      case 'renameShow':
        if (!msg.name) return this.reject(conn, 'Name is required')
        this.data.name = msg.name
        this.commit()
        return
      case 'addOutput':
        if (!msg.name) return this.reject(conn, 'Name is required')
        this.data.outputs.push({ id: randomUUID(), name: msg.name })
        this.commit()
        return
      case 'renameOutput': {
        if (!msg.name) return this.reject(conn, 'Name is required')
        const output = this.data.outputs.find((item) => item.id === msg.outputId)
        if (!output) return
        output.name = msg.name
        this.commit()
        return
      }
      case 'removeOutput':
        this.removeOutput(msg.outputId)
        return
      case 'addCue':
        this.addCue()
        return
      case 'updateCue': {
        if (!msg.name) return this.reject(conn, 'Name is required')
        const cue = this.cue(msg.cueId)
        if (!cue) return
        cue.name = msg.name
        this.commit()
        return
      }
      case 'deleteCue':
        this.deleteCue(msg.cueId)
        return
      case 'moveCue':
        this.moveCue(msg.cueId, msg.direction)
        return
      case 'addAction':
        this.addAction(msg.cueId, msg.outputId, msg.kind)
        return
      case 'updateAction':
        this.updateAction(msg.cueId, msg.actionId, msg.patch)
        return
      case 'removeAction':
        this.removeAction(msg.cueId, msg.actionId)
        return
      default:
        return
    }
  }

  private get data() {
    return this.store.data
  }

  private hello(conn: Conn, msg: Extract<ClientMessage, { type: 'hello' }>): void {
    if (conn.role !== 'pending') return
    if (msg.role === 'controller') {
      conn.role = 'controller'
      conn.name = msg.name || 'Operator'
      console.log(`controller joined: ${conn.name}`)
    } else {
      conn.role = 'output'
      conn.outputId = msg.outputId
      console.log(`output joined: ${msg.outputId}`)
      this.send(conn, { type: 'sync', look: this.data.looks[msg.outputId] ?? null })
      this.sendArm(conn)
    }
    this.broadcastState()
  }

  private go(cueId: string): void {
    if (this.data.standbyCueId !== cueId) return
    const index = this.data.cues.findIndex((cue) => cue.id === cueId)
    if (index < 0) return
    const cue = this.data.cues[index]
    const goAt = Date.now() + GO_LEAD_MS
    const groups = new Map<string, CueAction[]>()
    for (const action of cue.actions) {
      if (!this.data.outputs.some((output) => output.id === action.outputId)) continue
      const list = groups.get(action.outputId) ?? []
      list.push(action)
      groups.set(action.outputId, list)
    }
    for (const [outputId, actions] of groups) {
      const next = reduceLook(this.data.looks[outputId] ?? null, cue.id, goAt, actions)
      if (next) this.data.looks[outputId] = next
      else delete this.data.looks[outputId]
      this.sendOutput(outputId, { type: 'fire', cueId: cue.id, goAt, actions })
    }
    this.data.standbyCueId = this.data.cues[index + 1]?.id ?? null
    console.log(`GO "${cue.name}" -> ${[...groups.keys()].join(', ') || 'no outputs'} @ ${goAt}`)
    this.commit({ arm: true })
  }

  private panic(): void {
    this.data.looks = {}
    console.log('PANIC')
    for (const conn of this.conns) {
      if (conn.role === 'output') this.send(conn, { type: 'panic' })
    }
    this.commit({ arm: true })
  }

  private setStandby(cueId: string): void {
    if (!this.data.cues.some((cue) => cue.id === cueId)) return
    if (this.data.standbyCueId === cueId) return
    this.data.standbyCueId = cueId
    this.commit({ arm: true })
  }

  private addCue(): void {
    const cue = { id: randomUUID(), name: 'New cue', continue: 'manual' as const, actions: [] }
    const hadStandby = !!this.data.standbyCueId
    this.data.cues.push(cue)
    if (!hadStandby) this.data.standbyCueId = cue.id
    this.commit({ arm: !hadStandby })
  }

  private deleteCue(cueId: string): void {
    const index = this.data.cues.findIndex((cue) => cue.id === cueId)
    if (index < 0) return
    this.data.cues.splice(index, 1)
    if (this.data.standbyCueId === cueId) {
      this.data.standbyCueId = this.data.cues[index]?.id ?? this.data.cues[index - 1]?.id ?? null
    }
    this.commit({ arm: true })
  }

  private moveCue(cueId: string, direction: 'up' | 'down'): void {
    const index = this.data.cues.findIndex((cue) => cue.id === cueId)
    const swap = direction === 'up' ? index - 1 : index + 1
    if (index < 0 || swap < 0 || swap >= this.data.cues.length) return
    const [cue] = this.data.cues.splice(index, 1)
    this.data.cues.splice(swap, 0, cue)
    this.commit()
  }

  private addAction(cueId: string, outputId: string, kind: CueAction['kind']): void {
    const cue = this.cue(cueId)
    if (!cue || !this.data.outputs.some((output) => output.id === outputId)) return
    const action: CueAction = { id: randomUUID(), outputId, kind }
    if (kind === 'video' || kind === 'audio') {
      action.loop = false
      action.volume = 1
    }
    cue.actions.push(action)
    this.commit({ arm: true })
  }

  private updateAction(cueId: string, actionId: string, patch: Extract<ClientMessage, { type: 'updateAction' }>['patch']): void {
    const cue = this.cue(cueId)
    const action = cue?.actions.find((item) => item.id === actionId)
    if (!cue || !action) return
    if (patch.kind && patch.kind !== action.kind) {
      action.kind = patch.kind
      delete action.src
      delete action.fileName
      if (action.kind === 'video' || action.kind === 'audio') {
        action.loop = false
        action.volume = 1
      } else {
        delete action.loop
        delete action.volume
      }
    }
    if (patch.outputId && this.data.outputs.some((output) => output.id === patch.outputId)) {
      action.outputId = patch.outputId
    }
    if ('src' in patch) {
      if (patch.src) action.src = patch.src
      else delete action.src
    }
    if ('fileName' in patch) {
      if (patch.fileName) action.fileName = patch.fileName
      else delete action.fileName
    }
    if (action.kind === 'video' || action.kind === 'audio') {
      if (typeof patch.loop === 'boolean') action.loop = patch.loop
      if (typeof patch.volume === 'number') action.volume = patch.volume
    }
    this.commit({ arm: true })
  }

  private removeAction(cueId: string, actionId: string): void {
    const cue = this.cue(cueId)
    if (!cue) return
    const before = cue.actions.length
    cue.actions = cue.actions.filter((action) => action.id !== actionId)
    if (cue.actions.length === before) return
    this.commit({ arm: true })
  }

  private removeOutput(outputId: string): void {
    if (!this.data.outputs.some((output) => output.id === outputId)) return
    this.data.outputs = this.data.outputs.filter((output) => output.id !== outputId)
    delete this.data.looks[outputId]
    for (const cue of this.data.cues) cue.actions = cue.actions.filter((action) => action.outputId !== outputId)
    this.commit({ arm: true })
  }

  private cue(cueId: string) {
    return this.data.cues.find((cue) => cue.id === cueId)
  }

  private actionsFor(outputId: string, cueId: string | null): CueAction[] {
    if (!cueId) return []
    return this.cue(cueId)?.actions.filter((action) => action.outputId === outputId) ?? []
  }

  private armStatus(conn: Conn, msg: Extract<ClientMessage, { type: 'armStatus' }>): void {
    if (conn.role !== 'output' || conn.outputId !== msg.outputId) return
    if (msg.cueId !== this.data.standbyCueId) return
    conn.armCueId = msg.cueId
    conn.armReady = msg.ready
    this.broadcastState()
  }

  private sendArm(conn: Conn): void {
    if (conn.role !== 'output' || !conn.outputId) return
    const cueId = this.data.standbyCueId
    const actions = this.actionsFor(conn.outputId, cueId)
    conn.armCueId = cueId
    conn.armReady = actions.length === 0
    this.send(conn, { type: 'arm', cueId, actions })
  }

  private armAll(): void {
    for (const conn of this.conns) this.sendArm(conn)
  }

  private commit(options: { arm?: boolean } = {}): void {
    this.revision += 1
    this.store.save()
    if (options.arm) this.armAll()
    this.broadcastState()
  }

  private armState(outputId: string): ArmState {
    const actions = this.actionsFor(outputId, this.data.standbyCueId)
    if (actions.length === 0) return 'holding'
    const conns = this.conns.filter((conn) => conn.role === 'output' && conn.outputId === outputId)
    if (conns.length === 0) return 'loading'
    const ready = conns.every((conn) => conn.armReady && conn.armCueId === this.data.standbyCueId)
    return ready ? 'armed' : 'loading'
  }

  snapshot(): { show: ShowFile; live: LiveSnapshot } {
    const looks: Record<string, OutputLook | null> = {}
    for (const output of this.data.outputs) looks[output.id] = this.data.looks[output.id] ?? null
    return {
      show: { name: this.data.name, outputs: this.data.outputs, cues: this.data.cues },
      live: {
        revision: this.revision,
        standbyCueId: this.data.standbyCueId,
        looks,
        controllers: this.conns
          .filter((conn) => conn.role === 'controller')
          .map((conn) => ({ id: conn.id, name: conn.name })),
        outputs: this.data.outputs.map((output) => ({
          outputId: output.id,
          clients: this.conns.filter((conn) => conn.role === 'output' && conn.outputId === output.id).length,
          arm: this.armState(output.id),
        })),
      },
    }
  }

  private broadcastState(): void {
    const { show, live } = this.snapshot()
    const msg: ServerMessage = { type: 'state', show, live, serverNow: Date.now() }
    for (const conn of this.conns) this.send(conn, msg)
  }

  private sendOutput(outputId: string, msg: ServerMessage): void {
    for (const conn of this.conns) {
      if (conn.role === 'output' && conn.outputId === outputId) this.send(conn, msg)
    }
  }

  private reject(conn: Conn, reason: string): void {
    this.send(conn, { type: 'rejected', reason })
  }

  private send(conn: Conn, msg: ServerMessage): void {
    if (conn.ws.readyState !== 1) return
    conn.ws.send(JSON.stringify(msg))
  }
}
