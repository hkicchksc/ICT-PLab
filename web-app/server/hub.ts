import { randomUUID } from 'node:crypto'
import {
  DEFAULT_FADE_MS,
  GO_LEAD_MS,
  actionSummary,
  clampDmxPriority,
  clampDmxUniverse,
  dmxDefaultPort,
  followMaster,
  isCueTriggerAddress,
  isOscAddress,
  isCueControl,
  isUdpPort,
  mediaKindsFor,
  midiBytes,
  midiPanicBytes,
  oscMessageSummary,
  outputKindOf,
  parseClientMessage,
  reduceLook,
  type ArmState,
  type ClientMessage,
  type Cue,
  type CueAction,
  type DmxProtocol,
  type LiveSnapshot,
  type MediaAsset,
  type MediaKind,
  type OscArg,
  type OscMessage,
  type MapFile,
  type MapSlice,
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
import { UnlockSessions, verifyPassword } from './auth'
import { DmxBus, type DmxChange, type DmxEndpoint } from './dmx'
import { showLog } from './log'
import { MidiBus } from './midi'
import { acceptOscPress, OscListener, OscSender, type OscInArg } from './osc'
import { assignProjectorOutputs, mapSurfaces, previewSlices, sanitizeMap, slicesForAction } from './map'
import { type ProjectLibrary } from './projects'
import { readCueList } from './store'

const EDIT_TYPES = new Set<ClientMessage['type']>([
  'renameShow',
  'addOutput',
  'updateOutput',
  'updateOscEmergency',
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
  'saveMap',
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
  oscPanic: OscMessage[]
  oscHardStop: OscMessage[]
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
  role: 'pending' | 'controller' | 'output' | 'mapper'
  name: string
  /** Stable id for the browser tab that owns this connection. */
  clientId: string | null
  /** Project this connection is editing or playing. */
  projectId: string | null
  outputId: string | null
  armCueId: string | null
  armReady: boolean
}

/** Live playback and undo for one project. Several of these can be open at once. */
interface Room {
  id: string
  revision: number
  mapRevision: number
  /** Editor audition (live preview) is painting outputs; turning it off restores house looks. */
  mapAuditionActive: boolean
  autoTimer: ReturnType<typeof setTimeout> | null
  fadeTimer: ReturnType<typeof setTimeout> | null
  fadingUntil: number | null
  pendingAuto: PendingAuto | null
  groupRuns: Map<string, ActiveGroupRun>
  deviceJobs: { timer: ReturnType<typeof setTimeout>; cueId: string }[]
  sent: Map<string, string>
  oscCueId: string | null
  soloPlay: Set<string>
  history: EditHistory
}

export class Hub {
  private conns: Conn[] = []
  private readonly rooms = new Map<string, Room>()
  private room!: Room
  private readonly unlocks = new UnlockSessions()
  private readonly osc = new OscSender()
  private readonly oscIn = new OscListener((address, args) => {
    this.routeOsc(address, args)
  })
  private readonly oscGap = new Map<string, number>()
  private readonly oscHeld = new Map<string, boolean>()
  private readonly midi = new MidiBus()
  private readonly dmx = new DmxBus()
  private midiPorts: string[] = []
  private midiWatch: ReturnType<typeof setInterval> | null = null

  private get revision(): number {
    return this.room.revision
  }
  private set revision(value: number) {
    this.room.revision = value
  }
  private get autoTimer(): ReturnType<typeof setTimeout> | null {
    return this.room.autoTimer
  }
  private set autoTimer(value: ReturnType<typeof setTimeout> | null) {
    this.room.autoTimer = value
  }
  private get fadeTimer(): ReturnType<typeof setTimeout> | null {
    return this.room.fadeTimer
  }
  private set fadeTimer(value: ReturnType<typeof setTimeout> | null) {
    this.room.fadeTimer = value
  }
  private get fadingUntil(): number | null {
    return this.room.fadingUntil
  }
  private set fadingUntil(value: number | null) {
    this.room.fadingUntil = value
  }
  private get pendingAuto(): PendingAuto | null {
    return this.room.pendingAuto
  }
  private set pendingAuto(value: PendingAuto | null) {
    this.room.pendingAuto = value
  }
  private get groupRuns(): Map<string, ActiveGroupRun> {
    return this.room.groupRuns
  }
  private get deviceJobs(): { timer: ReturnType<typeof setTimeout>; cueId: string }[] {
    return this.room.deviceJobs
  }
  private get sent(): Map<string, string> {
    return this.room.sent
  }
  private get oscCueId(): string | null {
    return this.room.oscCueId
  }
  private set oscCueId(value: string | null) {
    this.room.oscCueId = value
  }
  /** Cues started with play or stop. Their "After this cue" action must not run. */
  private get soloPlay(): Set<string> {
    return this.room.soloPlay
  }

  constructor(private readonly store: ProjectLibrary) {
    this.pin(this.ensureRoom(this.store.activeId))
    this.noteProject()
    this.midiPorts = this.midi.list()
    this.syncMidiPorts()
    this.midiWatch = setInterval(() => {
      const next = this.midi.list()
      if (next.length === this.midiPorts.length && next.every((name, index) => name === this.midiPorts[index])) return
      this.midiPorts = next
      this.syncMidiPorts()
      this.broadcastAll()
    }, 2000)
    this.midiWatch.unref()
    this.sweepMedia()
  }

  dispose(): void {
    for (const room of [...this.rooms.values()]) {
      this.enter(room, () => {
        this.clearAuto()
        this.clearGroupRuns()
        this.clearFade()
        this.clearDeviceTimers()
      })
    }
    if (this.midiWatch) clearInterval(this.midiWatch)
    this.midiWatch = null
    this.dmx.close()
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
      clientId: null,
      projectId: null,
      outputId: null,
      armCueId: null,
      armReady: false,
    }
    this.conns.push(conn)
    return conn
  }

  remove(conn: Conn): void {
    const projectId = conn.projectId
    const before = this.conns.length
    this.conns = this.conns.filter((item) => item !== conn)
    if (this.conns.length === before || conn.role === 'pending') return
    const room = projectId ? this.rooms.get(projectId) : undefined
    if (room) this.enter(room, () => this.broadcastState())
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
    const projectId = conn.projectId && this.store.has(conn.projectId) ? conn.projectId : this.store.activeId
    this.enter(this.ensureRoom(projectId), () => {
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
        this.broadcastAll()
        return
      case 'addOutput':
        if (!msg.name) return this.reject(conn, 'Name is required')
        this.addOutput(msg.name, msg.kind)
        return
      case 'updateOutput':
        this.updateOutput(msg)
        return
      case 'updateOscEmergency':
        this.updateOscEmergency(msg)
        return
      case 'renameOutput': {
        if (!msg.name) return this.reject(conn, 'Name is required')
        const output = this.data.outputs.find((item) => item.id === msg.outputId)
        if (!output) return
        output.name = msg.name
        if (outputKindOf(output) === 'dmx') this.syncDmxOutputs()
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
      case 'saveMap':
        this.saveMap(conn, msg)
        return
      default:
        return
    }
    })
  }

  private get data() {
    return this.store.data
  }

  private hello(conn: Conn, msg: Extract<ClientMessage, { type: 'hello' }>): void {
    if (conn.role !== 'pending') return
    const requested = msg.projectId && this.store.has(msg.projectId) ? msg.projectId : this.store.activeId
    if (!this.mayAccess(requested, msg.unlockToken)) {
      this.send(conn, { type: 'authRequired', projectId: requested })
      return
    }
    if (msg.role === 'controller') {
      conn.role = 'controller'
      conn.name = msg.name || 'Operator'
      conn.clientId = msg.clientId ?? null
      conn.projectId = requested
      showLog.info(`controller joined: ${conn.name}`)
      if (requested !== this.room.id) {
        this.enter(this.ensureRoom(requested), () => this.broadcastState())
        return
      }
    } else if (msg.role === 'mapper') {
      conn.role = 'mapper'
      conn.clientId = msg.clientId ?? null
      conn.projectId = requested
      showLog.info('mapper joined')
      const join = () => {
        this.send(conn, this.mapMessage())
      }
      if (requested !== this.room.id) this.enter(this.ensureRoom(requested), join)
      else join()
      return
    } else {
      conn.role = 'output'
      conn.outputId = msg.outputId
      conn.projectId = requested
      showLog.info(`output joined: ${msg.outputId}`)
      const join = () => {
        this.send(conn, this.syncMessage(msg.outputId))
        this.sendArm(conn)
        this.broadcastState()
      }
      if (requested !== this.room.id) this.enter(this.ensureRoom(requested), join)
      else join()
      return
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
  private stopCue(cueId: string, quiet = false): void {
    const cue = this.cue(cueId)
    if (!cue) return
    if (cue.role === 'group') {
      this.stopGroup(cue, quiet)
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
      if (groupHeld && !quiet) this.commit()
      return
    }
    this.clearDeviceTimers(cueId)
    for (const outputId of outputIds) {
      delete this.data.looks[outputId]
      this.sent.delete(outputId)
      const output = this.data.outputs.find((item) => item.id === outputId)
      if (!output) continue
      if (outputKindOf(output) === 'screen' || outputKindOf(output) === 'map') this.sendOutput(outputId, { type: 'panic' })
      else if (outputKindOf(output) === 'midi' && output.midiPort && this.midiPorts.includes(output.midiPort)) {
        for (const message of midiPanicBytes()) this.midi.send(output.midiPort, message)
      }
    }
    showLog.info(`STOP "${cue.name}"`)
    if (!quiet) this.commit({ arm: true })
  }

  private dispatchCue(cue: Cue, goAt: number, seen?: Set<string>): string[] {
    const chain = seen ?? new Set<string>()
    if (chain.has(cue.id)) return []
    chain.add(cue.id)
    const groups = new Map<string, CueAction[]>()
    const controls: CueAction[] = []
    const mapActions: CueAction[] = []
    const sources = cue.role === 'group' ? this.data.cues.filter((item) => item.parentId === cue.id) : [cue]
    for (const source of sources) for (const action of source.actions) {
      if (action.kind === 'map') {
        mapActions.push(action)
        continue
      }
      if (isCueControl(action.kind)) {
        controls.push(action)
        continue
      }
      const output = this.data.outputs.find((item) => item.id === action.outputId)
      if (!output || !mediaKindsFor(outputKindOf(output)).includes(action.kind)) continue
      const list = groups.get(action.outputId) ?? []
      list.push(action)
      groups.set(action.outputId, list)
    }
    for (const action of controls) {
      if (action.kind !== 'stopCue' || !action.targetCueId || action.targetCueId === cue.id) continue
      this.stopCue(action.targetCueId, true)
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
      if (kind === 'dmx') {
        this.fireDmx(cue.id, output, actions, goAt)
        continue
      }
      const next = reduceLook(this.data.looks[outputId] ?? null, cue.id, goAt, actions)
      if (next) this.data.looks[outputId] = next
      else delete this.data.looks[outputId]
      this.sendOutput(outputId, { type: 'fire', cueId: cue.id, goAt, actions })
    }
    const map = this.store.readMap()
    const mapHits = new Map<string, { slice: MapSlice; actions: CueAction[]; action: CueAction }>()
    for (const action of mapActions) {
      for (const slice of slicesForAction(map, action.surfaceId, action.sceneId, this.mapMediaOf(action))) {
        if (!this.isMapOutput(slice.outputId)) continue
        mapHits.set(slice.outputId, { slice, actions: [action], action })
      }
    }
    for (const [outputId, hit] of mapHits) {
      const output = this.data.outputs.find((item) => item.id === outputId)
      if (!output) continue
      if (!fired.includes(output.name)) fired.push(output.name)
      const lookMap: NonNullable<OutputLook['map']> = { surfaceId: hit.slice.surfaceId }
      if (hit.slice.sceneId) lookMap.sceneId = hit.slice.sceneId
      if (hit.action.src) {
        lookMap.src = hit.action.src
        if (hit.action.fileName) lookMap.fileName = hit.action.fileName
      }
      this.data.looks[outputId] = {
        cueId: cue.id,
        goAt,
        visual: null,
        audio: null,
        map: lookMap,
      }
      this.sendOutput(outputId, { type: 'fire', cueId: cue.id, goAt, actions: hit.actions, mapSlice: hit.slice })
    }
    for (const action of controls) {
      if (action.kind !== 'playCue' || !action.targetCueId || chain.has(action.targetCueId)) continue
      const target = this.cue(action.targetCueId)
      if (!target) continue
      for (const name of this.dispatchCue(target, goAt, chain)) {
        if (!fired.includes(name)) fired.push(name)
      }
    }
    return fired
  }

  /** Panic button / OSC panic. Esc cut and fade-done use Hard stop OSC instead. */
  private panic(osc: 'panic' | 'hardStop' = 'panic'): void {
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
    this.holdDmxBlack()
    this.sendOscEmergency(osc)
    showLog.warn(osc === 'hardStop' ? 'HARD STOP' : 'PANIC')
    this.eachOutput((conn) => this.send(conn, { type: 'panic' }))
    this.commit({ arm: true })
  }

  private fadeStop(): void {
    if (this.fadingUntil !== null && this.fadingUntil > Date.now()) {
      this.panic('hardStop')
      return
    }
    const ms = this.fadeDuration()
    if (ms <= 0) {
      this.panic('hardStop')
      return
    }
    this.clearAuto()
    this.clearGroupRuns()
    this.clearDeviceTimers()
    this.dmx.fadeOut(this.dmxPrefix(), ms)
    const doneAt = Date.now() + ms
    this.fadingUntil = doneAt
    showLog.info(`FADE ${ms}ms`)
    this.eachOutput((conn) => this.send(conn, { type: 'fadeOut', doneAt }))
    this.fadeTimer = setTimeout(this.later(() => {
      this.fadeTimer = null
      this.finishFade()
    }), ms)
    this.revision += 1
    this.broadcastState()
  }

  private finishFade(): void {
    if (this.fadingUntil === null) return
    this.fadingUntil = null
    this.data.looks = {}
    this.sent.clear()
    for (const output of this.data.outputs) {
      if (outputKindOf(output) !== 'midi' || !output.midiPort || !this.midiPorts.includes(output.midiPort)) continue
      for (const message of midiPanicBytes()) this.midi.send(output.midiPort, message)
    }
    this.holdDmxBlack()
    this.sendOscEmergency('hardStop')
    showLog.info('FADE done')
    this.eachOutput((conn) => this.send(conn, { type: 'panic' }))
    this.commit({ arm: true })
  }

  /** Fan out configured address patterns to every OSC output. */
  private sendOscEmergency(kind: 'panic' | 'hardStop'): void {
    const messages = kind === 'panic' ? this.data.oscPanic : this.data.oscHardStop
    if (!messages?.length) return
    const jobs = messages.filter((message) => isOscAddress(message.address))
    if (!jobs.length) return
    const summary = jobs.map(oscMessageSummary).join(' · ')
    for (const output of this.data.outputs) {
      if (outputKindOf(output) !== 'osc' || !output.host || !output.port) continue
      for (const job of jobs) this.osc.send(output.host, output.port, job.address, job.args ?? [])
      this.sent.set(output.id, summary)
    }
  }

  private fadeDuration(): number {
    let max = 0
    let any = false
    for (const look of Object.values(this.data.looks)) {
      if (!look) continue
      any = true
      max = Math.max(max, look.visual?.fadeOutMs ?? 0, look.audio?.fadeOutMs ?? 0)
    }
    if (!any && !this.dmx.active(this.dmxPrefix())) return 0
    return max || DEFAULT_FADE_MS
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
    for (const cue of incoming) for (const action of cue.actions) {
      if (action.src) action.src = canonicalMediaSrc(action.src)
    }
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

  /**
   * Single UDP listener. Short /plab/... paths hit the house (active) project.
   * /plab/project/<id|name>/... and /plab/<projectId>/... hit that project.
   * Custom cue triggers fire when unique across projects; on a collision, only the house cue wins.
   */
  private routeOsc(address: string, args: OscInArg[]): void {
    const path = address.trim().replace(/\/+$/, '')
    if (!path.startsWith('/')) return

    const projectPrefixed = /^\/plab\/project\/([^/]+)(?:\/(.*))?$/.exec(path)
    if (projectPrefixed) {
      const projectId = this.resolveOscProject(projectPrefixed[1])
      if (!projectId) return
      const command = plabCommandFromTail(projectPrefixed[2])
      if (!command) return
      this.enter(this.ensureRoom(projectId), () => this.onOscCommand(command, args, path))
      return
    }

    const plabSeg = /^\/plab\/([^/]+)(?:\/(.*))?$/.exec(path)
    if (plabSeg) {
      const seg = plabSeg[1]
      if (!PLAB_RESERVED.has(seg) && this.store.has(seg)) {
        const command = plabCommandFromTail(plabSeg[2])
        if (!command) return
        this.enter(this.ensureRoom(seg), () => this.onOscCommand(command, args, path))
        return
      }
    }

    if (path === '/go' || path === '/panic' || path === '/plab' || path.startsWith('/plab/')) {
      this.enter(this.ensureRoom(this.store.activeId), () => this.onOscCommand(path, args, path))
      return
    }

    this.fireCustomOscTrigger(path, args)
  }

  private resolveOscProject(token: string): string | null {
    if (this.store.has(token)) return token
    const exact = this.store.list().filter((item) => item.name === token)
    if (exact.length === 1) return exact[0].id
    const lowered = token.toLowerCase()
    const loose = this.store.list().filter((item) => item.name.toLowerCase() === lowered)
    if (loose.length === 1) return loose[0].id
    return null
  }

  private fireCustomOscTrigger(path: string, args: OscInArg[]): void {
    if (!acceptOscPress(this.oscGap, this.oscHeld, path, args)) return
    const hits: { projectId: string; cue: Cue }[] = []
    for (const project of this.store.list()) {
      const show = this.store.peek(project.id)
      if (!show) continue
      for (const cue of show.cues) {
        if (cue.oscTrigger === path) hits.push({ projectId: project.id, cue })
      }
    }
    const hit =
      hits.length === 1 ? hits[0] : hits.find((item) => item.projectId === this.store.activeId) ?? null
    if (!hit) return
    this.enter(this.ensureRoom(hit.projectId), () => {
      showLog.info(`OSC ${path} "${hit.cue.name}"`)
      this.oscCueId = hit.cue.id
      if (hit.cue.oscTriggerStandby) this.fireCue(hit.cue.id)
      else this.playCueOnly(hit.cue.id)
    })
  }

  private onOscCommand(path: string, args: OscInArg[], logPath = path): void {
    if (path === '/plab/go' || path === '/go') {
      if (!acceptOscPress(this.oscGap, this.oscHeld, logPath, args)) return
      const cueId = this.data.standbyCueId
      if (!cueId) return
      showLog.info(`OSC ${logPath} GO`)
      this.oscCueId = cueId
      this.go(cueId)
      return
    }
    if (path === '/plab/panic' || path === '/panic') {
      if (!acceptOscPress(this.oscGap, this.oscHeld, logPath, args)) return
      showLog.info(`OSC ${logPath} PANIC`)
      this.panic()
      return
    }
    const fromPath = cueFromOscPath(this.data.cues, path)
    if (fromPath) {
      if (!acceptOscPress(this.oscGap, this.oscHeld, logPath, args)) return
      showLog.info(`OSC ${logPath} "${fromPath.name}"`)
      this.oscCueId = fromPath.id
      this.fireCue(fromPath.id)
      return
    }
    if (path === '/plab/cue') {
      if (!acceptOscPress(this.oscGap, this.oscHeld, logPath, args)) return
      const cue = cueFromOscArgs(this.data.cues, args)
      if (!cue) return
      showLog.info(`OSC ${logPath} "${cue.name}"`)
      this.oscCueId = cue.id
      this.fireCue(cue.id)
      return
    }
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
    if (kind === 'dmx') {
      output.dmxProtocol = 'e131'
      output.dmxUniverse = 1
      output.dmxPriority = 100
      output.port = dmxDefaultPort('e131')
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
      if (msg.host !== undefined && msg.host && msg.host !== output.host) {
        output.host = msg.host
        changed = true
      }
      if (msg.port !== undefined && msg.port !== output.port) {
        output.port = msg.port
        changed = true
      }
    }
    if (kind === 'dmx') changed = this.applyDmxOutput(output, msg) || changed
    if (kind === 'midi' && msg.midiPort !== undefined) {
      if (msg.midiPort && output.midiPort !== msg.midiPort) {
        output.midiPort = msg.midiPort
        changed = true
      } else if (!msg.midiPort && output.midiPort) {
        delete output.midiPort
        changed = true
      }
    }
    if (changed && kind === 'dmx') this.syncDmxOutputs()
    if (changed) this.commit({ arm: true })
  }

  private applyDmxOutput(output: OutputDef, msg: Extract<ClientMessage, { type: 'updateOutput' }>): boolean {
    let protocol: DmxProtocol = output.dmxProtocol === 'artnet' ? 'artnet' : 'e131'
    let changed = false
    if (msg.dmxProtocol && msg.dmxProtocol !== protocol) {
      const previousDefault = dmxDefaultPort(protocol)
      protocol = msg.dmxProtocol
      output.dmxProtocol = protocol
      if (msg.port === undefined && (output.port === previousDefault || output.port === undefined)) output.port = dmxDefaultPort(protocol)
      if (protocol === 'artnet' && !output.host && msg.host === undefined) output.host = '255.255.255.255'
      changed = true
    }
    if (msg.host !== undefined) {
      if (msg.host) {
        if (output.host !== msg.host) {
          output.host = msg.host
          changed = true
        }
      } else if (output.host) {
        delete output.host
        changed = true
      }
    }
    if (msg.port !== undefined && output.port !== msg.port) {
      output.port = msg.port
      changed = true
    }
    const universe = clampDmxUniverse(protocol, msg.dmxUniverse !== undefined ? msg.dmxUniverse : (output.dmxUniverse ?? (protocol === 'artnet' ? 0 : 1)))
    if (universe !== output.dmxUniverse) {
      output.dmxUniverse = universe
      changed = true
    }
    if (msg.dmxPriority !== undefined && msg.dmxPriority !== output.dmxPriority) {
      output.dmxPriority = msg.dmxPriority
      changed = true
    }
    if (output.dmxPriority === undefined) {
      output.dmxPriority = 100
      changed = true
    }
    return changed
  }

  private updateOscEmergency(msg: Extract<ClientMessage, { type: 'updateOscEmergency' }>): void {
    let changed = false
    if (msg.oscPanic !== undefined) {
      const next = msg.oscPanic
      const prev = this.data.oscPanic ?? []
      if (JSON.stringify(prev) !== JSON.stringify(next)) {
        if (next.length > 0) this.data.oscPanic = structuredClone(next)
        else delete this.data.oscPanic
        changed = true
      }
    }
    if (msg.oscHardStop !== undefined) {
      const next = msg.oscHardStop
      const prev = this.data.oscHardStop ?? []
      if (JSON.stringify(prev) !== JSON.stringify(next)) {
        if (next.length > 0) this.data.oscHardStop = structuredClone(next)
        else delete this.data.oscHardStop
        changed = true
      }
    }
    if (changed) this.commit()
  }

  private saveMap(conn: Conn, msg: Extract<ClientMessage, { type: 'saveMap' }>): void {
    if (conn.role !== 'mapper' && conn.role !== 'controller') return
    const clean = sanitizeMap(msg.map)
    if (!clean) {
      this.reject(conn, 'Map is not valid')
      return
    }
    const assigned = assignProjectorOutputs(clean, this.data.outputs, () => randomUUID())
    const removed = new Set(assigned.removedOutputIds)
    this.data.outputs = assigned.outputs
    for (const id of removed) {
      delete this.data.looks[id]
      this.sent.delete(id)
    }
    if (removed.size > 0) {
      for (const cue of this.data.cues) {
        const next = cue.actions.filter((action) => !removed.has(action.outputId))
        if (next.length !== cue.actions.length) cue.actions = next
      }
    }
    this.store.writeMap(assigned.map)
    this.room.mapRevision += 1
    this.commit({ arm: true })
    this.publishMap(assigned.map)
    // Audition (preview) paints outputs without updating looks / standby.
    // Turning it off restores whatever the house GO last left on each map output.
    if (msg.preview) {
      this.room.mapAuditionActive = true
      this.pushMapPreview(assigned.map)
    } else if (this.room.mapAuditionActive) {
      this.room.mapAuditionActive = false
      this.restoreMapHouseLooks()
    }
  }

  private mapMessage(map: MapFile = this.store.readMap()): Extract<ServerMessage, { type: 'map' }> {
    return {
      type: 'map',
      map,
      revision: this.room.mapRevision,
      library: structuredClone(this.data.library),
    }
  }

  private publishMap(map: MapFile): void {
    const revision = this.room.mapRevision
    const surfaces = mapSurfaces(map)
    const forMapper = this.mapMessage(map)
    for (const conn of this.conns) {
      if (conn.role === 'controller' && conn.projectId === this.room.id) {
        this.send(conn, { type: 'mapUpdated', revision, surfaces })
      }
      if (conn.role === 'mapper' && conn.projectId === this.room.id) {
        this.send(conn, forMapper)
      }
    }
  }

  /** Library uploads/deletes land in show.library; mappers need the same list. */
  private pushLibraryToMappers(): void {
    const msg = this.mapMessage()
    for (const conn of this.conns) {
      if (conn.role === 'mapper' && conn.projectId === this.room.id) this.send(conn, msg)
    }
  }

  private pushMapPreview(map: MapFile): void {
    for (const slice of previewSlices(map)) {
      if (!this.isMapOutput(slice.outputId)) continue
      this.sendOutput(slice.outputId, { type: 'preview', mapSlice: slice })
    }
  }

  /** After audition ends, re-sync each map output to its stored house look. */
  private restoreMapHouseLooks(): void {
    for (const output of this.data.outputs) {
      if (outputKindOf(output) !== 'map') continue
      this.sendOutput(output.id, this.syncMessage(output.id))
    }
  }

  private mapMediaOf(action: CueAction): { src?: string | null; fileName?: string | null } | undefined {
    if (!action.src) return undefined
    return { src: action.src, fileName: action.fileName ?? null }
  }

  private addAction(cueId: string, outputId: string, kind: CueAction['kind']): void {
    const cue = this.cue(cueId)
    if (!cue || cue.role === 'group') return
    if (isCueControl(kind)) {
      const action: CueAction = { id: randomUUID(), outputId: '', kind }
      const index = this.data.cues.findIndex((item) => item.id === cue.id)
      const target = this.data.cues.slice(index + 1).find((item) => item.id !== cue.id) ?? this.data.cues.find((item) => item.id !== cue.id)
      if (target) action.targetCueId = target.id
      cue.actions.push(action)
      this.commit({ arm: true })
      return
    }
    if (kind === 'map') {
      cue.actions.push({ id: randomUUID(), outputId: '', kind: 'map' })
      this.commit({ arm: true })
      return
    }
    const output = this.data.outputs.find((item) => item.id === outputId)
    if (!output || !mediaKindsFor(outputKindOf(output)).includes(kind)) return
    const action: CueAction = { id: randomUUID(), outputId, kind }
    this.applyKindDefaults(action)
    cue.actions.push(action)
    this.commit({ arm: true })
  }

  private updateAction(cueId: string, actionId: string, patch: Extract<ClientMessage, { type: 'updateAction' }>['patch']): void {
    const cue = this.cue(cueId)
    const action = cue?.actions.find((item) => item.id === actionId)
    if (!cue || !action) return
    const control = isCueControl(action.kind)
    const mapped = action.kind === 'map'
    if (patch.outputId && !control && !mapped) {
      const output = this.data.outputs.find((item) => item.id === patch.outputId)
      if (output) {
        action.outputId = output.id
        if (!mediaKindsFor(outputKindOf(output)).includes(action.kind)) this.applyKindDefaults(action, mediaKindsFor(outputKindOf(output))[0])
      }
    }
    const output = this.data.outputs.find((item) => item.id === action.outputId)
    if (patch.kind && patch.kind !== action.kind) {
      if (control && isCueControl(patch.kind)) action.kind = patch.kind
      else if (!control && output && mediaKindsFor(outputKindOf(output)).includes(patch.kind)) this.applyKindDefaults(action, patch.kind)
    }
    if (isCueControl(action.kind)) {
      if ('targetCueId' in patch) {
        if (!patch.targetCueId) delete action.targetCueId
        else if (patch.targetCueId !== cue.id && this.cue(patch.targetCueId)) action.targetCueId = patch.targetCueId
      }
      this.commit({ arm: true })
      return
    }
    if (mapped) {
      if ('surfaceId' in patch) {
        if (patch.surfaceId) action.surfaceId = patch.surfaceId
        else delete action.surfaceId
      }
      if ('sceneId' in patch) {
        if (patch.sceneId) action.sceneId = patch.sceneId
        else delete action.sceneId
      }
      if ('src' in patch) {
        if (patch.src) action.src = canonicalMediaSrc(patch.src)
        else delete action.src
      }
      if ('fileName' in patch) {
        if (patch.fileName) action.fileName = patch.fileName
        else delete action.fileName
      }
      this.commit({ arm: true })
      return
    }
    if (action.kind === 'image' || action.kind === 'video' || action.kind === 'audio' || action.kind === 'webpage') {
      if ('src' in patch) {
        if (patch.src) action.src = canonicalMediaSrc(patch.src)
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
    if (action.kind === 'dmx') {
      if (Array.isArray(patch.dmxSlots)) action.dmxSlots = patch.dmxSlots
      if (typeof patch.durationMs === 'number') action.durationMs = patch.durationMs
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
    this.dmx.releaseKey(this.dmxKey(outputId))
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
    delete action.dmxSlots
    delete action.fadeInMs
    delete action.fadeOutMs
    delete action.fadeOthers
    delete action.durationMs
    delete action.titleText
    delete action.targetCueId
    delete action.surfaceId
    delete action.sceneId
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
    if (kind === 'dmx') {
      action.dmxSlots = [{ channel: 1, value: 255 }]
      action.durationMs = 0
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

  private fireDmx(cueId: string, output: OutputDef, actions: CueAction[], goAt: number): void {
    this.sent.set(output.id, actions.map(actionSummary).join(' · '))
    const endpoint = this.dmxEndpoint(output)
    if (!endpoint) return
    const changes: DmxChange[] = []
    for (const action of actions) {
      if (action.kind !== 'dmx') continue
      const durationMs = action.durationMs ?? 0
      for (const slot of action.dmxSlots ?? []) changes.push({ channel: slot.channel, value: slot.value, durationMs })
    }
    const key = this.dmxKey(output.id)
    this.atGo(cueId, goAt, () => {
      this.dmx.write(key, endpoint, changes)
    })
  }

  private dmxEndpoint(output: OutputDef): DmxEndpoint | null {
    const protocol = output.dmxProtocol === 'artnet' ? 'artnet' : 'e131'
    const host = output.host?.trim() ?? ''
    if (protocol === 'artnet' && !host) return null
    const port = output.port && isUdpPort(output.port) ? output.port : dmxDefaultPort(protocol)
    return {
      protocol,
      host,
      port,
      universe: clampDmxUniverse(protocol, output.dmxUniverse ?? (protocol === 'artnet' ? 0 : 1)),
      priority: clampDmxPriority(output.dmxPriority ?? 100),
      label: output.name || 'PLab',
    }
  }

  private dmxKey(outputId: string): string {
    return `${this.room.id}\n${outputId}`
  }

  private dmxPrefix(): string {
    return `${this.room.id}\n`
  }

  /** Snap every live DMX universe in this room to zero and keep sending it. */
  private holdDmxBlack(): void {
    const hit = new Set(this.dmx.blackout(this.dmxPrefix()))
    for (const output of this.data.outputs) {
      if (outputKindOf(output) !== 'dmx' || !hit.has(this.dmxKey(output.id))) continue
      this.sent.set(output.id, 'Blackout')
    }
  }

  /** Match live streams to the DMX outputs stored on this room. */
  private syncDmxOutputs(): void {
    const keep = new Set<string>()
    for (const output of this.data.outputs) {
      if (outputKindOf(output) !== 'dmx') continue
      const endpoint = this.dmxEndpoint(output)
      if (!endpoint) continue
      const key = this.dmxKey(output.id)
      keep.add(key)
      this.dmx.retarget(key, endpoint)
    }
    this.dmx.releaseMissing(this.dmxPrefix(), keep)
  }

  private atGo(cueId: string, goAt: number, run: () => void): void {
    const delay = goAt - Date.now()
    if (delay <= 0) {
      run()
      return
    }
    const job = { cueId, timer: setTimeout(this.later(() => {
      const index = this.deviceJobs.indexOf(job)
      if (index >= 0) this.deviceJobs.splice(index, 1)
      run()
    }), delay) }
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
    for (const room of this.rooms.values()) {
      const data = this.store.dataFor(room.id)
      if (!data) continue
      for (const output of data.outputs) {
        if (outputKindOf(output) === 'midi' && output.midiPort && this.midiPorts.includes(output.midiPort)) wanted.add(output.midiPort)
      }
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

  private stopGroup(cue: Cue, quiet = false): void {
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
      if (outputKindOf(output) === 'screen' || outputKindOf(output) === 'map') this.sendOutput(outputId, { type: 'panic' })
      else if (outputKindOf(output) === 'midi' && output.midiPort && this.midiPorts.includes(output.midiPort)) {
        for (const message of midiPanicBytes()) this.midi.send(output.midiPort, message)
      }
    }
    showLog.info(`STOP "${cue.name}"`)
    if (!quiet) this.commit({ arm: true })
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
    const timer = setTimeout(this.later(() => {
      const run = this.groupRuns.get(groupId)
      if (run?.timer === timer) run.timer = null
      this.fireGroupCue(groupId, cueId, goAt)
    }), delay)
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
    this.autoTimer = setTimeout(this.later(() => {
      this.autoTimer = null
      this.go(cueId, goAt)
    }), delay)
  }

  private actionsFor(outputId: string, cueId: string | null): CueAction[] {
    if (!cueId) return []
    const cue = this.cue(cueId)
    if (!cue) return []
    const sources = cue.role === 'group' ? this.data.cues.filter((item) => item.parentId === cue.id) : [cue]
    const map = this.store.readMap()
    return sources.flatMap((item) =>
      item.actions.filter((action) => {
        if (action.outputId === outputId) return true
        if (action.kind !== 'map' || !this.isMapOutput(outputId)) return false
        return slicesForAction(map, action.surfaceId, action.sceneId, this.mapMediaOf(action)).some((slice) => slice.outputId === outputId)
      }),
    )
  }

  private isMapOutput(outputId: string): boolean {
    const output = this.data.outputs.find((item) => item.id === outputId)
    return !!output && outputKindOf(output) === 'map'
  }

  /** Last map slice in the standby cue that lands on this output. */
  private standbySlice(outputId: string): MapSlice | null {
    const cueId = this.data.standbyCueId
    const cue = cueId ? this.cue(cueId) : undefined
    if (!cue || !this.isMapOutput(outputId)) return null
    const sources = cue.role === 'group' ? this.data.cues.filter((item) => item.parentId === cue.id) : [cue]
    const map = this.store.readMap()
    let found: MapSlice | null = null
    for (const source of sources) {
      for (const action of source.actions) {
        if (action.kind !== 'map') continue
        const slice = slicesForAction(map, action.surfaceId, action.sceneId, this.mapMediaOf(action)).find((item) => item.outputId === outputId)
        if (slice) found = slice
      }
    }
    return found
  }

  /** Rebuild the slice a stored map look should show from the current map.json. */
  private sliceForLook(outputId: string, look: OutputLook | null): MapSlice | null {
    if (!look?.map || !this.isMapOutput(outputId)) return null
    const media = look.map.src ? { src: look.map.src, fileName: look.map.fileName ?? null } : undefined
    return slicesForAction(this.store.readMap(), look.map.surfaceId, look.map.sceneId ?? undefined, media).find((slice) => slice.outputId === outputId) ?? null
  }

  private syncMessage(outputId: string): ServerMessage {
    const look = this.data.looks[outputId] ?? null
    if (!this.isMapOutput(outputId)) return { type: 'sync', look }
    return { type: 'sync', look, mapSlice: this.sliceForLook(outputId, look) }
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
    const mapSlice = this.standbySlice(conn.outputId)
    conn.armCueId = cueId
    conn.armReady = actions.length === 0
    if (mapSlice) this.send(conn, { type: 'arm', cueId, actions, mapSlice })
    else this.send(conn, { type: 'arm', cueId, actions })
  }

  private armAll(): void {
    this.eachOutput((conn) => this.sendArm(conn))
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
    const key = JSON.stringify(this.editSnapshot())
    const existing = this.room.history
    if (!existing.mark) {
      existing.mark = key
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
      oscPanic: structuredClone(this.data.oscPanic ?? []),
      oscHardStop: structuredClone(this.data.oscHardStop ?? []),
    }
  }

  private rememberEdit(): void {
    const hist = this.room.history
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
    const hist = this.room.history
    const prev = hist?.undo.pop()
    if (!hist || !prev) return
    hist.redo.push(this.editSnapshot())
    this.applyEdit(prev)
    hist.mark = JSON.stringify(this.editSnapshot())
    this.sweepMedia()
    this.commit({ arm: true, history: false })
  }

  private redo(): void {
    const hist = this.room.history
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
    const oscPanic = Array.isArray(next.oscPanic) ? next.oscPanic : []
    const oscHardStop = Array.isArray(next.oscHardStop) ? next.oscHardStop : []
    if (oscPanic.length > 0) this.data.oscPanic = oscPanic
    else delete this.data.oscPanic
    if (oscHardStop.length > 0) this.data.oscHardStop = oscHardStop
    else delete this.data.oscHardStop
    if (!this.data.cues.some((cue) => cue.id === this.data.standbyCueId)) {
      this.data.standbyCueId = this.data.cues[0]?.id ?? null
    }
    for (const outputId of Object.keys(this.data.looks)) {
      if (!this.data.outputs.some((output) => output.id === outputId)) delete this.data.looks[outputId]
    }
    this.syncDmxOutputs()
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
    const hist = this.room.history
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
    if (output && outputKindOf(output) === 'dmx') {
      if (actions.length === 0) return 'holding'
      if (output.dmxProtocol === 'artnet' && !output.host) return 'loading'
      const ready = actions.every((action) => (action.dmxSlots?.length ?? 0) > 0)
      return ready ? 'armed' : 'loading'
    }
    if (actions.length === 0) return 'holding'
    const conns = this.conns.filter((conn) => conn.role === 'output' && conn.outputId === outputId && conn.projectId === this.room.id)
    if (conns.length === 0) return 'loading'
    const ready = conns.every((conn) => conn.armReady && conn.armCueId === this.data.standbyCueId)
    return ready ? 'armed' : 'loading'
  }

  openProject(id: string, clientId?: string | null, unlockToken?: string | null): 'ok' | 'missing' | 'busy' | 'auth' {
    if (!this.store.has(id)) return 'missing'
    if (!this.mayAccess(id, unlockToken)) return 'auth'
    const controllers = this.conns.filter((conn) => conn.role === 'controller')
    const targets = this.controllersFor(clientId, controllers)
    if (controllers.length > 0 && targets.length === 0) return 'busy'
    for (const conn of targets) conn.projectId = id
    const alone = controllers.every((conn) => targets.includes(conn))
    if (alone) this.adoptHouse(id)
    else this.ensureRoom(id)
    const name = this.store.list().find((item) => item.id === id)?.name ?? id
    showLog.info(`Opened project "${name}"`)
    this.broadcastAll()
    return 'ok'
  }

  createProject(name?: string, clientId?: string | null): { id: string; name: string } {
    const info = this.store.create(name)
    showLog.info(`Created project "${info.name}"`)
    const opened = this.openProject(info.id, clientId)
    if (opened !== 'ok') this.broadcastAll()
    return info
  }

  deleteProject(id: string, clientId?: string | null, unlockToken?: string | null): string | null {
    if (this.store.list().length <= 1) return 'Keep at least one project'
    if (!this.store.has(id)) return 'Project not found'
    if (!this.mayAccess(id, unlockToken)) return 'Password required'
    const controllers = this.conns.filter((conn) => conn.role === 'controller')
    const targets = this.controllersFor(clientId, controllers)
    if (controllers.length > 1 && targets.length === 0) return 'Open the project from your own client'
    const viewers = controllers.filter((conn) => conn.projectId === id)
    if (viewers.some((conn) => !targets.includes(conn))) return 'Another client is using this project'
    const label = this.store.list().find((item) => item.id === id)?.name ?? id
    const room = this.rooms.get(id)
    if (room) this.enter(room, () => this.stopOutputs())
    const result = this.store.remove(id)
    if (!result.ok) return result.error
    this.unlocks.revokeProject(id)
    this.disposeRoom(id)
    const next = this.store.activeId
    for (const conn of this.conns) {
      if (conn.projectId === id) conn.projectId = next
    }
    showLog.info(`Deleted project "${label}"`)
    const nextRoom = this.ensureRoom(next)
    this.pin(nextRoom)
    this.enter(nextRoom, () => {
      this.noteProject()
      if (result.switched || viewers.length > 0) this.pushLooks()
      else this.broadcastState()
    })
    this.pin(nextRoom)
    this.broadcastAll()
    return null
  }

  noteUpload(
    storedName: string,
    fileName: string,
    bytes: number,
    clientId?: string | null,
    unlockToken?: string | null,
  ): { asset: MediaAsset } | { error: string } {
    const projectId = this.resolveProject(clientId)
    if (!projectId) return { error: 'Open your project on this client first' }
    if (!this.mayAccess(projectId, unlockToken)) return { error: 'Password required' }
    return this.enter(this.ensureRoom(projectId), () => {
      if (this.data.locked) return { error: 'Show is locked' }
      const asset = this.store.addMedia(storedName, fileName, bytes)
      if (!asset) return { error: 'Use an image, video, or audio file' }
      this.publish()
      return { asset }
    })
  }

  removeMedia(id: string, clientId?: string | null, unlockToken?: string | null): string | null {
    const projectId = this.resolveProject(clientId)
    if (!projectId) return 'Open your project on this client first'
    if (!this.mayAccess(projectId, unlockToken)) return 'Password required'
    return this.enter(this.ensureRoom(projectId), () => {
      if (this.data.locked) return 'Show is locked'
      const error = this.store.removeMedia(id)
      if (error) return error
      this.publish()
      return null
    })
  }

  renameMedia(
    id: string,
    fileName: string,
    clientId?: string | null,
    unlockToken?: string | null,
  ): { asset: MediaAsset } | { error: string } {
    const projectId = this.resolveProject(clientId)
    if (!projectId) return { error: 'Open your project on this client first' }
    if (!this.mayAccess(projectId, unlockToken)) return { error: 'Password required' }
    return this.enter(this.ensureRoom(projectId), () => {
      if (this.data.locked) return { error: 'Show is locked' }
      const result = this.store.renameMedia(id, fileName)
      if (typeof result === 'string') return { error: result }
      this.publish()
      return { asset: result }
    })
  }

  prepareImport(): { id: string; mediaDir: string } {
    return this.store.prepareImport()
  }

  abortImport(id: string): void {
    this.store.abortImport(id)
  }

  finishImport(id: string, raw: unknown, clientId?: string | null, map?: unknown): { id: string; name: string } {
    const info = this.store.commitImport(id, raw, map)
    const opened = this.openProject(info.id, clientId)
    if (opened !== 'ok') this.broadcastAll()
    return info
  }

  exportBundle(
    id: string,
    unlockToken?: string | null,
  ): { downloadName: string; entries: { name: string; filePath?: string; data?: Buffer }[] } | null | 'auth' {
    if (!this.store.has(id)) return null
    if (!this.mayAccess(id, unlockToken)) return 'auth'
    return this.store.exportBundle(id)
  }

  mediaDirFor(clientId?: string | null, unlockToken?: string | null): string | null {
    const projectId = this.resolveProject(clientId)
    if (!projectId) return null
    if (!this.mayAccess(projectId, unlockToken)) return null
    return this.store.mediaDirOf(projectId)
  }

  mediaDirOf(id: string, unlockToken?: string | null): string | null {
    if (!this.mayAccess(id, unlockToken)) return null
    return this.store.mediaDirOf(id)
  }

  houseMediaDir(unlockToken?: string | null): string | null {
    const id = this.store.activeId
    if (!this.mayAccess(id, unlockToken)) return null
    return this.store.houseMediaDir()
  }

  isPasswordProtected(id: string): boolean {
    return this.store.isPasswordProtected(id)
  }

  mayAccess(projectId: string, unlockToken?: string | null): boolean {
    if (!this.store.has(projectId)) return false
    if (!this.store.isPasswordProtected(projectId)) return true
    return this.unlocks.valid(projectId, unlockToken)
  }

  async unlockProject(
    id: string,
    password: string,
  ): Promise<{ token: string; expiresAt: number } | { error: string }> {
    if (!this.store.has(id)) return { error: 'Project not found' }
    const record = this.store.authRecord(id)
    if (!record) return { error: 'This project has no password' }
    if (!(await verifyPassword(password, record))) return { error: 'Wrong password' }
    return this.unlocks.issue(id)
  }

  async setProjectPassword(
    id: string,
    password: string,
    options: { clientId?: string | null; unlockToken?: string | null; currentPassword?: string | null },
  ): Promise<{ token: string; expiresAt: number } | { error: string }> {
    if (!this.store.has(id)) return { error: 'Project not found' }
    const record = this.store.authRecord(id)
    if (record) {
      const okToken = this.unlocks.valid(id, options.unlockToken)
      const okPassword =
        typeof options.currentPassword === 'string' && options.currentPassword.length > 0
          ? await verifyPassword(options.currentPassword, record)
          : false
      if (!okToken && !okPassword) return { error: 'Password required' }
    } else if (!this.controllerOnProject(id, options.clientId)) {
      return { error: 'Open the project from your own client' }
    }
    const ok = await this.store.setPassword(id, password)
    if (!ok) return { error: 'Project not found' }
    this.unlocks.revokeProject(id)
    const session = this.unlocks.issue(id)
    this.challengeProject(id)
    this.broadcastAll()
    showLog.info(`Password set on project "${this.store.list().find((item) => item.id === id)?.name ?? id}"`)
    return session
  }

  async clearProjectPassword(
    id: string,
    options: { clientId?: string | null; unlockToken?: string | null; currentPassword?: string | null },
  ): Promise<{ ok: true } | { error: string }> {
    if (!this.store.has(id)) return { error: 'Project not found' }
    const record = this.store.authRecord(id)
    if (!record) return { ok: true }
    const okToken = this.unlocks.valid(id, options.unlockToken)
    const okPassword =
      typeof options.currentPassword === 'string' && options.currentPassword.length > 0
        ? await verifyPassword(options.currentPassword, record)
        : false
    if (!okToken && !okPassword) return { error: 'Password required' }
    this.store.clearPassword(id)
    this.unlocks.revokeProject(id)
    this.broadcastAll()
    showLog.info(`Password cleared on project "${this.store.list().find((item) => item.id === id)?.name ?? id}"`)
    return { ok: true }
  }

  private controllerOnProject(projectId: string, clientId?: string | null): boolean {
    if (!clientId) return false
    return this.conns.some(
      (conn) => conn.role === 'controller' && conn.clientId === clientId && conn.projectId === projectId,
    )
  }

  /** After a password is set or changed, joined clients must unlock again. */
  private challengeProject(projectId: string): void {
    for (const conn of this.conns) {
      if (conn.projectId !== projectId || conn.role === 'pending') continue
      conn.role = 'pending'
      conn.outputId = null
      conn.armCueId = null
      conn.armReady = false
      this.send(conn, { type: 'authRequired', projectId })
    }
  }

  private resolveProject(clientId?: string | null): string | null {
    const controllers = this.conns.filter((conn) => conn.role === 'controller')
    const targets = this.controllersFor(clientId, controllers)
    const picked = targets.find((conn) => conn.projectId)?.projectId
    if (picked && this.store.has(picked)) return picked
    if (clientId) {
      const mapper = this.conns.find((conn) => conn.role === 'mapper' && conn.clientId === clientId && conn.projectId)
      if (mapper?.projectId && this.store.has(mapper.projectId)) return mapper.projectId
    }
    if (clientId && controllers.length > 1 && targets.length === 0) return null
    if (controllers.length > 1) return null
    if (controllers.length === 1 && controllers[0].projectId && this.store.has(controllers[0].projectId)) {
      return controllers[0].projectId
    }
    const mappers = this.conns.filter((conn) => conn.role === 'mapper' && conn.projectId && this.store.has(conn.projectId))
    if (controllers.length === 0 && mappers.length === 1) return mappers[0].projectId
    return this.store.activeId
  }

  /** Which controllers a project change is allowed to move. */
  private controllersFor(clientId: string | null | undefined, controllers: Conn[]): Conn[] {
    if (clientId) {
      const matched = controllers.filter((conn) => conn.clientId === clientId)
      if (matched.length > 0) return matched
    }
    if (controllers.length <= 1) return controllers
    return []
  }

  /** The only operator changed project, so the shared screens follow them. */
  private adoptHouse(id: string): void {
    const previous = this.store.activeId
    if (previous !== id) {
      const old = this.rooms.get(previous)
      if (old) this.enter(old, () => this.stopOutputs())
    }
    for (const conn of this.conns) {
      if (conn.role === 'output' || conn.role === 'controller') conn.projectId = id
    }
    const room = this.ensureRoom(id)
    this.enter(room, () => {
      if (previous !== id) this.store.open(id)
      this.noteProject()
      if (previous !== id) this.pushLooks()
    })
    this.pin(room)
  }

  private blankRoom(id: string): Room {
    return {
      id,
      revision: 1,
      mapRevision: 1,
      mapAuditionActive: false,
      autoTimer: null,
      fadeTimer: null,
      fadingUntil: null,
      pendingAuto: null,
      groupRuns: new Map(),
      deviceJobs: [],
      sent: new Map(),
      oscCueId: null,
      soloPlay: new Set(),
      history: { undo: [], redo: [], mark: '' },
    }
  }

  private ensureRoom(id: string): Room {
    const existing = this.rooms.get(id)
    if (existing) return existing
    const room = this.blankRoom(id)
    this.rooms.set(id, room)
    this.enter(room, () => {
      room.history.mark = JSON.stringify(this.editSnapshot())
    })
    return room
  }

  private disposeRoom(id: string): void {
    const room = this.rooms.get(id)
    if (!room) return
    this.enter(room, () => {
      this.clearAuto()
      this.clearGroupRuns()
      this.clearFade()
      this.clearDeviceTimers()
      this.dmx.releasePrefix(this.dmxPrefix())
    })
    this.rooms.delete(id)
    if (this.room?.id === id) {
      const fallback = this.store.has(this.store.activeId) ? this.ensureRoom(this.store.activeId) : [...this.rooms.values()][0]
      if (fallback) this.pin(fallback)
    }
  }

  private enter<T>(room: Room, fn: () => T): T {
    const prev = this.room
    this.room = room
    this.store.bind(room.id)
    try {
      return fn()
    } finally {
      if (prev && this.rooms.has(prev.id)) {
        this.room = prev
        this.store.bind(prev.id)
      }
    }
  }

  private pin(room: Room): void {
    this.room = room
    this.store.bind(room.id)
  }

  /** Run a timer in the project that scheduled it. */
  private later(fn: () => void): () => void {
    const room = this.room
    return () => {
      if (!this.rooms.has(room.id)) return
      this.enter(room, fn)
    }
  }

  private eachOutput(fn: (conn: Conn) => void): void {
    for (const conn of this.conns) {
      if (conn.role === 'output' && conn.projectId === this.room.id) fn(conn)
    }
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
    this.dmx.releasePrefix(this.dmxPrefix())
    for (const conn of this.conns) {
      if (conn.role !== 'output' || conn.projectId !== this.room.id) continue
      conn.armCueId = null
      conn.armReady = false
      this.send(conn, { type: 'panic' })
    }
  }

  /** Publish the new cue list, then point each output at that project's look. */
  private pushLooks(): void {
    this.revision += 1
    this.broadcastState()
    for (const conn of this.conns) {
      if (conn.role !== 'output' || conn.projectId !== this.room.id || !conn.outputId) continue
      if (this.data.outputs.some((output) => output.id === conn.outputId)) {
        this.send(conn, this.syncMessage(conn.outputId))
      }
      this.sendArm(conn)
    }
  }

  private publish(): void {
    this.rememberEdit()
    this.revision += 1
    this.broadcastState()
    this.pushLibraryToMappers()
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
        ...(this.data.oscPanic?.length ? { oscPanic: this.data.oscPanic } : {}),
        ...(this.data.oscHardStop?.length ? { oscHardStop: this.data.oscHardStop } : {}),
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
          .filter((conn) => conn.role === 'controller' && conn.projectId === this.room.id)
          .map((conn) => ({ id: conn.id, name: conn.name })),
        outputs: this.data.outputs.map((output) => ({
          outputId: output.id,
          clients: this.conns.filter((conn) => conn.role === 'output' && conn.projectId === this.room.id && conn.outputId === output.id).length,
          arm: this.armState(output.id),
        })),
        sent: Object.fromEntries(this.data.outputs.map((output) => [output.id, this.sent.get(output.id) ?? null])),
        midiPorts: this.midiPorts,
        oscListen: this.oscIn.port,
        oscCueId: this.data.cues.some((cue) => cue.id === this.oscCueId) ? this.oscCueId : null,
        fadingUntil: this.fadingUntil,
        projects: this.store.list(),
        activeProjectId: this.room.id,
        houseProjectId: this.store.activeId,
        canUndo: this.room.history.undo.length > 0,
        canRedo: this.room.history.redo.length > 0,
        mapRevision: this.room.mapRevision,
        surfaces: mapSurfaces(this.store.readMap()),
      },
    }
  }

  private broadcastState(): void {
    const { show, live } = this.snapshot()
    const msg: ServerMessage = { type: 'state', show, live, serverNow: Date.now() }
    for (const conn of this.conns) {
      if (conn.role !== 'mapper' && conn.projectId === this.room.id) this.send(conn, msg)
    }
  }

  private broadcastAll(): void {
    for (const room of [...this.rooms.values()]) this.enter(room, () => this.broadcastState())
  }

  private sendOutput(outputId: string, msg: ServerMessage): void {
    for (const conn of this.conns) {
      if (conn.role === 'output' && conn.projectId === this.room.id && conn.outputId === outputId) this.send(conn, msg)
    }
  }

  private reject(conn: Conn, reason: string): void {
    this.send(conn, { type: 'rejected', reason })
  }

  private send(conn: Conn, msg: ServerMessage): void {
    if (conn.ws.readyState !== 1) return
    const projectId = conn.projectId
    const out = projectId ? scopeServerMessage(projectId, msg) : msg
    conn.ws.send(JSON.stringify(out))
  }
}

function canonicalMediaSrc(src: string): string {
  if (!src.startsWith('/media/')) return src
  const base = src.split('?')[0].split('/').filter(Boolean).pop()
  return base ? `/media/${base}` : src
}

function scopeSrc(projectId: string, src: string | undefined): string | undefined {
  if (!src?.startsWith('/media/')) return src
  const base = src.split('?')[0].split('/').filter(Boolean).pop()
  if (!base) return src
  return `/media/${projectId}/${base}`
}

function scopeAction(projectId: string, action: CueAction): void {
  if (action.src) action.src = scopeSrc(projectId, action.src) ?? action.src
}

function scopeLook(projectId: string, look: OutputLook | null): void {
  if (!look) return
  if (look.visual) scopeAction(projectId, look.visual)
  if (look.audio) scopeAction(projectId, look.audio)
  if (look.map?.src) look.map.src = scopeSrc(projectId, look.map.src) ?? look.map.src
}

function scopeMapSlice(projectId: string, slice: MapSlice | null | undefined): void {
  if (!slice || !Array.isArray(slice.layers)) return
  for (const layer of slice.layers) {
    if (!layer || typeof layer !== 'object' || Array.isArray(layer)) continue
    const record = layer as Record<string, unknown>
    if (typeof record.src === 'string' && record.src.startsWith('/media/')) {
      record.src = scopeSrc(projectId, record.src) ?? record.src
    }
    if (record.mask && typeof record.mask === 'object' && !Array.isArray(record.mask)) {
      const mask = record.mask as Record<string, unknown>
      if (typeof mask.src === 'string' && mask.src.startsWith('/media/')) {
        mask.src = scopeSrc(projectId, mask.src) ?? mask.src
      }
    }
  }
}

function scopeShow(projectId: string, show: ShowFile): void {
  for (const asset of show.library ?? []) asset.src = scopeSrc(projectId, asset.src) ?? asset.src
  for (const cue of show.cues) for (const action of cue.actions) scopeAction(projectId, action)
}

function scopeServerMessage(projectId: string, msg: ServerMessage): ServerMessage {
  if (
    msg.type !== 'state' &&
    msg.type !== 'arm' &&
    msg.type !== 'fire' &&
    msg.type !== 'sync' &&
    msg.type !== 'preview' &&
    msg.type !== 'map'
  ) {
    return msg
  }
  const copy = structuredClone(msg)
  if (copy.type === 'state') {
    scopeShow(projectId, copy.show)
    for (const look of Object.values(copy.live.looks)) scopeLook(projectId, look)
  } else if (copy.type === 'arm' || copy.type === 'fire') {
    for (const action of copy.actions) scopeAction(projectId, action)
    if ('mapSlice' in copy) scopeMapSlice(projectId, copy.mapSlice)
  } else if (copy.type === 'sync') {
    scopeLook(projectId, copy.look)
    scopeMapSlice(projectId, copy.mapSlice)
  } else if (copy.type === 'preview') {
    scopeMapSlice(projectId, copy.mapSlice)
  } else if (copy.type === 'map' && copy.library) {
    for (const asset of copy.library) asset.src = scopeSrc(projectId, asset.src) ?? asset.src
  }
  return copy
}

const CUE_PATH = /^\/plab\/cue\/([^/]+)(?:\/go)?$/
const SHORT_PATH = /^\/plab\/([^/]+)\/go$/
const PLAB_RESERVED = new Set(['go', 'panic', 'cue', 'project'])

/** Turn a project-scoped tail (`go`, `cue/1/go`) into the house-form `/plab/...` command. */
function plabCommandFromTail(tail: string | undefined): string | null {
  const clean = (tail ?? '').replace(/^\/+|\/+$/g, '')
  if (!clean) return null
  return `/plab/${clean}`
}

function cueFromOscPath(cues: Cue[], path: string): Cue | null {
  const numbered = CUE_PATH.exec(path)
  if (numbered) return cueByOscToken(cues, numbered[1])
  const short = SHORT_PATH.exec(path)
  if (!short || PLAB_RESERVED.has(short[1])) return null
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
