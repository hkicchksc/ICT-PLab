import fs from 'node:fs'
import path from 'node:path'
import { normalizeCueList } from '../shared/cue-list'
import {
  clampAutoAfterMs,
  clampDmxPriority,
  clampDmxUniverse,
  clampFadeMs,
  clampMidiByte,
  clampMidiChannel,
  clipText,
  dmxDefaultPort,
  isCueTriggerAddress,
  isDmxProtocol,
  isMediaKind,
  isMidiMessage,
  isOscAddress,
  isOscHost,
  isUdpPort,
  mediaKindsFor,
  outputKindOf,
  sanitizeDmxSlots,
  sanitizeOscArgs,
  sanitizeOscMessages,
  type Cue,
  type CueAction,
  type LibraryKind,
  type MediaAsset,
  type OscMessage,
  type OutputDef,
  type OutputLook,
  type ShowFile,
} from '../shared/protocol'

export interface Persisted extends ShowFile {
  standbyCueId: string | null
  looks: Record<string, OutputLook>
}

export function defaultShow(): Persisted {
  return {
    name: 'PLab',
    outputs: [
      { id: 'stage-left', name: 'Stage Left', kind: 'screen' },
      { id: 'stage-right', name: 'Stage Right', kind: 'screen' },
      { id: 'main-audio', name: 'Main Audio', kind: 'screen' },
    ],
    cues: [
      {
        id: 'cue-blackout',
        name: 'Blackout',
        continue: 'manual',
        actions: [
          { id: 'act-bo-l', outputId: 'stage-left', kind: 'blackout' },
          { id: 'act-bo-r', outputId: 'stage-right', kind: 'blackout' },
          { id: 'act-bo-a', outputId: 'main-audio', kind: 'blackout' },
        ],
      },
      {
        id: 'cue-bars',
        name: 'Color bars',
        continue: 'manual',
        actions: [
          {
            id: 'act-bars-l',
            outputId: 'stage-left',
            kind: 'image',
            src: '/media/bars.svg',
            fileName: 'bars.svg',
          },
          {
            id: 'act-bars-r',
            outputId: 'stage-right',
            kind: 'image',
            src: '/media/bars.svg',
            fileName: 'bars.svg',
          },
        ],
      },
      {
        id: 'cue-next',
        name: 'Next look',
        continue: 'manual',
        actions: [],
      },
    ],
    standbyCueId: 'cue-blackout',
    looks: {},
    library: [],
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readOutput(value: unknown): OutputDef | null {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.name !== 'string') return null
  const id = value.id.trim()
  const name = clipText(value.name, 80)
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id) || !name) return null
  const kind = value.kind === 'osc' || value.kind === 'midi' || value.kind === 'dmx' || value.kind === 'map' ? value.kind : 'screen'
  if (kind === 'osc') {
    const host = typeof value.host === 'string' && isOscHost(value.host.trim()) ? value.host.trim() : '127.0.0.1'
    const port = typeof value.port === 'number' && isUdpPort(value.port) ? value.port : 8000
    return { id, name, kind, host, port }
  }
  if (kind === 'dmx') {
    const protocol = isDmxProtocol(value.dmxProtocol) ? value.dmxProtocol : 'e131'
    const universe = clampDmxUniverse(protocol, typeof value.dmxUniverse === 'number' ? value.dmxUniverse : protocol === 'artnet' ? 0 : 1)
    const port = typeof value.port === 'number' && isUdpPort(value.port) ? value.port : dmxDefaultPort(protocol)
    const priority = clampDmxPriority(typeof value.dmxPriority === 'number' ? value.dmxPriority : 100)
    const host = typeof value.host === 'string' && isOscHost(value.host.trim()) ? value.host.trim() : ''
    const output: OutputDef = { id, name, kind, dmxProtocol: protocol, dmxUniverse: universe, dmxPriority: priority, port }
    if (host) output.host = host
    return output
  }
  if (kind === 'midi') {
    const midiPort = typeof value.midiPort === 'string' ? clipText(value.midiPort.replace(/[\r\n]/g, ''), 200) : ''
    return midiPort ? { id, name, kind, midiPort } : { id, name, kind }
  }
  if (kind === 'map') return { id, name, kind }
  return { id, name, kind }
}

