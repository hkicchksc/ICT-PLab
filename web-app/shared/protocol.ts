export const GO_LEAD_MS = 150
export const MAX_AUTO_AFTER_MS = 24 * 60 * 60 * 1000
export const DEFAULT_AUTO_AFTER_MS = 5000
export const MAX_FADE_MS = 60_000
export const DEFAULT_FADE_MS = 1000

export type MediaKind = 'image' | 'video' | 'audio' | 'webpage' | 'blackout' | 'osc' | 'midi' | 'dmx' | 'fade' | 'title' | 'playCue' | 'stopCue' | 'map'
export type OutputKind = 'screen' | 'osc' | 'midi' | 'dmx' | 'map'
export type DmxProtocol = 'e131' | 'artnet'
export type CueContinue = 'manual' | 'auto' | 'follow'
export type OscArgType = 'i' | 'f' | 's' | 'T' | 'F'
export type MidiMessageKind = 'noteOn' | 'noteOff' | 'cc' | 'program'
export type LayerSlot = 'visual' | 'audio'

export interface OscArg {
  type: OscArgType
  value?: number | string
}

/** One outbound OSC packet. Used by cues and by Panic / Hard stop. */
export interface OscMessage {
  address: string
  args?: OscArg[]
}

export function clampAutoAfterMs(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(MAX_AUTO_AFTER_MS, Math.max(0, Math.round(value)))
}

export function clampFadeMs(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(MAX_FADE_MS, Math.max(0, Math.round(value)))
}

/** One DMX channel in a cue. Channel is 1–512 and value is 0–255. */
export interface DmxSlot {
  channel: number
  value: number
}

export function dmxDefaultPort(protocol: DmxProtocol): number {
  return protocol === 'artnet' ? 6454 : 5568
}

export function isDmxProtocol(value: unknown): value is DmxProtocol {
  return value === 'e131' || value === 'artnet'
}

/** E1.31 is 1–63999. Art-Net is the 15-bit port-address, 0–32767. */
export function clampDmxUniverse(protocol: DmxProtocol, value: number): number {
  if (!Number.isFinite(value)) return protocol === 'artnet' ? 0 : 1
  const rounded = Math.round(value)
  if (protocol === 'artnet') return Math.min(32767, Math.max(0, rounded))
  return Math.min(63999, Math.max(1, rounded))
}

/** E1.31 priority. 100 is the usual default. */
export function clampDmxPriority(value: number): number {
  if (!Number.isFinite(value)) return 100
  return Math.min(200, Math.max(0, Math.round(value)))
}

/** sACN multicast address for a universe. */
export function e131Multicast(universe: number): string {
  const u = clampDmxUniverse('e131', universe)
  return `239.255.${(u >> 8) & 0xff}.${u & 0xff}`
}

export interface OutputDef {
  id: string
  name: string
  /** Missing kind is a screen. Older show files predate OSC, MIDI, and DMX outputs. */
  kind?: OutputKind
  /** OSC or DMX destination. An empty host on E1.31 means multicast. */
  host?: string
  port?: number
  /** MIDI output port name on the show server. */
  midiPort?: string
  /** E1.31 or Art-Net. Missing protocol on a DMX output is E1.31. */
  dmxProtocol?: DmxProtocol
  /** E1.31 universe 1–63999, or Art-Net port-address 0–32767. */
  dmxUniverse?: number
  /** E1.31 priority 0–200. Art-Net ignores it. */
  dmxPriority?: number
}

export interface CueAction {
  id: string
  outputId: string
  kind: MediaKind
  src?: string
  fileName?: string
  loop?: boolean
  volume?: number
  oscAddress?: string
  oscArgs?: OscArg[]
  midiMessage?: MidiMessageKind
  /** 1–16 */
  midiChannel?: number
  /** Note, controller, or program, 0–127 */
  midiData1?: number
  /** Velocity or control value, 0–127 */
  midiData2?: number
  /** DMX channels this cue sets. Channels left out stay at their last level. */
  dmxSlots?: DmxSlot[]
  /** Ramp this layer in from silence or from transparent. */
  fadeInMs?: number
  /** Ramp this layer out when a later cue replaces it. */
  fadeOutMs?: number
  /** On start, fade out the layer this action replaces. */
  fadeOthers?: boolean
  /** Fade action: milliseconds to reach `volume`. */
  durationMs?: number
  titleText?: string
  /** Play and stop actions: the cue to start or cut. */
  targetCueId?: string
  /** Map action: one projector id, or one virtual projector id, in map.json. */
  surfaceId?: string
  /**
   * Map action: a scene on that surface. Optional when `src` is set — Library
   * media can fill the surface without a pre-built scene.
   */
  sceneId?: string
}

export interface Cue {
  id: string
  name: string
  continue: CueContinue
  /** Milliseconds after this cue's goAt before the successor fires. Used when continue is auto. */
  autoAfterMs?: number
  /** When set, that cue fires next instead of the following row. */
  loopToCueId?: string
  /** Shown under the cue name. Operators still see it while the show is locked. */
  note?: string
  /** GO is accepted immediately. Actions start this many milliseconds later. */
  preWaitMs?: number
  /** Audio or video action whose end fires the next cue when continue is follow. */
  followActionId?: string
  /** A group. GO fires every child together. Play runs the children in order, and each child's After this cue stays inside the group. Several groups can play at once. */
  role?: 'group'
  /** Set when this cue sits inside a group. */
  parentId?: string
  /** Group rows hide their children in the cue list. */
  collapsed?: boolean
  /** OSC address that fires this cue. The show server is the listener. */
  oscTrigger?: string
  /** When set, that address also moves standby onto this cue before it fires. */
  oscTriggerStandby?: boolean
  actions: CueAction[]
}

export type LibraryKind = 'image' | 'video' | 'audio'

/** A file stored with one project. Cues point at `src` and can share one asset. */
export interface MediaAsset {
  id: string
  fileName: string
  src: string
  kind: LibraryKind
  bytes: number
}

export interface ProjectInfo {
  id: string
  name: string
  /** True when this project requires an unlock before join or project APIs. */
  passwordProtected?: boolean
}

