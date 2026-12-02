import { randomUUID } from 'node:crypto'
import {
  DEFAULT_FADE_MS,
  GO_LEAD_MS,
  actionSummary,
  followMaster,
  isCueTriggerAddress,
  isOscAddress,
  mediaKindsFor,
  midiBytes,
  midiPanicBytes,
  outputKindOf,
  parseClientMessage,
  reduceLook,
  type ArmState,
  type ClientMessage,
  type Cue,
  type CueAction,
  type LiveSnapshot,
  type MediaAsset,
  type MediaKind,
  type OscArg,
  type OutputDef,
  type OutputKind,
  type OutputLook,
  type PendingAuto,
  type ServerMessage,
  type ShowFile,
} from '../shared/protocol'
import {
  cueByOscToken,
  deleteCueIds,
  groupCueIds,
  moveCueIds,
  pasteCueList,
  placeCueIds,
  standbyAfterDelete,
  ungroupCueIds,
} from '../shared/cue-list'
import { showLog } from './log'
import { MidiBus } from './midi'
import { acceptOscPress, OscListener, OscSender, type OscInArg } from './osc'
import { type ProjectLibrary } from './projects'
import { readCueList } from './store'

const EDIT_TYPES = new Set<ClientMessage['type']>([
  'renameShow',
  'addOutput',
  'updateOutput',
  'renameOutput',
  'removeOutput',
  'addCue',
  'updateCue',
  'deleteCue',
  'deleteCues',
  'moveCue',
  'moveCues',
  'placeCues',
  'groupCues',
  'ungroupCues',
  'pasteCues',
  'addAction',
  'updateAction',
  'removeAction',
  'undo',
  'redo',
])

const HISTORY_LIMIT = 100

interface ActiveGroupRun {
  groupId: string
  nextCueId: string | null
  pending: PendingAuto | null
  timer: ReturnType<typeof setTimeout> | null
}

interface ShowEdit {
  name: string
  outputs: OutputDef[]
  cues: Cue[]
  library: MediaAsset[]
}