function readAction(value: unknown, outputs: OutputDef[]): CueAction | null {
  if (!isRecord(value) || typeof value.id !== 'string' || !isMediaKind(value.kind)) return null
  const id = value.id.trim()
  if (!id) return null
  if (value.kind === 'playCue' || value.kind === 'stopCue') {
    const action: CueAction = { id, outputId: '', kind: value.kind }
    if (typeof value.targetCueId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value.targetCueId.trim())) {
      action.targetCueId = value.targetCueId.trim()
    }
    return action
  }
  if (value.kind === 'map') {
    const action: CueAction = { id, outputId: '', kind: 'map' }
    if (typeof value.surfaceId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value.surfaceId.trim())) {
      action.surfaceId = value.surfaceId.trim()
    }
    if (typeof value.sceneId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value.sceneId.trim())) {
      action.sceneId = value.sceneId.trim()
    }
    return action
  }
  if (typeof value.outputId !== 'string') return null
  const output = outputs.find((item) => item.id === value.outputId)
  if (!output || !mediaKindsFor(outputKindOf(output)).includes(value.kind)) return null
  const action: CueAction = { id, outputId: output.id, kind: value.kind }
  if (value.kind === 'image' || value.kind === 'video' || value.kind === 'audio' || value.kind === 'webpage') {
    if (typeof value.src === 'string' && value.src) action.src = value.src.slice(0, 2000)
    if (typeof value.fileName === 'string' && value.fileName) action.fileName = clipText(value.fileName, 180)
  }
  if (value.kind === 'video' || value.kind === 'audio') {
    action.loop = value.loop === true
    action.volume = typeof value.volume === 'number' && Number.isFinite(value.volume) ? Math.min(1, Math.max(0, value.volume)) : 1
  }
  if (value.kind === 'osc') {
    action.oscAddress = typeof value.oscAddress === 'string' && isOscAddress(value.oscAddress) ? value.oscAddress : '/cue'
    action.oscArgs = Array.isArray(value.oscArgs) ? sanitizeOscArgs(value.oscArgs) : [{ type: 'i', value: 1 }]
  }
  if (value.kind === 'midi') {
    action.midiMessage = isMidiMessage(value.midiMessage) ? value.midiMessage : 'noteOn'
    action.midiChannel = clampMidiChannel(typeof value.midiChannel === 'number' ? value.midiChannel : 1)
    action.midiData1 = clampMidiByte(typeof value.midiData1 === 'number' ? value.midiData1 : 60, 60)
    action.midiData2 = clampMidiByte(typeof value.midiData2 === 'number' ? value.midiData2 : 127, 127)
  }
  if (value.kind === 'dmx') {
    action.dmxSlots = Array.isArray(value.dmxSlots) ? sanitizeDmxSlots(value.dmxSlots) : [{ channel: 1, value: 255 }]
    action.durationMs = clampFadeMs(typeof value.durationMs === 'number' ? value.durationMs : 0)
  }
  if (value.kind === 'fade') {
    action.volume = typeof value.volume === 'number' && Number.isFinite(value.volume) ? Math.min(1, Math.max(0, value.volume)) : 0
    action.durationMs = clampFadeMs(typeof value.durationMs === 'number' ? value.durationMs : 1000)
  }
  if (value.kind === 'title') {
    action.titleText = typeof value.titleText === 'string' ? clipText(value.titleText, 200) : 'Title'
  }
  if (value.kind === 'image' || value.kind === 'video' || value.kind === 'audio' || value.kind === 'webpage' || value.kind === 'title' || value.kind === 'blackout') {
    if (typeof value.fadeInMs === 'number') action.fadeInMs = clampFadeMs(value.fadeInMs)
    if (typeof value.fadeOutMs === 'number') action.fadeOutMs = clampFadeMs(value.fadeOutMs)
    if (value.fadeOthers === true) action.fadeOthers = true
  }
  return action
}

function readCue(value: unknown, outputs: OutputDef[]): Cue | null {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.name !== 'string') return null
  const id = value.id.trim()
  const name = clipText(value.name, 80)
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id) || !name) return null
  const actions = Array.isArray(value.actions)
    ? value.actions.map((action) => readAction(action, outputs)).filter((action): action is CueAction => !!action)
    : []
  const continueMode = value.continue === 'auto' ? 'auto' : value.continue === 'follow' ? 'follow' : 'manual'
  const cue: Cue = { id, name, continue: continueMode, actions }
  if (typeof value.autoAfterMs === 'number') cue.autoAfterMs = clampAutoAfterMs(value.autoAfterMs)
  if (typeof value.preWaitMs === 'number') cue.preWaitMs = clampAutoAfterMs(value.preWaitMs)
  if (typeof value.note === 'string' && value.note.trim()) cue.note = clipText(value.note, 400)
  if (typeof value.loopToCueId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value.loopToCueId.trim())) {
    cue.loopToCueId = value.loopToCueId.trim()
  }
  if (typeof value.followActionId === 'string' && actions.some((action) => action.id === value.followActionId)) {
    cue.followActionId = value.followActionId
  }
  if (value.role === 'group') {
    cue.role = 'group'
    cue.actions = []
  }
  if (typeof value.parentId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value.parentId.trim())) {
    cue.parentId = value.parentId.trim()
  }
  if (value.collapsed === true) cue.collapsed = true
  if (typeof value.oscTrigger === 'string') {
    const address = value.oscTrigger.trim().replace(/\/+$/, '')
    if (isCueTriggerAddress(address)) cue.oscTrigger = address
  }
  if (value.oscTriggerStandby === true) cue.oscTriggerStandby = true
  return cue
}