export interface ShowFile {
  name: string
  /** Edits are rejected. GO, standby, fade, and panic still work. */
  locked?: boolean
  outputs: OutputDef[]
  cues: Cue[]
  /** Files uploaded for this project. Older show files omit this and start empty. */
  library: MediaAsset[]
  /**
   * OSC packets sent to every OSC output on Panic.
   * Empty or omitted means Panic does not touch OSC devices.
   */
  oscPanic?: OscMessage[]
  /**
   * OSC packets sent to every OSC output on Hard stop (Esc cut / fade done).
   * Empty or omitted means Hard stop does not touch OSC devices.
   */
  oscHardStop?: OscMessage[]
}

/** What one output machine should be showing after the cues that targeted it. */
export interface OutputLook {
  cueId: string
  goAt: number
  visual: CueAction | null
  audio: CueAction | null
  /** Absolute level after a fade action. Omitted means the action's own volume. */
  audioLevel?: number
  visualLevel?: number
  /**
   * Map output: surface (+ optional scene) to resolve from map.json.
   * When `src` is set and sceneId is empty, the look is Library media on that surface.
   */
  map?: { surfaceId: string; sceneId?: string | null; src?: string | null; fileName?: string | null } | null
}

/** One projector's share of a map scene, ready for the output renderer. */
export interface MapSlice {
  outputId: string
  projectorId: string
  surfaceId: string
  sceneId: string
  layers: unknown[]
  cropOffset?: { left: number; right: number; top: number; bottom: number } | null
  edgeBlend?: { left: number; right: number; top: number; bottom: number; gamma?: number } | null
  correction?: unknown
  overlapMap?: unknown
  /** Soft greyscale vignette stage mask (QLab-style alignment aid). */
  greyscaleMask?: boolean
  /** Custom greyscale stage mask image (`/media/...`). Black hides, white shows. */
  stageMaskSrc?: string | null
  transition?: { type: string; duration: number }
}

/** Projector map stored beside show.json. The shape matches a map-editor project. */
export interface MapFile {
  /**
   * Legacy PM King asset catalog. New saves keep this empty; layers point at
   * project Library `/media/...` URLs (and optional libraryId / assetId).
   */
  assets: unknown[]
  projectors: Record<string, unknown>
  virtualProjectors: Record<string, unknown>
}

export interface MapSurface {
  id: string
  name: string
  kind: 'projector' | 'vp'
  scenes: { id: string; name: string }[]
}

export interface ControllerPresence {
  id: string
  name: string
}

export type ArmState = 'holding' | 'loading' | 'armed'

export interface OutputPresence {
  outputId: string
  clients: number
  arm: ArmState
}

export interface PendingAuto {
  cueId: string
  goAt: number
  /** Set while the next cue waits for a media end instead of a clock time. */
  followCueId?: string
  followActionId?: string
}

/** One group's Play sequence. Independent of standby and of every other group. */
export interface GroupRunState {
  groupId: string
  /** The cue the next Play on this group will fire. While `pending` is set, that cue is the one waiting. */
  nextCueId: string | null
  pending: PendingAuto | null
}

export interface LiveSnapshot {
  revision: number
  standbyCueId: string | null
  pendingAuto: PendingAuto | null
  /** Sequences started with Play on a group. Empty when no group is mid-sequence. */
  groupRuns: GroupRunState[]
  looks: Record<string, OutputLook | null>
  controllers: ControllerPresence[]
  outputs: OutputPresence[]
  /** Last OSC, MIDI, or DMX message fired on each output. Screens stay null. */
  sent: Record<string, string | null>
  /** MIDI output names currently available on the show server. */
  midiPorts: string[]
  /** UDP port that accepts cue triggers. 0 means the listener is not bound. */
  oscListen: number
  /** The cue an incoming OSC message last fired. Null until OSC fires one. */
  oscCueId: string | null
  /** Server time when an Esc fade finishes and the screens go black. */
  fadingUntil: number | null
  projects: ProjectInfo[]
  /** The project this client is editing. Other clients can be on a different one. */
  activeProjectId: string
  /** The project a new output joins when its link does not name a project. */
  houseProjectId: string
  canUndo: boolean
  canRedo: boolean
  /** Bumps when map.json is saved. The full map document stays off this snapshot. */
  mapRevision: number
  /** Surfaces and scenes for the cue inspector. Not the warp document. */
  surfaces: MapSurface[]
}

export interface ActionPatch {
  outputId?: string
  kind?: MediaKind
  src?: string | null
  fileName?: string | null
  loop?: boolean
  volume?: number
  oscAddress?: string
  oscArgs?: OscArg[]
  midiMessage?: MidiMessageKind
  midiChannel?: number
  midiData1?: number
  midiData2?: number
  dmxSlots?: DmxSlot[]
  fadeInMs?: number
  fadeOutMs?: number
  fadeOthers?: boolean
  durationMs?: number
  titleText?: string
  targetCueId?: string | null
  surfaceId?: string | null
  sceneId?: string | null
}