interface EditHistory {
  undo: ShowEdit[]
  redo: ShowEdit[]
  mark: string
}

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
  private autoTimer: ReturnType<typeof setTimeout> | null = null
  private fadeTimer: ReturnType<typeof setTimeout> | null = null
  private fadingUntil: number | null = null
  private pendingAuto: PendingAuto | null = null
  private readonly groupRuns = new Map<string, ActiveGroupRun>()
  private readonly deviceJobs: { timer: ReturnType<typeof setTimeout>; cueId: string }[] = []
  private readonly sent = new Map<string, string>()
  private readonly osc = new OscSender()
  private readonly oscIn = new OscListener((address, args) => this.onOsc(address, args))
  private readonly oscGap = new Map<string, number>()
  private readonly oscHeld = new Map<string, boolean>()
  private oscCueId: string | null = null
  /** Cues started with play or stop. Their "After this cue" action must not run. */
  private readonly soloPlay = new Set<string>()
  private readonly midi = new MidiBus()
  private midiPorts: string[] = []
  private midiWatch: ReturnType<typeof setInterval> | null = null
  private readonly histories = new Map<string, EditHistory>()

  constructor(private readonly store: ProjectLibrary) {
    this.midiPorts = this.midi.list()
    this.syncMidiPorts()
    this.midiWatch = setInterval(() => {
      const next = this.midi.list()
      if (next.length === this.midiPorts.length && next.every((name, index) => name === this.midiPorts[index])) return
      this.midiPorts = next
      this.syncMidiPorts()
      this.broadcastState()
    }, 2000)
    this.midiWatch.unref()
    this.noteProject()
    this.sweepMedia()
  }

  dispose(): void {
    this.clearAuto()
    this.clearGroupRuns()
    this.clearFade()
    this.clearDeviceTimers()
    if (this.midiWatch) clearInterval(this.midiWatch)
    this.midiWatch = null
    this.osc.close()
    this.oscIn.close()
    this.midi.closeAll()
  }

  /** Bind the cue-trigger listener. `null` leaves it off. `0` asks the OS for a port. */
  async openOsc(port: number | null): Promise<number> {
    if (port === null) return 0
    await this.oscIn.open(port)
    return this.oscIn.port
  }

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
    if (this.data.locked && EDIT_TYPES.has(msg.type)) {
      this.reject(conn, 'Show is locked')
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
      case 'playCue':
        this.playCueOnly(msg.cueId)
        return
      case 'stopCue':
        this.stopCue(msg.cueId)
        return
      case 'panic':
        this.panic()
        return
      case 'fadeStop':
        this.fadeStop()
        return
      case 'ended':
        this.ended(conn, msg)
        return
      case 'setLocked':
        this.setLocked(msg.locked)
        return
      case 'undo':
        this.undo()
        return
      case 'redo':
        this.redo()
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
        this.addOutput(msg.name, msg.kind)
        return
      case 'updateOutput':
        this.updateOutput(msg)
        return
      case 'renameOutput': {
        if (!msg.name) return this.reject(conn, 'Name is required')
        const output = this.data.outputs.find((item) => item.id === msg.outputId)
        if (!output) return
        output.name = msg.name
        this.commit()
        return
      }
      case 'removeOutput': {
        const reason = this.removeOutput(msg.outputId)
        if (reason) this.reject(conn, reason)
        return
      }
      case 'addCue':
        this.addCue()
        return
      case 'updateCue':
        this.updateCue(conn, msg)
        return
      case 'deleteCue':
        this.deleteCues([msg.cueId])
        return
      case 'deleteCues':
        this.deleteCues(msg.cueIds)
        return
      case 'moveCue':
        this.moveCues([msg.cueId], msg.direction)
        return
      case 'moveCues':
        this.moveCues(msg.cueIds, msg.direction)
        return
      case 'placeCues':
        this.placeCues(msg.cueIds, msg.targetId, msg.placement)
        return
      case 'groupCues':
        this.groupCues(msg.cueIds)
        return
      case 'ungroupCues':
        this.ungroupCues(msg.cueIds)
        return
      case 'pasteCues':
        this.pasteCues(msg.afterCueId, msg.cues)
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
      showLog.info(`controller joined: ${conn.name}`)
    } else {
      conn.role = 'output'
      conn.outputId = msg.outputId
      showLog.info(`output joined: ${msg.outputId}`)
      this.send(conn, { type: 'sync', look: this.data.looks[msg.outputId] ?? null })
      this.sendArm(conn)
    }
    this.broadcastState()
  }

  private go(cueId: string, scheduledGoAt?: number): void {
    if (this.data.standbyCueId !== cueId) {
      if (scheduledGoAt !== undefined && this.pendingAuto?.cueId === cueId) {
        this.clearAuto()
        this.broadcastState()
      }
      return
    }
    const index = this.data.cues.findIndex((cue) => cue.id === cueId)
    if (index < 0) return
    this.soloPlay.delete(cueId)
    // A GO while a follow is already waiting fires that cue and stops the chain.
    const interrupted = scheduledGoAt === undefined && this.pendingAuto !== null
    this.clearAuto()
    this.clearFade()
    const cue = this.data.cues[index]
    const goAt = scheduledGoAt ?? Date.now() + GO_LEAD_MS + (cue.preWaitMs ?? 0)
    const fired = this.dispatchCue(cue, goAt)
    const successorId = this.successorId(cue, index)
    this.data.standbyCueId = successorId
    if (!interrupted && successorId !== null && cue.continue === 'auto') {
      const nextPreWait = this.cue(successorId)?.preWaitMs ?? 0
      this.scheduleAuto(successorId, goAt + (cue.autoAfterMs ?? 0) + nextPreWait)
    } else if (!interrupted && successorId !== null && cue.continue === 'follow') {
      this.armFollow(cue, successorId)
    }
    showLog.info(`GO "${cue.name}" -> ${fired.join(', ') || 'no outputs'} @ ${goAt}`)
    this.commit({ arm: true })
  }

  /** Fire this cue's actions. Standby stays put, and After this cue does not run. A group starts its own sequence instead. */
  private playCueOnly(cueId: string): void {
    const cue = this.cue(cueId)
    if (!cue) return
    if (cue.role === 'group') {
      this.playGroup(cueId)
      return
    }
    const index = this.data.cues.findIndex((item) => item.id === cueId)
    this.soloPlay.add(cueId)
    const blocksNext = this.pendingIsAfter(cueId, index)
    if (blocksNext) this.clearAuto()
    const groupHeld = this.silenceGroupAfter(cueId)
    this.clearFade()
    const goAt = Date.now() + GO_LEAD_MS + (cue.preWaitMs ?? 0)
    const fired = this.dispatchCue(cue, goAt)
    showLog.info(`PLAY "${cue.name}" -> ${fired.join(', ') || 'no outputs'} @ ${goAt}`)
    this.commit({ arm: blocksNext || groupHeld })
  }

  /** Cut this cue's outputs. Standby stays put, and After this cue does not run. Stopping a group ends only that group's sequence. */
  private stopCue(cueId: string): void {
    const cue = this.cue(cueId)
    if (!cue) return
    if (cue.role === 'group') {
      this.stopGroup(cue)
      return
    }
    const outputIds = Object.entries(this.data.looks)
      .filter(([, look]) => look?.cueId === cueId)
      .map(([outputId]) => outputId)
    const index = this.data.cues.findIndex((item) => item.id === cueId)
    this.soloPlay.add(cueId)
    const blocksNext = this.pendingIsAfter(cueId, index)
    if (blocksNext) this.clearAuto()
    const groupHeld = this.silenceGroupAfter(cueId)
    if (!outputIds.length) {
      if (groupHeld) this.commit()
      return
    }
    this.clearDeviceTimers(cueId)
    for (const outputId of outputIds) {
      delete this.data.looks[outputId]
      this.sent.delete(outputId)
      const output = this.data.outputs.find((item) => item.id === outputId)
      if (!output) continue
      if (outputKindOf(output) === 'screen') this.sendOutput(outputId, { type: 'panic' })
      else if (outputKindOf(output) === 'midi' && output.midiPort && this.midiPorts.includes(output.midiPort)) {
        for (const message of midiPanicBytes()) this.midi.send(output.midiPort, message)
      }
    }
    showLog.info(`STOP "${cue.name}"`)
    this.commit({ arm: true })
  }

  private dispatchCue(cue: Cue, goAt: number): string[] {
    const groups = new Map<string, CueAction[]>()
    const sources = cue.role === 'group' ? this.data.cues.filter((item) => item.parentId === cue.id) : [cue]
    for (const source of sources) for (const action of source.actions) {
      const output = this.data.outputs.find((item) => item.id === action.outputId)
      if (!output || !mediaKindsFor(outputKindOf(output)).includes(action.kind)) continue
      const list = groups.get(action.outputId) ?? []
      list.push(action)
      groups.set(action.outputId, list)
    }
    const fired: string[] = []
    for (const [outputId, actions] of groups) {
      const output = this.data.outputs.find((item) => item.id === outputId)
      if (!output) continue
      fired.push(output.name)
      const kind = outputKindOf(output)
      if (kind === 'osc') {
        this.fireOsc(cue.id, output, actions, goAt)
        continue
      }
      if (kind === 'midi') {
        this.fireMidi(cue.id, output, actions, goAt)
        continue
      }
      const next = reduceLook(this.data.looks[outputId] ?? null, cue.id, goAt, actions)
      if (next) this.data.looks[outputId] = next
      else delete this.data.looks[outputId]
      this.sendOutput(outputId, { type: 'fire', cueId: cue.id, goAt, actions })
    }
    return fired
  }

  private panic(): void {
    this.clearAuto()
    this.clearGroupRuns()
    this.clearFade()
    this.clearDeviceTimers()
    this.data.looks = {}
    this.sent.clear()
    for (const output of this.data.outputs) {
      if (outputKindOf(output) !== 'midi' || !output.midiPort || !this.midiPorts.includes(output.midiPort)) continue
      for (const message of midiPanicBytes()) this.midi.send(output.midiPort, message)
    }
    showLog.warn('PANIC')
    for (const conn of this.conns) {
      if (conn.role === 'output') this.send(conn, { type: 'panic' })
    }
    this.commit({ arm: true })
  }

  private fadeStop(): void {
    if (this.fadingUntil !== null && this.fadingUntil > Date.now()) {
      this.panic()
      return
    }
    const ms = this.fadeDuration()
    if (ms <= 0) {
      this.panic()
      return
    }
    this.clearAuto()
    this.clearGroupRuns()
    this.clearDeviceTimers()
    const doneAt = Date.now() + ms
    this.fadingUntil = doneAt
    showLog.info(`FADE ${ms}ms`)
    for (const conn of this.conns) {
      if (conn.role === 'output') this.send(conn, { type: 'fadeOut', doneAt })
    }
    this.fadeTimer = setTimeout(() => {
      this.fadeTimer = null
      this.finishFade()
    }, ms)
    this.revision += 1
    this.broadcastState()
  }

  private finishFade(): void {
    if (this.fadingUntil === null) return
    this.fadingUntil = null
    this.data.looks = {}
    showLog.info('FADE done')
    for (const conn of this.conns) {
      if (conn.role === 'output') this.send(conn, { type: 'panic' })
    }
    this.commit({ arm: true })
  }

  private fadeDuration(): number {
    let max = 0
    let any = false
    for (const look of Object.values(this.data.looks)) {
      if (!look) continue
      any = true
      max = Math.max(max, look.visual?.fadeOutMs ?? 0, look.audio?.fadeOutMs ?? 0)
    }
    return any ? max || DEFAULT_FADE_MS : 0
  }

  private ended(conn: Conn, msg: Extract<ClientMessage, { type: 'ended' }>): void {
    if (conn.role !== 'output' || !conn.outputId) return
    if (this.soloPlay.has(msg.cueId)) return
    const pending = this.pendingAuto
    if (pending?.followCueId === msg.cueId && pending.followActionId === msg.actionId) {
      const action = this.cue(pending.followCueId)?.actions.find((item) => item.id === msg.actionId)
      if (action && action.outputId === conn.outputId) {
        const nextPreWait = this.cue(pending.cueId)?.preWaitMs ?? 0
        this.go(pending.cueId, Date.now() + GO_LEAD_MS + nextPreWait)
        return
      }
    }
    for (const run of this.groupRuns.values()) {
      const follow = run.pending
      if (!follow?.followCueId || follow.followCueId !== msg.cueId || follow.followActionId !== msg.actionId) continue
      const action = this.cue(follow.followCueId)?.actions.find((item) => item.id === msg.actionId)
      if (!action || action.outputId !== conn.outputId) continue
      const nextPreWait = this.cue(follow.cueId)?.preWaitMs ?? 0
      this.fireGroupCue(run.groupId, follow.cueId, Date.now() + GO_LEAD_MS + nextPreWait)
      return
    }
  }

  private setLocked(locked: boolean): void {
    if (!!this.data.locked === locked) return
    this.data.locked = locked
    showLog.info(locked ? 'SHOW locked' : 'SHOW unlocked')
    this.commit()
  }

  private setStandby(cueId: string): void {
    const cue = this.data.cues.find((item) => item.id === cueId)
    if (!cue) return
    if (this.data.standbyCueId === cueId) return
    showLog.info(`Standby "${cue.name}"`)
    this.clearAuto()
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

  private deleteCues(ids: string[]): void {
    if (!this.data.cues.some((cue) => ids.includes(cue.id))) return
    const drop = new Set(ids)
    for (const cue of this.data.cues) {
      if (cue.role === 'group' && drop.has(cue.id)) {
        for (const child of this.data.cues) if (child.parentId === cue.id) drop.add(child.id)
      }
    }
    const cancelFollow =
      (!!this.data.standbyCueId && drop.has(this.data.standbyCueId)) || (!!this.pendingAuto && drop.has(this.pendingAuto.cueId))
    const standby = standbyAfterDelete(this.data.cues, [...drop], this.data.standbyCueId)
    this.data.cues = deleteCueIds(this.data.cues, [...drop])
    if (!this.data.standbyCueId || drop.has(this.data.standbyCueId) || !this.data.cues.some((cue) => cue.id === this.data.standbyCueId)) {
      this.data.standbyCueId = standby && this.data.cues.some((cue) => cue.id === standby) ? standby : (this.data.cues[0]?.id ?? null)
    }
    if (cancelFollow) this.clearAuto()
    for (const id of drop) this.clearGroupRun(id)
    this.commit({ arm: true })
  }

  private groupCues(ids: string[]): void {
    const groupId = randomUUID()
    const removedGroups = new Set(ids.filter((id) => this.cue(id)?.role === 'group'))
    const next = groupCueIds(this.data.cues, ids, groupId)
    if (!next) return
    if (this.data.standbyCueId && removedGroups.has(this.data.standbyCueId)) this.data.standbyCueId = groupId
    for (const id of removedGroups) this.clearGroupRun(id)
    this.data.cues = next
    this.commit()
  }

  private ungroupCues(ids: string[]): void {
    const groups = ids.filter((id) => this.cue(id)?.role === 'group')
    if (groups.length === 0) return
    for (const id of groups) this.clearGroupRun(id)
    let standby = this.data.standbyCueId
    if (standby && groups.includes(standby)) standby = this.data.cues.find((cue) => cue.parentId === standby)?.id ?? null
    this.data.cues = ungroupCueIds(this.data.cues, groups)
    if (standby && this.data.cues.some((cue) => cue.id === standby)) this.data.standbyCueId = standby
    else if (!this.data.cues.some((cue) => cue.id === this.data.standbyCueId)) this.data.standbyCueId = this.data.cues[0]?.id ?? null
    this.commit({ arm: true })
  }

  private pasteCues(afterCueId: string | null, cues: Cue[]): void {
    const incoming = readCueList(cues, this.data.outputs)
    if (incoming.length === 0) return
    const next = pasteCueList(this.data.cues, afterCueId, incoming, () => randomUUID())
    if (next.ids.length === 0) return
    this.data.cues = next.cues
    this.commit()
  }

  private updateCue(conn: Conn, msg: Extract<ClientMessage, { type: 'updateCue' }>): void {
    const cue = this.cue(msg.cueId)
    if (!cue) return
    if (msg.name !== undefined) {
      if (!msg.name) {
        this.reject(conn, 'Name is required')
        return
      }
      cue.name = msg.name
    }
    if (msg.continue) cue.continue = msg.continue
    if (typeof msg.autoAfterMs === 'number') cue.autoAfterMs = msg.autoAfterMs
    if (typeof msg.preWaitMs === 'number') cue.preWaitMs = msg.preWaitMs
    if (msg.note !== undefined) {
      if (msg.note) cue.note = msg.note
      else delete cue.note
    }
    if (msg.followActionId === null) delete cue.followActionId
    else if (typeof msg.followActionId === 'string' && cue.actions.some((action) => action.id === msg.followActionId)) {
      cue.followActionId = msg.followActionId
    }
    if (msg.loopToCueId === null) delete cue.loopToCueId
    else if (typeof msg.loopToCueId === 'string' && this.data.cues.some((item) => item.id === msg.loopToCueId)) {
      cue.loopToCueId = msg.loopToCueId
    }
    if (typeof msg.collapsed === 'boolean') {
      if (msg.collapsed) cue.collapsed = true
      else delete cue.collapsed
    }
    if (msg.oscTrigger === null) delete cue.oscTrigger
    else if (typeof msg.oscTrigger === 'string' && isCueTriggerAddress(msg.oscTrigger)) cue.oscTrigger = msg.oscTrigger
    if (typeof msg.oscTriggerStandby === 'boolean') {
      if (msg.oscTriggerStandby) cue.oscTriggerStandby = true
      else delete cue.oscTriggerStandby
    }
    this.commit()
  }

  private onOsc(address: string, args: OscInArg[]): void {
    const path = address.trim().replace(/\/+$/, '')
    if (!path.startsWith('/')) return
    if (path === '/synclab/go' || path === '/go') {
      if (!acceptOscPress(this.oscGap, this.oscHeld, path, args)) return
      const cueId = this.data.standbyCueId
      if (!cueId) return
      showLog.info(`OSC ${path} GO`)
      this.oscCueId = cueId
      this.go(cueId)
      return
    }
    if (path === '/synclab/panic' || path === '/panic') {
      if (!acceptOscPress(this.oscGap, this.oscHeld, path, args)) return
      showLog.info(`OSC ${path} PANIC`)
      this.panic()
      return
    }
    const fromPath = cueFromOscPath(this.data.cues, path)
    if (fromPath) {
      if (!acceptOscPress(this.oscGap, this.oscHeld, path, args)) return
      showLog.info(`OSC ${path} "${fromPath.name}"`)
      this.oscCueId = fromPath.id
      this.fireCue(fromPath.id)
      return
    }
    if (path === '/synclab/cue') {
      if (!acceptOscPress(this.oscGap, this.oscHeld, path, args)) return
      const cue = cueFromOscArgs(this.data.cues, args)
      if (!cue) return
      showLog.info(`OSC ${path} "${cue.name}"`)
      this.oscCueId = cue.id
      this.fireCue(cue.id)
      return
    }
    const custom = this.data.cues.find((cue) => cue.oscTrigger === path)
    if (!custom) return
    if (!acceptOscPress(this.oscGap, this.oscHeld, path, args)) return
    showLog.info(`OSC ${path} "${custom.name}"`)
    this.oscCueId = custom.id
    if (custom.oscTriggerStandby) this.fireCue(custom.id)
    else this.playCueOnly(custom.id)
  }

  /** Move standby onto this cue when needed, then fire it. */
  private fireCue(cueId: string): void {
    if (!this.data.cues.some((cue) => cue.id === cueId)) return
    if (this.data.standbyCueId !== cueId) {
      this.clearAuto()
      this.data.standbyCueId = cueId
    }
    this.go(cueId)
  }

  private moveCues(ids: string[], direction: 'up' | 'down'): void {
    const next = moveCueIds(this.data.cues, ids, direction)
    if (next.every((cue, index) => cue.id === this.data.cues[index]?.id)) return
    this.data.cues = next
    this.commit()
  }

  private placeCues(ids: string[], targetId: string, placement: 'before' | 'after' | 'into'): void {
    const next = placeCueIds(this.data.cues, ids, targetId, placement)
    if (
      next.length === this.data.cues.length &&
      next.every((cue, index) => cue.id === this.data.cues[index]?.id && cue.parentId === this.data.cues[index]?.parentId)
    ) {
      return
    }
    this.data.cues = next
    this.commit()
  }

  private addOutput(name: string, kind: OutputKind): void {
    const output: OutputDef = { id: randomUUID(), name, kind }
    if (kind === 'osc') {
      output.host = '127.0.0.1'
      output.port = 8000
    }
    this.data.outputs.push(output)
    this.commit()
  }

  private updateOutput(msg: Extract<ClientMessage, { type: 'updateOutput' }>): void {
    const output = this.data.outputs.find((item) => item.id === msg.outputId)
    if (!output) return
    const kind = outputKindOf(output)
    let changed = false
    if (kind === 'osc') {
      if (msg.host !== undefined && msg.host !== output.host) {
        output.host = msg.host
        changed = true
      }
      if (msg.port !== undefined && msg.port !== output.port) {
        output.port = msg.port
        changed = true
      }
    }
    if (kind === 'midi' && msg.midiPort !== undefined) {
      if (msg.midiPort && output.midiPort !== msg.midiPort) {
        output.midiPort = msg.midiPort
        changed = true
      } else if (!msg.midiPort && output.midiPort) {
        delete output.midiPort
        changed = true
      }
    }
    if (changed) this.commit({ arm: true })
  }

  private addAction(cueId: string, outputId: string, kind: CueAction['kind']): void {
    const cue = this.cue(cueId)
    const output = this.data.outputs.find((item) => item.id === outputId)
    if (!cue || cue.role === 'group' || !output || !mediaKindsFor(outputKindOf(output)).includes(kind)) return
    const action: CueAction = { id: randomUUID(), outputId, kind }
    this.applyKindDefaults(action)
    cue.actions.push(action)
    this.commit({ arm: true })
  }

  private updateAction(cueId: string, actionId: string, patch: Extract<ClientMessage, { type: 'updateAction' }>['patch']): void {
    const cue = this.cue(cueId)
    const action = cue?.actions.find((item) => item.id === actionId)
    if (!cue || !action) return
    if (patch.outputId) {
      const output = this.data.outputs.find((item) => item.id === patch.outputId)
      if (output) {
        action.outputId = output.id
        if (!mediaKindsFor(outputKindOf(output)).includes(action.kind)) this.applyKindDefaults(action, mediaKindsFor(outputKindOf(output))[0])
      }
    }
    const output = this.data.outputs.find((item) => item.id === action.outputId)
    if (patch.kind && patch.kind !== action.kind && output && mediaKindsFor(outputKindOf(output)).includes(patch.kind)) {
      this.applyKindDefaults(action, patch.kind)
    }
    if (action.kind === 'image' || action.kind === 'video' || action.kind === 'audio' || action.kind === 'webpage') {
      if ('src' in patch) {
        if (patch.src) action.src = patch.src
        else delete action.src
      }
      if ('fileName' in patch) {
        if (patch.fileName) action.fileName = patch.fileName
        else delete action.fileName
      }
    }
    if (action.kind === 'video' || action.kind === 'audio') {
      if (typeof patch.loop === 'boolean') action.loop = patch.loop
      if (typeof patch.volume === 'number') action.volume = patch.volume
    }
    if (action.kind === 'fade') {
      if (typeof patch.volume === 'number') action.volume = patch.volume
      if (typeof patch.durationMs === 'number') action.durationMs = patch.durationMs
    }
    if (action.kind === 'title' && typeof patch.titleText === 'string') action.titleText = patch.titleText
    if (action.kind === 'image' || action.kind === 'video' || action.kind === 'audio' || action.kind === 'webpage' || action.kind === 'title' || action.kind === 'blackout') {
      if (typeof patch.fadeInMs === 'number') action.fadeInMs = patch.fadeInMs
      if (typeof patch.fadeOutMs === 'number') action.fadeOutMs = patch.fadeOutMs
      if (patch.fadeOthers === true) action.fadeOthers = true
      else if (patch.fadeOthers === false) delete action.fadeOthers
    }
    if (action.kind === 'osc') {
      if (patch.oscAddress && isOscAddress(patch.oscAddress)) action.oscAddress = patch.oscAddress
      if (Array.isArray(patch.oscArgs)) action.oscArgs = patch.oscArgs
    }
    if (action.kind === 'midi') {
      if (patch.midiMessage) action.midiMessage = patch.midiMessage
      if (typeof patch.midiChannel === 'number') action.midiChannel = patch.midiChannel
      if (typeof patch.midiData1 === 'number') action.midiData1 = patch.midiData1
      if (typeof patch.midiData2 === 'number') action.midiData2 = patch.midiData2
    }
    this.commit({ arm: true })
  }

  private removeAction(cueId: string, actionId: string): void {
    const cue = this.cue(cueId)
    if (!cue) return
    const before = cue.actions.length
    cue.actions = cue.actions.filter((action) => action.id !== actionId)
    if (cue.actions.length === before) return
    if (cue.followActionId && !cue.actions.some((action) => action.id === cue.followActionId)) delete cue.followActionId
    this.commit({ arm: true })
  }

  private removeOutput(outputId: string): string | null {
    if (!this.data.outputs.some((output) => output.id === outputId)) return null
    const used = this.data.cues.some((cue) => cue.actions.some((action) => action.outputId === outputId))
    if (used) return 'That output is still used in a cue'
    this.data.outputs = this.data.outputs.filter((output) => output.id !== outputId)
    delete this.data.looks[outputId]
    this.sent.delete(outputId)
    this.commit({ arm: true })
    return null
  }

  private applyKindDefaults(action: CueAction, kind: MediaKind = action.kind): void {
    action.kind = kind
    delete action.src
    delete action.fileName
    delete action.loop
    delete action.volume
    delete action.oscAddress
    delete action.oscArgs
    delete action.midiMessage
    delete action.midiChannel
    delete action.midiData1
    delete action.midiData2
    delete action.fadeInMs
    delete action.fadeOutMs
    delete action.fadeOthers
    delete action.durationMs
    delete action.titleText
    if (kind === 'video' || kind === 'audio') {
      action.loop = false
      action.volume = 1
    }
    if (kind === 'fade') {
      action.volume = 0
      action.durationMs = DEFAULT_FADE_MS
    }
    if (kind === 'title') action.titleText = 'Title'
    if (kind === 'osc') {
      action.oscAddress = '/cue'
      action.oscArgs = [{ type: 'i', value: 1 }]
    }
    if (kind === 'midi') {
      action.midiMessage = 'noteOn'
      action.midiChannel = 1
      action.midiData1 = 60
      action.midiData2 = 127
    }
  }

  private fireOsc(cueId: string, output: OutputDef, actions: CueAction[], goAt: number): void {
    this.sent.set(output.id, actions.map(actionSummary).join(' · '))
    const host = output.host
    const port = output.port
    if (!host || !port) return
    const jobs = actions.flatMap((action) => {
      if (action.kind !== 'osc' || !action.oscAddress || !isOscAddress(action.oscAddress)) return []
      const args: OscArg[] = (action.oscArgs ?? []).map((arg) => ({ ...arg }))
      return [{ address: action.oscAddress, args }]
    })
    this.atGo(cueId, goAt, () => {
      for (const job of jobs) this.osc.send(host, port, job.address, job.args)
    })
  }

  private fireMidi(cueId: string, output: OutputDef, actions: CueAction[], goAt: number): void {
    this.sent.set(output.id, actions.map(actionSummary).join(' · '))
    const portName = output.midiPort
    if (!portName) return
    const messages = actions.flatMap((action) => {
      const bytes = midiBytes(action)
      return bytes ? [bytes] : []
    })
    this.atGo(cueId, goAt, () => {
      for (const message of messages) this.midi.send(portName, message)
    })
  }

  private atGo(cueId: string, goAt: number, run: () => void): void {
    const delay = goAt - Date.now()
    if (delay <= 0) {
      run()
      return
    }
    const job = { cueId, timer: setTimeout(() => {
      const index = this.deviceJobs.indexOf(job)
      if (index >= 0) this.deviceJobs.splice(index, 1)
      run()
    }, delay) }
    this.deviceJobs.push(job)
  }

  private clearDeviceTimers(cueId?: string): void {
    const keep: { timer: ReturnType<typeof setTimeout>; cueId: string }[] = []
    for (const job of this.deviceJobs) {
      if (cueId && job.cueId !== cueId) {
        keep.push(job)
        continue
      }
      clearTimeout(job.timer)
    }
    this.deviceJobs.length = 0
    if (keep.length) this.deviceJobs.push(...keep)
  }

  private syncMidiPorts(): void {
    const wanted = new Set<string>()
    for (const output of this.data.outputs) {
      if (outputKindOf(output) === 'midi' && output.midiPort && this.midiPorts.includes(output.midiPort)) wanted.add(output.midiPort)
    }
    this.midi.retain(wanted)
  }

  private cue(cueId: string) {
    return this.data.cues.find((cue) => cue.id === cueId)
  }

  /** True when a queued auto or follow would run this cue or a cue after it. */
  private pendingIsAfter(cueId: string, index: number): boolean {
    const pending = this.pendingAuto
    if (!pending) return false
    if (pending.followCueId === cueId || pending.cueId === cueId) return true
    if (index < 0) return false
    const pendingAt = this.data.cues.findIndex((item) => item.id === pending.cueId)
    return pendingAt > index
  }

  /** Play walks this group's cues in order. Each cue's After this cue stays inside the group, and other groups keep their own sequences. */
  private playGroup(groupId: string): void {
    const kids = this.childrenOf(groupId)
    if (kids.length === 0) return
    const run = this.groupRuns.get(groupId)
    if (run?.pending && kids.some((cue) => cue.id === run.pending?.cueId)) {
      this.fireGroupCue(groupId, run.pending.cueId)
      return
    }
    if (run?.nextCueId && kids.some((cue) => cue.id === run.nextCueId)) {
      this.fireGroupCue(groupId, run.nextCueId)
      return
    }
    this.fireGroupCue(groupId, kids[0].id)
  }

  private fireGroupCue(groupId: string, cueId: string, scheduledGoAt?: number): void {
    const cue = this.cue(cueId)
    if (!cue || cue.parentId !== groupId) {
      this.clearGroupRun(groupId)
      this.commit()
      return
    }
    if (scheduledGoAt !== undefined && this.groupRuns.get(groupId)?.pending?.cueId !== cueId) return
    this.clearGroupTimer(groupId)
    this.soloPlay.delete(cueId)
    const goAt = scheduledGoAt ?? Date.now() + GO_LEAD_MS + (cue.preWaitMs ?? 0)
    const fired = this.dispatchCue(cue, goAt)
    const successorId = this.successorInGroup(cue)
    if (!successorId) this.clearGroupRun(groupId)
    else if (cue.continue === 'auto') {
      const nextPreWait = this.cue(successorId)?.preWaitMs ?? 0
      this.armGroupAuto(groupId, successorId, goAt + (cue.autoAfterMs ?? 0) + nextPreWait)
    } else if (cue.continue === 'follow') this.armGroupFollow(groupId, cue, successorId)
    else this.groupRuns.set(groupId, { groupId, nextCueId: successorId, pending: null, timer: null })
    showLog.info(`GROUP "${this.cue(groupId)?.name ?? groupId}" "${cue.name}" -> ${fired.join(', ') || 'no outputs'} @ ${goAt}`)
    this.commit()
  }

  private stopGroup(cue: Cue): void {
    this.clearGroupRun(cue.id)
    const owned = new Set([cue.id, ...this.childrenOf(cue.id).map((item) => item.id)])
    const outputIds = Object.entries(this.data.looks)
      .filter(([, look]) => !!look && owned.has(look.cueId))
      .map(([outputId]) => outputId)
    for (const id of owned) this.clearDeviceTimers(id)
    for (const outputId of outputIds) {
      delete this.data.looks[outputId]
      this.sent.delete(outputId)
      const output = this.data.outputs.find((item) => item.id === outputId)
      if (!output) continue
      if (outputKindOf(output) === 'screen') this.sendOutput(outputId, { type: 'panic' })
      else if (outputKindOf(output) === 'midi' && output.midiPort && this.midiPorts.includes(output.midiPort)) {
        for (const message of midiPanicBytes()) this.midi.send(output.midiPort, message)
      }
    }
    showLog.info(`STOP "${cue.name}"`)
    this.commit({ arm: true })
  }

  private childrenOf(groupId: string): Cue[] {
    return this.data.cues.filter((item) => item.parentId === groupId)
  }

  /** Next cue in the same group. A loop or follow target outside the group ends the sequence. */
  private successorInGroup(cue: Cue): string | null {
    if (!cue.parentId || cue.continue === 'manual') {
      if (!cue.parentId) return null
      const kids = this.childrenOf(cue.parentId)
      const index = kids.findIndex((item) => item.id === cue.id)
      return kids[index + 1]?.id ?? null
    }
    if (cue.loopToCueId) {
      if (cue.loopToCueId === cue.id) return cue.id
      const target = this.cue(cue.loopToCueId)
      if (target?.parentId === cue.parentId) return target.id
      return null
    }
    const kids = this.childrenOf(cue.parentId)
    const index = kids.findIndex((item) => item.id === cue.id)
    return kids[index + 1]?.id ?? null
  }

  /** Cancel this group's queued After this cue when Play or Stop hits the cue that would have caused it. */
  private silenceGroupAfter(cueId: string): boolean {
    const cue = this.cue(cueId)
    if (!cue?.parentId) return false
    const run = this.groupRuns.get(cue.parentId)
    if (!run?.pending) return false
    const kids = this.childrenOf(cue.parentId)
    const index = kids.findIndex((item) => item.id === cueId)
    const pendingAt = kids.findIndex((item) => item.id === run.pending?.cueId)
    const blocks = run.pending.followCueId === cueId || run.pending.cueId === cueId || (index >= 0 && pendingAt > index)
    if (!blocks) return false
    this.clearGroupTimer(cue.parentId)
    const nextCueId = run.pending.cueId
    run.pending = null
    run.nextCueId = kids.some((item) => item.id === nextCueId) ? nextCueId : null
    if (!run.nextCueId) this.groupRuns.delete(cue.parentId)
    return true
  }

  private armGroupAuto(groupId: string, cueId: string, goAt: number): void {
    this.clearGroupTimer(groupId)
    const delay = Math.max(0, goAt - GO_LEAD_MS - Date.now())
    const timer = setTimeout(() => {
      const run = this.groupRuns.get(groupId)
      if (run?.timer === timer) run.timer = null
      this.fireGroupCue(groupId, cueId, goAt)
    }, delay)
    this.groupRuns.set(groupId, { groupId, nextCueId: cueId, pending: { cueId, goAt }, timer })
  }

  private armGroupFollow(groupId: string, cue: Cue, successorId: string): void {
    this.clearGroupTimer(groupId)
    const master = followMaster(cue)
    if (!master) {
      this.groupRuns.set(groupId, { groupId, nextCueId: successorId, pending: null, timer: null })
      return
    }
    this.groupRuns.set(groupId, {
      groupId,
      nextCueId: successorId,
      pending: { cueId: successorId, goAt: 0, followCueId: cue.id, followActionId: master.id },
      timer: null,
    })
  }

  private clearGroupTimer(groupId: string): void {
    const run = this.groupRuns.get(groupId)
    if (!run?.timer) return
    clearTimeout(run.timer)
    run.timer = null
  }

  private clearGroupRun(groupId: string): void {
    this.clearGroupTimer(groupId)
    this.groupRuns.delete(groupId)
  }

  private clearGroupRuns(): void {
    for (const groupId of [...this.groupRuns.keys()]) this.clearGroupRun(groupId)
  }

  private pruneGroupRuns(): void {
    for (const groupId of [...this.groupRuns.keys()]) {
      const run = this.groupRuns.get(groupId)
      const group = this.cue(groupId)
      if (!run || !group || group.role !== 'group') {
        this.clearGroupRun(groupId)
        continue
      }
      const kids = new Set(this.childrenOf(groupId).map((cue) => cue.id))
      if (run.pending && !kids.has(run.pending.cueId)) {
        this.clearGroupTimer(groupId)
        run.pending = null
      }
      if (run.nextCueId && !kids.has(run.nextCueId)) run.nextCueId = null
      if (!run.pending && !run.nextCueId) this.clearGroupRun(groupId)
    }
  }

  private successorId(cue: Cue, index: number): string | null {
    if (cue.continue !== 'manual' && cue.loopToCueId) {
      const target = this.cue(cue.loopToCueId)
      if (target) return target.id
    }
    if (cue.role === 'group') {
      let next = index + 1
      while (this.data.cues[next]?.parentId === cue.id) next += 1
      return this.data.cues[next]?.id ?? null
    }
    return this.data.cues[index + 1]?.id ?? null
  }

  private clearAuto(): void {
    if (this.autoTimer) clearTimeout(this.autoTimer)
    this.autoTimer = null
    this.pendingAuto = null
  }

  private clearFade(): void {
    if (this.fadeTimer) clearTimeout(this.fadeTimer)
    this.fadeTimer = null
    this.fadingUntil = null
  }

  private armFollow(cue: Cue, successorId: string): void {
    this.clearAuto()
    const master = followMaster(cue)
    if (!master) return
    this.pendingAuto = { cueId: successorId, goAt: 0, followCueId: cue.id, followActionId: master.id }
  }

  private scheduleAuto(cueId: string, goAt: number): void {
    this.clearAuto()
    this.pendingAuto = { cueId, goAt }
    const delay = Math.max(0, goAt - GO_LEAD_MS - Date.now())
    this.autoTimer = setTimeout(() => {
      this.autoTimer = null
      this.go(cueId, goAt)
    }, delay)
  }

  private actionsFor(outputId: string, cueId: string | null): CueAction[] {
    if (!cueId) return []
    const cue = this.cue(cueId)
    if (!cue) return []
    const sources = cue.role === 'group' ? this.data.cues.filter((item) => item.parentId === cue.id) : [cue]
    return sources.flatMap((item) => item.actions.filter((action) => action.outputId === outputId))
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

  private commit(options: { arm?: boolean; history?: boolean } = {}): void {
    this.pruneGroupRuns()
    if (options.history !== false) this.rememberEdit()
    this.revision += 1
    this.store.save()
    this.syncMidiPorts()
    if (options.arm) this.armAll()
    this.broadcastState()
  }

  private noteProject(): void {
    const id = this.store.activeId
    const key = JSON.stringify(this.editSnapshot())
    const existing = this.histories.get(id)
    if (!existing) {
      this.histories.set(id, { undo: [], redo: [], mark: key })
      return
    }
    if (existing.undo.length === 0 && existing.redo.length === 0) existing.mark = key
  }

  private editSnapshot(): ShowEdit {
    return {
      name: this.data.name,
      outputs: structuredClone(this.data.outputs),
      cues: structuredClone(this.data.cues),
      library: structuredClone(this.data.library),
    }
  }

  private rememberEdit(): void {
    const hist = this.histories.get(this.store.activeId)
    if (!hist) return
    const next = this.editSnapshot()
    const key = JSON.stringify(next)
    if (key === hist.mark) return
    hist.undo.push(JSON.parse(hist.mark) as ShowEdit)
    const forgot = hist.redo.length > 0 || hist.undo.length > HISTORY_LIMIT
    hist.redo = []
    if (hist.undo.length > HISTORY_LIMIT) hist.undo.splice(0, hist.undo.length - HISTORY_LIMIT)
    hist.mark = key
    if (forgot) this.sweepMedia()
  }

  private undo(): void {
    const hist = this.histories.get(this.store.activeId)
    const prev = hist?.undo.pop()
    if (!hist || !prev) return
    hist.redo.push(this.editSnapshot())
    this.applyEdit(prev)
    hist.mark = JSON.stringify(this.editSnapshot())
    this.sweepMedia()
    this.commit({ arm: true, history: false })
  }

  private redo(): void {
    const hist = this.histories.get(this.store.activeId)
    const next = hist?.redo.pop()
    if (!hist || !next) return
    hist.undo.push(this.editSnapshot())
    this.applyEdit(next)
    hist.mark = JSON.stringify(this.editSnapshot())
    this.sweepMedia()
    this.commit({ arm: true, history: false })
  }

  private applyEdit(edit: ShowEdit): void {
    const next = structuredClone(edit)
    this.data.name = next.name
    this.data.outputs = next.outputs
    this.data.cues = next.cues
    this.data.library = next.library
    if (!this.data.cues.some((cue) => cue.id === this.data.standbyCueId)) {
      this.data.standbyCueId = this.data.cues[0]?.id ?? null
    }
    for (const outputId of Object.keys(this.data.looks)) {
      if (!this.data.outputs.some((output) => output.id === outputId)) delete this.data.looks[outputId]
    }
    const srcs = new Set<string>()
    this.collectSrcs(next, srcs)
    this.collectLookSrcs(srcs)
    this.store.restoreParked(srcs)
  }

  private collectSrcs(edit: ShowEdit, into: Set<string>): void {
    for (const asset of edit.library) if (asset.src.startsWith('/media/')) into.add(asset.src)
    for (const cue of edit.cues) {
      for (const action of cue.actions) {
        if (action.src?.startsWith('/media/')) into.add(action.src)
      }
    }
  }

  private collectLookSrcs(into: Set<string>): void {
    for (const look of Object.values(this.data.looks)) {
      if (look?.visual?.src?.startsWith('/media/')) into.add(look.visual.src)
      if (look?.audio?.src?.startsWith('/media/')) into.add(look.audio.src)
    }
  }

  private sweepMedia(): void {
    const hist = this.histories.get(this.store.activeId)
    const keep = new Set<string>()
    this.collectSrcs(this.editSnapshot(), keep)
    if (hist) {
      for (const edit of hist.undo) this.collectSrcs(edit, keep)
      for (const edit of hist.redo) this.collectSrcs(edit, keep)
    }
    this.collectLookSrcs(keep)
    this.store.sweepParked(keep)
  }

  private armState(outputId: string): ArmState {
    const output = this.data.outputs.find((item) => item.id === outputId)
    const actions = this.actionsFor(outputId, this.data.standbyCueId)
    if (output && outputKindOf(output) === 'osc') {
      if (actions.length === 0) return 'holding'
      const ready = !!output.host && !!output.port && actions.every((action) => !!action.oscAddress && isOscAddress(action.oscAddress))
      return ready ? 'armed' : 'loading'
    }
    if (output && outputKindOf(output) === 'midi') {
      if (actions.length === 0) return 'holding'
      return output.midiPort && this.midiPorts.includes(output.midiPort) ? 'armed' : 'loading'
    }
    if (actions.length === 0) return 'holding'
    const conns = this.conns.filter((conn) => conn.role === 'output' && conn.outputId === outputId)
    if (conns.length === 0) return 'loading'
    const ready = conns.every((conn) => conn.armReady && conn.armCueId === this.data.standbyCueId)
    return ready ? 'armed' : 'loading'
  }

  openProject(id: string): boolean {
    if (!this.store.list().some((item) => item.id === id)) return false
    if (id === this.store.activeId) return true
    this.stopOutputs()
    if (!this.store.open(id)) return false
    const name = this.store.list().find((item) => item.id === id)?.name ?? id
    showLog.info(`Opened project "${name}"`)
    this.noteProject()
    this.pushLooks()
    return true
  }

  createProject(name?: string): { id: string; name: string } {
    const info = this.store.create(name)
    showLog.info(`Created project "${info.name}"`)
    this.openProject(info.id)
    return info
  }

  deleteProject(id: string): string | null {
    if (this.store.list().length <= 1) return 'Keep at least one project'
    const label = this.store.list().find((item) => item.id === id)?.name ?? id
    const active = this.store.activeId === id
    if (active) this.stopOutputs()
    const result = this.store.remove(id)
    if (!result.ok) return result.error
    this.histories.delete(id)
    showLog.info(`Deleted project "${label}"`)
    if (result.switched) {
      this.noteProject()
      this.pushLooks()
    } else this.publish()
    return null
  }

  noteUpload(storedName: string, fileName: string, bytes: number): { asset: MediaAsset } | { error: string } {
    if (this.data.locked) return { error: 'Show is locked' }
    const asset = this.store.addMedia(storedName, fileName, bytes)
    if (!asset) return { error: 'Use an image, video, or audio file' }
    this.publish()
    return { asset }
  }

  removeMedia(id: string): string | null {
    if (this.data.locked) return 'Show is locked'
    const error = this.store.removeMedia(id)
    if (error) return error
    this.publish()
    return null
  }

  prepareImport(): { id: string; mediaDir: string } {
    return this.store.prepareImport()
  }

  abortImport(id: string): void {
    this.store.abortImport(id)
  }

  finishImport(id: string, raw: unknown): { id: string; name: string } {
    const info = this.store.commitImport(id, raw)
    this.openProject(info.id)
    return info
  }

  exportBundle(id: string): { downloadName: string; entries: { name: string; filePath?: string; data?: Buffer }[] } | null {
    return this.store.exportBundle(id)
  }

  mediaDir(): string {
    return this.store.mediaDir()
  }

  private stopOutputs(): void {
    this.clearAuto()
    this.clearGroupRuns()
    this.clearFade()
    this.clearDeviceTimers()
    this.sent.clear()
    this.pendingAuto = null
    this.oscCueId = null
    this.fadingUntil = null
    for (const output of this.data.outputs) {
      if (outputKindOf(output) !== 'midi' || !output.midiPort || !this.midiPorts.includes(output.midiPort)) continue
      for (const message of midiPanicBytes()) this.midi.send(output.midiPort, message)
    }
    for (const conn of this.conns) {
      conn.armCueId = null
      conn.armReady = false
      if (conn.role === 'output') this.send(conn, { type: 'panic' })
    }
  }

  /** Publish the new cue list, then point each output at that project's look. */
  private pushLooks(): void {
    this.revision += 1
    this.broadcastState()
    for (const conn of this.conns) {
      if (conn.role !== 'output' || !conn.outputId) continue
      if (this.data.outputs.some((output) => output.id === conn.outputId)) {
        this.send(conn, { type: 'sync', look: this.data.looks[conn.outputId] ?? null })
      }
      this.sendArm(conn)
    }
  }

  private publish(): void {
    this.rememberEdit()
    this.revision += 1
    this.broadcastState()
  }

  snapshot(): { show: ShowFile; live: LiveSnapshot } {
    const looks: Record<string, OutputLook | null> = {}
    for (const output of this.data.outputs) looks[output.id] = this.data.looks[output.id] ?? null
    return {
      show: {
        name: this.data.name,
        locked: !!this.data.locked,
        outputs: this.data.outputs,
        cues: this.data.cues,
        library: this.data.library,
      },
      live: {
        revision: this.revision,
        standbyCueId: this.data.standbyCueId,
        pendingAuto: this.pendingAuto,
        groupRuns: [...this.groupRuns.values()].map((run) => ({
          groupId: run.groupId,
          nextCueId: run.nextCueId,
          pending: run.pending,
        })),
        looks,
        controllers: this.conns
          .filter((conn) => conn.role === 'controller')
          .map((conn) => ({ id: conn.id, name: conn.name })),
        outputs: this.data.outputs.map((output) => ({
          outputId: output.id,
          clients: this.conns.filter((conn) => conn.role === 'output' && conn.outputId === output.id).length,
          arm: this.armState(output.id),
        })),
        sent: Object.fromEntries(this.data.outputs.map((output) => [output.id, this.sent.get(output.id) ?? null])),
        midiPorts: this.midiPorts,
        oscListen: this.oscIn.port,
        oscCueId: this.data.cues.some((cue) => cue.id === this.oscCueId) ? this.oscCueId : null,
        fadingUntil: this.fadingUntil,
        projects: this.store.list(),
        activeProjectId: this.store.activeId,
        canUndo: (this.histories.get(this.store.activeId)?.undo.length ?? 0) > 0,
        canRedo: (this.histories.get(this.store.activeId)?.redo.length ?? 0) > 0,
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

const CUE_PATH = /^\/synclab\/cue\/([^/]+)(?:\/go)?$/
const SHORT_PATH = /^\/synclab\/([^/]+)\/go$/

function cueFromOscPath(cues: Cue[], path: string): Cue | null {
  const numbered = CUE_PATH.exec(path)
  if (numbered) return cueByOscToken(cues, numbered[1])
  const short = SHORT_PATH.exec(path)
  if (!short || short[1] === 'cue') return null
  return cueByOscToken(cues, short[1])
}

function cueFromOscArgs(cues: Cue[], args: readonly OscInArg[]): Cue | null {
  const first = args[0]
  if (typeof first === 'number' && Number.isFinite(first) && first >= 1 && Math.abs(first - Math.round(first)) < 1e-6) {
    return cueByOscToken(cues, String(Math.round(first)))
  }
  if (typeof first !== 'string') return null
  return cueByOscToken(cues, first)
}