export function readCueList(value: unknown, outputs: OutputDef[]): Cue[] {
  if (!Array.isArray(value)) return []
  return normalizeCueList(value.map((cue) => readCue(cue, outputs)).filter((cue): cue is Cue => !!cue))
}

function readMapRef(value: unknown): { surfaceId: string; sceneId: string } | null {
  if (!isRecord(value) || typeof value.surfaceId !== 'string' || typeof value.sceneId !== 'string') return null
  const surfaceId = value.surfaceId.trim()
  const sceneId = value.sceneId.trim()
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(surfaceId) || !/^[A-Za-z0-9_-]{1,80}$/.test(sceneId)) return null
  return { surfaceId, sceneId }
}

function readLook(value: unknown, outputs: OutputDef[]): OutputLook | null {
  if (!isRecord(value) || typeof value.cueId !== 'string' || typeof value.goAt !== 'number') return null
  const visual = value.visual == null ? null : readAction(value.visual, outputs)
  const audio = value.audio == null ? null : readAction(value.audio, outputs)
  if (value.visual && !visual) return null
  if (value.audio && !audio) return null
  const map = readMapRef(value.map)
  if (!visual && !audio && !map) return null
  const look: OutputLook = { cueId: value.cueId, goAt: value.goAt, visual, audio }
  if (typeof value.audioLevel === 'number' && Number.isFinite(value.audioLevel)) look.audioLevel = Math.min(1, Math.max(0, value.audioLevel))
  if (typeof value.visualLevel === 'number' && Number.isFinite(value.visualLevel)) look.visualLevel = Math.min(1, Math.max(0, value.visualLevel))
  if (map) look.map = map
  return look
}

function readLibrary(value: unknown): MediaAsset[] {
  if (!Array.isArray(value)) return []
  const assets: MediaAsset[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.src !== 'string') continue
    const id = item.id.trim()
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(id) || seen.has(id)) continue
    if (!item.src.startsWith('/media/') || item.src.includes('..')) continue
    const kind: LibraryKind | null = item.kind === 'image' || item.kind === 'video' || item.kind === 'audio' ? item.kind : null
    if (!kind) continue
    seen.add(id)
    const bytes = typeof item.bytes === 'number' && Number.isFinite(item.bytes) && item.bytes >= 0 ? Math.round(item.bytes) : 0
    assets.push({
      id,
      fileName: typeof item.fileName === 'string' && item.fileName.trim() ? clipText(item.fileName, 180) : 'file',
      src: item.src.slice(0, 300),
      kind,
      bytes,
    })
  }
  return assets
}

export function sanitizeShow(value: unknown): Persisted {
  const fallback = defaultShow()
  if (!isRecord(value)) return fallback
  const outputs = Array.isArray(value.outputs)
    ? value.outputs.map(readOutput).filter((output): output is OutputDef => !!output)
    : []
  const outputIds = new Set(outputs.map((output) => output.id))
  const cues = normalizeCueList(
    Array.isArray(value.cues) ? value.cues.map((cue) => readCue(cue, outputs)).filter((cue): cue is Cue => !!cue) : [],
  )
  const name = typeof value.name === 'string' && value.name.trim() ? clipText(value.name, 80) : fallback.name
  let standbyCueId = typeof value.standbyCueId === 'string' ? value.standbyCueId : null
  if (standbyCueId && !cues.some((cue) => cue.id === standbyCueId)) standbyCueId = cues[0]?.id ?? null
  const looks: Record<string, OutputLook> = {}
  if (isRecord(value.looks)) {
    for (const [outputId, look] of Object.entries(value.looks)) {
      if (!outputIds.has(outputId)) continue
      const parsed = readLook(look, outputs)
      if (parsed) looks[outputId] = parsed
    }
  }
  const oscPanic = readOscMessages(value.oscPanic)
  const oscHardStop = readOscMessages(value.oscHardStop)
  return {
    name,
    locked: value.locked === true,
    outputs,
    cues,
    standbyCueId,
    looks,
    library: readLibrary(value.library),
    ...(oscPanic.length > 0 ? { oscPanic } : {}),
    ...(oscHardStop.length > 0 ? { oscHardStop } : {}),
  }
}

function readOscMessages(value: unknown): OscMessage[] {
  return sanitizeOscMessages(value)
}

export class ShowStore {
  data: Persisted

  constructor(private readonly file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    if (!fs.existsSync(file)) {
      this.data = defaultShow()
      this.save()
      return
    }
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    this.data = sanitizeShow(parsed)
  }

  save(): void {
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2))
  }
}