export type ClientMessage =
  | { type: 'hello'; role: 'controller'; name: string; clientId?: string; projectId?: string; unlockToken?: string }
  | { type: 'hello'; role: 'output'; outputId: string; projectId?: string; unlockToken?: string }
  | { type: 'hello'; role: 'mapper'; projectId?: string; clientId?: string; unlockToken?: string }
  | { type: 'saveMap'; map: unknown; preview: boolean }
  | { type: 'rename'; name: string }
  | { type: 'renameShow'; name: string }
  | { type: 'go'; cueId: string }
  | { type: 'playCue'; cueId: string }
  | { type: 'stopCue'; cueId: string }
  | { type: 'panic' }
  | { type: 'fadeStop' }
  | { type: 'setStandby'; cueId: string }
  | { type: 'ended'; cueId: string; actionId: string }
  | { type: 'setLocked'; locked: boolean }
  | { type: 'clock'; seq: number; clientSent: number }
  | { type: 'armStatus'; cueId: string; outputId: string; ready: boolean }
  | { type: 'addOutput'; name: string; kind: OutputKind }
  | {
      type: 'updateOutput'
      outputId: string
      host?: string
      port?: number
      midiPort?: string
      dmxProtocol?: DmxProtocol
      dmxUniverse?: number
      dmxPriority?: number
    }
  | { type: 'updateOscEmergency'; oscPanic?: OscMessage[]; oscHardStop?: OscMessage[] }
  | { type: 'renameOutput'; outputId: string; name: string }
  | { type: 'removeOutput'; outputId: string }
  | { type: 'addCue' }
  | {
      type: 'updateCue'
      cueId: string
      name?: string
      continue?: CueContinue
      autoAfterMs?: number
      loopToCueId?: string | null
      note?: string
      preWaitMs?: number
      followActionId?: string | null
      collapsed?: boolean
      oscTrigger?: string | null
      oscTriggerStandby?: boolean
    }
  | { type: 'deleteCue'; cueId: string }
  | { type: 'deleteCues'; cueIds: string[] }
  | { type: 'moveCue'; cueId: string; direction: 'up' | 'down' }
  | { type: 'moveCues'; cueIds: string[]; direction: 'up' | 'down' }
  | { type: 'placeCues'; cueIds: string[]; targetId: string; placement: 'before' | 'after' | 'into' }
  | { type: 'groupCues'; cueIds: string[] }
  | { type: 'ungroupCues'; cueIds: string[] }
  | { type: 'pasteCues'; afterCueId: string | null; cues: Cue[] }
  | { type: 'addAction'; cueId: string; outputId: string; kind: MediaKind }
  | { type: 'updateAction'; cueId: string; actionId: string; patch: ActionPatch }
  | { type: 'removeAction'; cueId: string; actionId: string }
  | { type: 'undo' }
  | { type: 'redo' }

export type ServerMessage =
  | { type: 'state'; show: ShowFile; live: LiveSnapshot; serverNow: number }
  | { type: 'clock'; seq: number; clientSent: number; serverRecv: number; serverSent: number }
  | { type: 'arm'; cueId: string | null; actions: CueAction[]; mapSlice?: MapSlice | null }
  | { type: 'fire'; cueId: string; goAt: number; actions: CueAction[]; mapSlice?: MapSlice | null }
  | { type: 'sync'; look: OutputLook | null; mapSlice?: MapSlice | null }
  | { type: 'preview'; mapSlice: MapSlice }
  | { type: 'map'; map: MapFile; revision: number; library?: MediaAsset[] }
  | { type: 'mapUpdated'; revision: number; surfaces: MapSurface[] }
  | { type: 'panic' }
  | { type: 'fadeOut'; doneAt: number }
  | { type: 'rejected'; reason: string }
  | { type: 'authRequired'; projectId: string }

const KINDS: readonly MediaKind[] = ['image', 'video', 'audio', 'webpage', 'blackout', 'osc', 'midi', 'dmx', 'fade', 'title', 'playCue', 'stopCue', 'map']
const SCREEN_KINDS: readonly MediaKind[] = ['image', 'video', 'audio', 'webpage', 'blackout', 'fade', 'title']
const MIDI_MESSAGES: readonly MidiMessageKind[] = ['noteOn', 'noteOff', 'cc', 'program']

export function clipText(value: string, max: number): string {
  return value.trim().slice(0, max)
}

export function isMediaKind(value: unknown): value is MediaKind {
  return typeof value === 'string' && (KINDS as readonly string[]).includes(value)
}

/** Starts or cuts another cue. These actions do not target an output. */
export function isCueControl(kind: MediaKind): boolean {
  return kind === 'playCue' || kind === 'stopCue'
}

/** OSC, MIDI, and DMX leave the picture and the audio bed alone. */
export function isDirectKind(kind: MediaKind): boolean {
  return kind === 'osc' || kind === 'midi' || kind === 'dmx'
}

export function isOutputKind(value: unknown): value is OutputKind {
  return value === 'screen' || value === 'osc' || value === 'midi' || value === 'dmx' || value === 'map'
}

export function isMidiMessage(value: unknown): value is MidiMessageKind {
  return typeof value === 'string' && (MIDI_MESSAGES as readonly string[]).includes(value)
}

export function outputKindOf(output: Pick<OutputDef, 'kind'>): OutputKind {
  if (output.kind === 'osc' || output.kind === 'midi' || output.kind === 'dmx' || output.kind === 'map') return output.kind
  return 'screen'
}

export function mediaKindsFor(kind: OutputKind): readonly MediaKind[] {
  if (kind === 'osc') return ['osc']
  if (kind === 'midi') return ['midi']
  if (kind === 'dmx') return ['dmx']
  if (kind === 'map') return ['map']
  return SCREEN_KINDS
}

/** Up to 512 channels. The last value for a channel wins. Invalid rows are dropped. */
export function sanitizeDmxSlots(value: unknown): DmxSlot[] {
  if (!Array.isArray(value)) return []
  const byChannel = new Map<number, number>()
  for (const item of value) {
    if (!isRecord(item)) continue
    const channel = typeof item.channel === 'number' ? Math.round(item.channel) : Number.NaN
    const level = typeof item.value === 'number' ? Math.round(item.value) : Number.NaN
    if (!Number.isInteger(channel) || channel < 1 || channel > 512) continue
    if (!Number.isInteger(level) || level < 0 || level > 255) continue
    if (!byChannel.has(channel) && byChannel.size >= 512) continue
    byChannel.set(channel, level)
  }
  return [...byChannel.entries()]
    .sort((a, b) => a[0] - b[0])
    .slice(0, 512)
    .map(([channel, level]) => ({ channel, value: level }))
}

export function isOscAddress(value: string): boolean {
  return value.length >= 1 && value.length <= 200 && /^\/[^\s#*,?\[\]{}]*$/.test(value)
}

/** A cue's own trigger. Show commands under /plab stay reserved. */
export function isCueTriggerAddress(value: string): boolean {
  const path = value.trim().replace(/\/+$/, '')
  if (path.length < 2 || !isOscAddress(path)) return false
  if (path === '/go' || path === '/panic') return false
  if (path === '/plab' || path.startsWith('/plab/')) return false
  return true
}

export function isOscHost(value: string): boolean {
  if (value.length < 1 || value.length > 253) return false
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(value)) {
    return value.split('.').every((part) => {
      const n = Number(part)
      return n <= 255 && String(n) === part
    })
  }
  return /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*$/.test(value)
}

export function isUdpPort(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= 65535
}

export function clampMidiChannel(value: number): number {
  if (!Number.isFinite(value)) return 1
  return Math.min(16, Math.max(1, Math.round(value)))
}

export function clampMidiByte(value: number, fallback = 0): number {
  if (!Number.isFinite(value)) return fallback
  return Math.min(127, Math.max(0, Math.round(value)))
}

export function sanitizeOscArgs(value: unknown): OscArg[] {
  if (!Array.isArray(value)) return []
  const args: OscArg[] = []
  for (const item of value) {
    if (args.length >= 32 || !isRecord(item)) continue
    if (item.type === 'T' || item.type === 'F') {
      args.push({ type: item.type })
      continue
    }
    if (item.type === 'i' || item.type === 'f') {
      const n = typeof item.value === 'number' ? item.value : Number.NaN
      if (!Number.isFinite(n)) continue
      args.push({
        type: item.type,
        value: item.type === 'i' ? Math.min(2147483647, Math.max(-2147483648, Math.trunc(n))) : n,
      })
      continue
    }
    if (item.type === 's' && typeof item.value === 'string') args.push({ type: 's', value: clipText(item.value, 200) })
  }
  return args
}

/** Up to 32 address patterns. Invalid rows are dropped. */
export function sanitizeOscMessages(value: unknown, max = 32): OscMessage[] {
  if (!Array.isArray(value)) return []
  const messages: OscMessage[] = []
  for (const item of value) {
    if (messages.length >= max || !isRecord(item)) continue
    if (typeof item.address !== 'string' || !isOscAddress(item.address)) continue
    const args = Array.isArray(item.args) ? sanitizeOscArgs(item.args) : []
    messages.push(args.length > 0 ? { address: item.address, args } : { address: item.address })
  }
  return messages
}

export function oscMessageSummary(message: OscMessage): string {
  const args = (message.args ?? []).map((arg) => {
    if (arg.type === 'T') return 'true'
    if (arg.type === 'F') return 'false'
    if (arg.type === 's') return JSON.stringify(arg.value ?? '')
    return String(arg.value ?? 0)
  })
  return [message.address || '/', ...args].join(' ')
}

export function midiBytes(action: CueAction): number[] | null {
  if (action.kind !== 'midi') return null
  const channel = clampMidiChannel(action.midiChannel ?? 1) - 1
  const data1 = clampMidiByte(action.midiData1 ?? 60, 60)
  const data2 = clampMidiByte(action.midiData2 ?? 127, 127)
  if (action.midiMessage === 'noteOff') return [0x80 | channel, data1, data2]
  if (action.midiMessage === 'cc') return [0xb0 | channel, data1, data2]
  if (action.midiMessage === 'program') return [0xc0 | channel, data1]
  return [0x90 | channel, data1, data2]
}

/** All Sound Off and All Notes Off on every channel. */
export function midiPanicBytes(): number[][] {
  const messages: number[][] = []
  for (let channel = 0; channel < 16; channel += 1) {
    messages.push([0xb0 | channel, 120, 0], [0xb0 | channel, 123, 0])
  }
  return messages
}

export function actionSummary(action: CueAction): string {
  if (action.kind === 'osc') {
    const args = (action.oscArgs ?? []).map((arg) => {
      if (arg.type === 'T') return 'true'
      if (arg.type === 'F') return 'false'
      if (arg.type === 's') return JSON.stringify(arg.value ?? '')
      return String(arg.value ?? 0)
    })
    return [action.oscAddress || '/', ...args].join(' ')
  }
  if (action.kind === 'midi') {
    const channel = action.midiChannel ?? 1
    const data1 = action.midiData1 ?? 0
    const data2 = action.midiData2 ?? 0
    if (action.midiMessage === 'noteOff') return `Note off ${data1} · ${data2} · ch ${channel}`
    if (action.midiMessage === 'cc') return `CC ${data1} · ${data2} · ch ${channel}`
    if (action.midiMessage === 'program') return `Program ${data1} · ch ${channel}`
    return `Note ${data1} · ${data2} · ch ${channel}`
  }
  if (action.kind === 'dmx') {
    const slots = action.dmxSlots ?? []
    const body = slots
      .slice(0, 8)
      .map((slot) => `${slot.channel}@${slot.value}`)
      .join(' ')
    const more = slots.length > 8 ? ` +${slots.length - 8}` : ''
    const seconds = (action.durationMs ?? 0) / 1000
    const fade = action.durationMs ? ` · ${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)}s` : ''
    return `${body || 'DMX'}${more}${fade}`
  }
  if (action.kind === 'playCue') return 'Play cue'
  if (action.kind === 'stopCue') return 'Stop cue'
  if (action.kind === 'map') return 'Screen Mapping'
  if (action.kind === 'fade') return `Fade to ${Math.round((action.volume ?? 0) * 100)}%`
  if (action.kind === 'title') return action.titleText?.trim() || 'Title'
  if (action.kind === 'blackout') return 'Blackout'
  if (action.kind === 'webpage') return action.src || 'Web page'
  return action.fileName || action.src || action.kind
}

export function followMaster(cue: Cue): CueAction | null {
  if (cue.continue !== 'follow') return null
  if (cue.followActionId) return cue.actions.find((action) => action.id === cue.followActionId) ?? null
  const playable = (action: CueAction) => (action.kind === 'audio' || action.kind === 'video') && !!action.src
  return cue.actions.find((action) => playable(action) && !action.loop) ?? cue.actions.find(playable) ?? null
}

export function cueWarnings(cue: Cue, outputs: OutputDef[], midiPorts: string[]): string[] {
  const warnings: string[] = []
  const artnetHosts = new Set<string>()
  for (const action of cue.actions) {
    if (isCueControl(action.kind)) {
      if (!action.targetCueId) warnings.push(action.kind === 'stopCue' ? 'Stop needs a cue' : 'Play needs a cue')
      continue
    }
    if (action.kind === 'map') {
      if (!action.surfaceId) warnings.push('Screen Mapping needs a surface')
      else if (!action.sceneId && !action.src) warnings.push('Screen Mapping needs a scene or library media')
      continue
    }
    const output = outputs.find((item) => item.id === action.outputId)
    const name = output?.name ?? 'Missing output'
    if (!output) {
      warnings.push(`${name} is no longer in the show`)
      continue
    }
    if ((action.kind === 'image' || action.kind === 'video' || action.kind === 'audio') && !action.src) {
      warnings.push(`${name} is missing a file`)
    }
    if (action.kind === 'webpage' && !action.src) warnings.push(`${name} is missing a page`)
    if (action.kind === 'title' && !action.titleText?.trim()) warnings.push(`${name} title is empty`)
    if (action.kind === 'osc' && (!action.oscAddress || !isOscAddress(action.oscAddress))) warnings.push(`${name} OSC address is missing`)
    if (action.kind === 'dmx' && !(action.dmxSlots?.length)) warnings.push(`${name} has no DMX channels`)
    if (outputKindOf(output) === 'dmx' && output.dmxProtocol === 'artnet' && !output.host && !artnetHosts.has(output.id)) {
      artnetHosts.add(output.id)
      warnings.push(`${name} has no Art-Net address`)
    }
    if (outputKindOf(output) === 'midi') {
      if (!output.midiPort) warnings.push(`${name} has no MIDI port`)
      else if (!midiPorts.includes(output.midiPort)) warnings.push(`${name} MIDI port is missing`)
    }
  }
  if (cue.continue === 'follow') {
    const master = followMaster(cue)
    if (!master || (master.kind !== 'audio' && master.kind !== 'video') || !master.src) {
      warnings.push('Follow needs an audio or video file')
    } else if (master.loop) warnings.push('Follow master loops, so the next cue will not start')
  }
  return warnings
}

/** The action in this fire that replaces one layer, if any. */
export function layerIncoming(actions: CueAction[], slot: LayerSlot): CueAction | undefined {
  let found: CueAction | undefined
  for (const action of actions) {
    if (isDirectKind(action.kind) || action.kind === 'fade' || isCueControl(action.kind) || action.kind === 'map') continue
    if (action.kind === 'blackout') {
      found = action
      continue
    }
    if (slot === 'audio' ? action.kind === 'audio' : action.kind !== 'audio') found = action
  }
  return found
}

/** How long the outgoing layer fades away, and how long the incoming layer fades in. */
export function layerFadeMs(outgoing: CueAction | null, incoming: CueAction | undefined): { outMs: number; inMs: number } {
  if (!incoming || incoming.kind === 'fade' || isDirectKind(incoming.kind) || isCueControl(incoming.kind)) return { outMs: 0, inMs: 0 }
  const inMs = incoming.kind === 'blackout' ? 0 : incoming.fadeInMs ?? 0
  if (!outgoing) return { outMs: 0, inMs }
  if (incoming.kind === 'blackout') return { outMs: incoming.fadeOutMs ?? outgoing.fadeOutMs ?? 0, inMs: 0 }
  if (incoming.fadeOthers) return { outMs: incoming.fadeInMs || outgoing.fadeOutMs || DEFAULT_FADE_MS, inMs }
  return { outMs: outgoing.fadeOutMs ?? 0, inMs }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const id = value.trim()
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) return null
  return id
}

function readUnlockToken(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const token = value.trim()
  if (!token || token.length > 200 || !/^[A-Za-z0-9_-]+$/.test(token)) return undefined
  return token
}

function readIdList(value: unknown, max = 100): string[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > max) return null
  const ids: string[] = []
  for (const item of value) {
    const id = readId(item)
    if (!id || ids.includes(id)) return null
    ids.push(id)
  }
  return ids
}

export function isSafeSrc(src: string): boolean {
  if (src.startsWith('/media/') && !src.includes('..')) return true
  try {
    const url = new URL(src)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

function readPatch(value: unknown): ActionPatch | null {
  if (!isRecord(value)) return null
  const patch: ActionPatch = {}
  if ('outputId' in value) {
    const outputId = readId(value.outputId)
    if (!outputId) return null
    patch.outputId = outputId
  }
  if ('kind' in value) {
    if (!isMediaKind(value.kind)) return null
    patch.kind = value.kind
  }
  if ('src' in value) {
    if (value.src === null) patch.src = null
    else if (typeof value.src === 'string') {
      const src = clipText(value.src, 2000)
      if (src && !isSafeSrc(src)) return null
      patch.src = src
    } else return null
  }
  if ('fileName' in value) {
    if (value.fileName === null) patch.fileName = null
    else if (typeof value.fileName === 'string') patch.fileName = clipText(value.fileName, 180)
    else return null
  }
  if ('loop' in value) {
    if (typeof value.loop !== 'boolean') return null
    patch.loop = value.loop
  }
  if ('volume' in value) {
    if (typeof value.volume !== 'number' || !Number.isFinite(value.volume)) return null
    patch.volume = Math.min(1, Math.max(0, value.volume))
  }
  if ('oscAddress' in value) {
    if (typeof value.oscAddress !== 'string' || !isOscAddress(value.oscAddress)) return null
    patch.oscAddress = value.oscAddress
  }
  if ('oscArgs' in value) {
    if (!Array.isArray(value.oscArgs)) return null
    patch.oscArgs = sanitizeOscArgs(value.oscArgs)
  }
  if ('midiMessage' in value) {
    if (!isMidiMessage(value.midiMessage)) return null
    patch.midiMessage = value.midiMessage
  }
  if ('midiChannel' in value) {
    if (typeof value.midiChannel !== 'number') return null
    patch.midiChannel = clampMidiChannel(value.midiChannel)
  }
  if ('midiData1' in value) {
    if (typeof value.midiData1 !== 'number') return null
    patch.midiData1 = clampMidiByte(value.midiData1, 0)
  }
  if ('midiData2' in value) {
    if (typeof value.midiData2 !== 'number') return null
    patch.midiData2 = clampMidiByte(value.midiData2, 0)
  }
  if ('dmxSlots' in value) {
    if (!Array.isArray(value.dmxSlots)) return null
    patch.dmxSlots = sanitizeDmxSlots(value.dmxSlots)
  }
  if ('fadeInMs' in value) {
    if (typeof value.fadeInMs !== 'number') return null
    patch.fadeInMs = clampFadeMs(value.fadeInMs)
  }
  if ('fadeOutMs' in value) {
    if (typeof value.fadeOutMs !== 'number') return null
    patch.fadeOutMs = clampFadeMs(value.fadeOutMs)
  }
  if ('fadeOthers' in value) {
    if (typeof value.fadeOthers !== 'boolean') return null
    patch.fadeOthers = value.fadeOthers
  }
  if ('durationMs' in value) {
    if (typeof value.durationMs !== 'number') return null
    patch.durationMs = clampFadeMs(value.durationMs)
  }
  if ('titleText' in value) {
    if (typeof value.titleText !== 'string') return null
    patch.titleText = clipText(value.titleText, 200)
  }
  if ('targetCueId' in value) {
    if (value.targetCueId === null || value.targetCueId === '') patch.targetCueId = null
    else {
      const targetCueId = readId(value.targetCueId)
      if (!targetCueId) return null
      patch.targetCueId = targetCueId
    }
  }
  if ('surfaceId' in value) {
    if (value.surfaceId === null || value.surfaceId === '') patch.surfaceId = null
    else {
      const surfaceId = readId(value.surfaceId)
      if (!surfaceId) return null
      patch.surfaceId = surfaceId
    }
  }
  if ('sceneId' in value) {
    if (value.sceneId === null || value.sceneId === '') patch.sceneId = null
    else {
      const sceneId = readId(value.sceneId)
      if (!sceneId) return null
      patch.sceneId = sceneId
    }
  }
  return patch
}

export function parseClientMessage(value: unknown): ClientMessage | null {
  if (!isRecord(value) || typeof value.type !== 'string') return null
  switch (value.type) {
    case 'hello': {
      const clientId = readId(value.clientId) ?? undefined
      const projectId = readId(value.projectId) ?? undefined
      const unlockToken = readUnlockToken(value.unlockToken)
      if (value.role === 'controller' && typeof value.name === 'string') {
        return { type: 'hello', role: 'controller', name: clipText(value.name, 80), clientId, projectId, unlockToken }
      }
      const outputId = readId(value.outputId)
      if (value.role === 'output' && outputId) return { type: 'hello', role: 'output', outputId, projectId, unlockToken }
      if (value.role === 'mapper') return { type: 'hello', role: 'mapper', projectId, clientId, unlockToken }
      return null
    }
    case 'saveMap': {
      if (!isRecord(value.map)) return null
      if ('preview' in value && typeof value.preview !== 'boolean') return null
      return { type: 'saveMap', map: value.map, preview: value.preview === true }
    }
    case 'rename':
    case 'renameShow': {
      if (typeof value.name !== 'string') return null
      return { type: value.type, name: clipText(value.name, 80) }
    }
    case 'addOutput': {
      if (typeof value.name !== 'string') return null
      const kind = value.kind === undefined ? 'screen' : isOutputKind(value.kind) ? value.kind : null
      if (!kind) return null
      return { type: 'addOutput', name: clipText(value.name, 80), kind }
    }
    case 'updateOutput': {
      const outputId = readId(value.outputId)
      if (!outputId) return null
      const msg: Extract<ClientMessage, { type: 'updateOutput' }> = { type: 'updateOutput', outputId }
      let any = false
      if ('host' in value) {
        if (typeof value.host !== 'string') return null
        const host = value.host.trim()
        if (host && !isOscHost(host)) return null
        msg.host = host
        any = true
      }
      if ('port' in value) {
        if (typeof value.port !== 'number' || !isUdpPort(value.port)) return null
        msg.port = value.port
        any = true
      }
      if ('dmxProtocol' in value) {
        if (!isDmxProtocol(value.dmxProtocol)) return null
        msg.dmxProtocol = value.dmxProtocol
        any = true
      }
      if ('dmxUniverse' in value) {
        if (typeof value.dmxUniverse !== 'number' || !Number.isInteger(value.dmxUniverse) || value.dmxUniverse < 0 || value.dmxUniverse > 63999) return null
        msg.dmxUniverse = value.dmxUniverse
        any = true
      }
      if ('dmxPriority' in value) {
        if (typeof value.dmxPriority !== 'number' || !Number.isInteger(value.dmxPriority) || value.dmxPriority < 0 || value.dmxPriority > 200) return null
        msg.dmxPriority = value.dmxPriority
        any = true
      }
      if ('midiPort' in value) {
        if (typeof value.midiPort !== 'string') return null
        msg.midiPort = clipText(value.midiPort.replace(/[\r\n]/g, ''), 200)
        any = true
      }
      if (!any) return null
      return msg
    }
    case 'updateOscEmergency': {
      const msg: Extract<ClientMessage, { type: 'updateOscEmergency' }> = { type: 'updateOscEmergency' }
      let any = false
      if ('oscPanic' in value) {
        if (!Array.isArray(value.oscPanic)) return null
        msg.oscPanic = sanitizeOscMessages(value.oscPanic)
        any = true
      }
      if ('oscHardStop' in value) {
        if (!Array.isArray(value.oscHardStop)) return null
        msg.oscHardStop = sanitizeOscMessages(value.oscHardStop)
        any = true
      }
      if (!any) return null
      return msg
    }
    case 'go':
    case 'playCue':
    case 'stopCue':
    case 'setStandby':
    case 'deleteCue':
    case 'removeOutput': {
      const cueId = readId(value.type === 'removeOutput' ? value.outputId : value.cueId)
      const outputId = readId(value.outputId)
      if (value.type === 'removeOutput') {
        if (!outputId) return null
        return { type: 'removeOutput', outputId }
      }
      if (!cueId) return null
      if (value.type === 'go') return { type: 'go', cueId }
      if (value.type === 'playCue') return { type: 'playCue', cueId }
      if (value.type === 'stopCue') return { type: 'stopCue', cueId }
      if (value.type === 'setStandby') return { type: 'setStandby', cueId }
      return { type: 'deleteCue', cueId }
    }
    case 'panic':
    case 'fadeStop':
    case 'addCue':
    case 'undo':
    case 'redo':
      return { type: value.type }
    case 'setLocked':
      if (typeof value.locked !== 'boolean') return null
      return { type: 'setLocked', locked: value.locked }
    case 'ended': {
      const cueId = readId(value.cueId)
      const actionId = readId(value.actionId)
      if (!cueId || !actionId) return null
      return { type: 'ended', cueId, actionId }
    }
    case 'clock': {
      if (typeof value.seq !== 'number' || typeof value.clientSent !== 'number') return null
      return { type: 'clock', seq: value.seq, clientSent: value.clientSent }
    }
    case 'armStatus': {
      const cueId = readId(value.cueId)
      const outputId = readId(value.outputId)
      if (!cueId || !outputId || typeof value.ready !== 'boolean') return null
      return { type: 'armStatus', cueId, outputId, ready: value.ready }
    }
    case 'renameOutput': {
      const outputId = readId(value.outputId)
      if (!outputId || typeof value.name !== 'string') return null
      return { type: 'renameOutput', outputId, name: clipText(value.name, 80) }
    }
    case 'updateCue': {
      const cueId = readId(value.cueId)
      if (!cueId) return null
      const msg: Extract<ClientMessage, { type: 'updateCue' }> = { type: 'updateCue', cueId }
      let any = false
      if ('name' in value) {
        if (typeof value.name !== 'string') return null
        msg.name = clipText(value.name, 80)
        any = true
      }
      if ('continue' in value) {
        if (value.continue !== 'manual' && value.continue !== 'auto' && value.continue !== 'follow') return null
        msg.continue = value.continue
        any = true
      }
      if ('autoAfterMs' in value) {
        if (typeof value.autoAfterMs !== 'number') return null
        msg.autoAfterMs = clampAutoAfterMs(value.autoAfterMs)
        any = true
      }
      if ('preWaitMs' in value) {
        if (typeof value.preWaitMs !== 'number') return null
        msg.preWaitMs = clampAutoAfterMs(value.preWaitMs)
        any = true
      }
      if ('note' in value) {
        if (typeof value.note !== 'string') return null
        msg.note = clipText(value.note, 400)
        any = true
      }
      if ('followActionId' in value) {
        if (value.followActionId === null) msg.followActionId = null
        else {
          const followActionId = readId(value.followActionId)
          if (!followActionId) return null
          msg.followActionId = followActionId
        }
        any = true
      }
      if ('loopToCueId' in value) {
        if (value.loopToCueId === null) msg.loopToCueId = null
        else {
          const loopToCueId = readId(value.loopToCueId)
          if (!loopToCueId) return null
          msg.loopToCueId = loopToCueId
        }
        any = true
      }
      if ('collapsed' in value) {
        if (typeof value.collapsed !== 'boolean') return null
        msg.collapsed = value.collapsed
        any = true
      }
      if ('oscTrigger' in value) {
        if (value.oscTrigger === null || value.oscTrigger === '') msg.oscTrigger = null
        else if (typeof value.oscTrigger === 'string') {
          const address = value.oscTrigger.trim().replace(/\/+$/, '')
          if (!isCueTriggerAddress(address)) return null
          msg.oscTrigger = address
        } else return null
        any = true
      }
      if ('oscTriggerStandby' in value) {
        if (typeof value.oscTriggerStandby !== 'boolean') return null
        msg.oscTriggerStandby = value.oscTriggerStandby
        any = true
      }
      if (!any) return null
      return msg
    }
    case 'moveCue': {
      const cueId = readId(value.cueId)
      if (!cueId || (value.direction !== 'up' && value.direction !== 'down')) return null
      return { type: 'moveCue', cueId, direction: value.direction }
    }
    case 'deleteCues':
    case 'groupCues':
    case 'ungroupCues': {
      const cueIds = readIdList(value.cueIds)
      if (!cueIds) return null
      return { type: value.type, cueIds }
    }
    case 'moveCues': {
      const cueIds = readIdList(value.cueIds)
      if (!cueIds || (value.direction !== 'up' && value.direction !== 'down')) return null
      return { type: 'moveCues', cueIds, direction: value.direction }
    }
    case 'placeCues': {
      const cueIds = readIdList(value.cueIds)
      const targetId = readId(value.targetId)
      if (!cueIds || !targetId) return null
      if (value.placement !== 'before' && value.placement !== 'after' && value.placement !== 'into') return null
      return { type: 'placeCues', cueIds, targetId, placement: value.placement }
    }
    case 'pasteCues': {
      const afterCueId = value.afterCueId === null ? null : readId(value.afterCueId)
      if (value.afterCueId !== null && !afterCueId) return null
      if (!Array.isArray(value.cues) || value.cues.length < 1 || value.cues.length > 100) return null
      if (!value.cues.every((cue) => isRecord(cue) && typeof cue.name === 'string')) return null
      return { type: 'pasteCues', afterCueId, cues: value.cues as Cue[] }
    }
    case 'addAction': {
      const cueId = readId(value.cueId)
      if (!cueId || !isMediaKind(value.kind)) return null
      if (isCueControl(value.kind) || value.kind === 'map') return { type: 'addAction', cueId, outputId: '', kind: value.kind }
      const outputId = readId(value.outputId)
      if (!outputId) return null
      return { type: 'addAction', cueId, outputId, kind: value.kind }
    }
    case 'updateAction': {
      const cueId = readId(value.cueId)
      const actionId = readId(value.actionId)
      const patch = readPatch(value.patch)
      if (!cueId || !actionId || !patch) return null
      return { type: 'updateAction', cueId, actionId, patch }
    }
    case 'removeAction': {
      const cueId = readId(value.cueId)
      const actionId = readId(value.actionId)
      if (!cueId || !actionId) return null
      return { type: 'removeAction', cueId, actionId }
    }
    default:
      return null
  }
}

export function parseServerMessage(value: unknown): ServerMessage | null {
  if (!isRecord(value) || typeof value.type !== 'string') return null
  switch (value.type) {
    case 'state':
      if (!isRecord(value.show) || !isRecord(value.live)) return null
      return value as unknown as ServerMessage
    case 'clock':
      if (typeof value.seq !== 'number' || typeof value.clientSent !== 'number') return null
      if (typeof value.serverRecv !== 'number' || typeof value.serverSent !== 'number') return null
      return {
        type: 'clock',
        seq: value.seq,
        clientSent: value.clientSent,
        serverRecv: value.serverRecv,
        serverSent: value.serverSent,
      }
    case 'arm': {
      if (!Array.isArray(value.actions)) return null
      if (value.cueId !== null && typeof value.cueId !== 'string') return null
      const mapSlice = readOptionalSlice(value)
      if (mapSlice === false) return null
      const arm: Extract<ServerMessage, { type: 'arm' }> = {
        type: 'arm',
        cueId: (value.cueId as string | null) ?? null,
        actions: value.actions as CueAction[],
      }
      if (mapSlice !== undefined) arm.mapSlice = mapSlice
      return arm
    }
    case 'fire': {
      if (typeof value.cueId !== 'string' || typeof value.goAt !== 'number' || !Array.isArray(value.actions)) return null
      const mapSlice = readOptionalSlice(value)
      if (mapSlice === false) return null
      const fire: Extract<ServerMessage, { type: 'fire' }> = {
        type: 'fire',
        cueId: value.cueId,
        goAt: value.goAt,
        actions: value.actions as CueAction[],
      }
      if (mapSlice !== undefined) fire.mapSlice = mapSlice
      return fire
    }
    case 'sync': {
      if (value.look !== null && !isRecord(value.look)) return null
      const mapSlice = readOptionalSlice(value)
      if (mapSlice === false) return null
      const sync: Extract<ServerMessage, { type: 'sync' }> = { type: 'sync', look: (value.look as OutputLook | null) ?? null }
      if (mapSlice !== undefined) sync.mapSlice = mapSlice
      return sync
    }
    case 'preview': {
      if (!isRecord(value.mapSlice)) return null
      return { type: 'preview', mapSlice: value.mapSlice as unknown as MapSlice }
    }
    case 'map': {
      if (!isRecord(value.map) || typeof value.revision !== 'number' || !Number.isFinite(value.revision)) return null
      const mapMsg: Extract<ServerMessage, { type: 'map' }> = {
        type: 'map',
        map: value.map as unknown as MapFile,
        revision: value.revision,
      }
      if (Array.isArray(value.library)) mapMsg.library = value.library as MediaAsset[]
      return mapMsg
    }
    case 'mapUpdated': {
      if (typeof value.revision !== 'number' || !Number.isFinite(value.revision) || !Array.isArray(value.surfaces)) return null
      return { type: 'mapUpdated', revision: value.revision, surfaces: value.surfaces as MapSurface[] }
    }
    case 'panic':
      return { type: 'panic' }
    case 'fadeOut':
      if (typeof value.doneAt !== 'number' || !Number.isFinite(value.doneAt)) return null
      return { type: 'fadeOut', doneAt: value.doneAt }
    case 'rejected':
      if (typeof value.reason !== 'string') return null
      return { type: 'rejected', reason: value.reason }
    case 'authRequired': {
      const projectId = readId(value.projectId)
      if (!projectId) return null
      return { type: 'authRequired', projectId }
    }
    default:
      return null
  }
}

function cloneAction(action: CueAction): CueAction {
  return structuredClone(action)
}

/**
 * Fold a cue's actions for one output onto the look already playing there.
 * Image, web page, and title replace the picture. Video replaces the picture.
 * Audio replaces the audio bed. Blackout clears both. A fade ducks the
 * current level and leaves the media in place. OSC, MIDI, DMX, and play or stop
 * actions leave the picture and the audio bed alone.
 */
export function reduceLook(
  prev: OutputLook | null,
  cueId: string,
  goAt: number,
  actions: CueAction[],
): OutputLook | null {
  let visual = prev?.visual ? cloneAction(prev.visual) : null
  let audio = prev?.audio ? cloneAction(prev.audio) : null
  let audioLevel = prev?.audioLevel
  let visualLevel = prev?.visualLevel
  for (const action of actions) {
    if (isDirectKind(action.kind) || isCueControl(action.kind)) continue
    if (action.kind === 'fade') {
      const level = Math.min(1, Math.max(0, action.volume ?? 0))
      audioLevel = level
      visualLevel = level
      continue
    }
    if (action.kind === 'blackout') {
      visual = null
      audio = null
      audioLevel = undefined
      visualLevel = undefined
    } else if (action.kind === 'audio') {
      audio = cloneAction(action)
      audioLevel = undefined
    } else {
      visual = cloneAction(action)
      visualLevel = undefined
    }
  }
  if (!visual && !audio) return null
  const look: OutputLook = { cueId, goAt, visual, audio }
  if (audioLevel !== undefined) look.audioLevel = audioLevel
  if (visualLevel !== undefined) look.visualLevel = visualLevel
  return look
}

export function sameMedia(a: CueAction | null, b: CueAction | null): boolean {
  if (a === b) return true
  if (!a || !b) return !a && !b
  return (
    a.kind === b.kind &&
    (a.src ?? '') === (b.src ?? '') &&
    (a.titleText ?? '') === (b.titleText ?? '') &&
    !!a.loop === !!b.loop &&
    (a.volume ?? 1) === (b.volume ?? 1)
  )
}

export function sameLook(a: OutputLook | null, b: OutputLook | null): boolean {
  if (a === b) return true
  if (!a || !b) return !a && !b
  const mapA = a.map ?? null
  const mapB = b.map ?? null
  const sameMap =
    !mapA && !mapB
      ? true
      : !!mapA &&
        !!mapB &&
        mapA.surfaceId === mapB.surfaceId &&
        (mapA.sceneId ?? '') === (mapB.sceneId ?? '') &&
        (mapA.src ?? '') === (mapB.src ?? '')
  return sameMedia(a.visual, b.visual) && sameMedia(a.audio, b.audio) && a.audioLevel === b.audioLevel && a.visualLevel === b.visualLevel && sameMap
}

/** `undefined` when the field is absent, `false` when it is present but not a slice. */
function readOptionalSlice(value: Record<string, unknown>): MapSlice | null | undefined | false {
  if (!('mapSlice' in value)) return undefined
  if (value.mapSlice === null) return null
  if (!isRecord(value.mapSlice)) return false
  return value.mapSlice as unknown as MapSlice
}
