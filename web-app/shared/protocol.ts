export const GO_LEAD_MS = 150

export type MediaKind = 'image' | 'video' | 'audio' | 'webpage' | 'blackout'

export interface OutputDef {
  id: string
  name: string
}

export interface CueAction {
  id: string
  outputId: string
  kind: MediaKind
  src?: string
  fileName?: string
  loop?: boolean
  volume?: number
}

export interface Cue {
  id: string
  name: string
  continue: 'manual'
  actions: CueAction[]
}

export interface ShowFile {
  name: string
  outputs: OutputDef[]
  cues: Cue[]
}

/** What one output machine should be showing after the cues that targeted it. */
export interface OutputLook {
  cueId: string
  goAt: number
  visual: CueAction | null
  audio: CueAction | null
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

export interface LiveSnapshot {
  revision: number
  standbyCueId: string | null
  looks: Record<string, OutputLook | null>
  controllers: ControllerPresence[]
  outputs: OutputPresence[]
}

export interface ActionPatch {
  outputId?: string
  kind?: MediaKind
  src?: string | null
  fileName?: string | null
  loop?: boolean
  volume?: number
}

export type ClientMessage =
  | { type: 'hello'; role: 'controller'; name: string }
  | { type: 'hello'; role: 'output'; outputId: string }
  | { type: 'rename'; name: string }
  | { type: 'renameShow'; name: string }
  | { type: 'go'; cueId: string }
  | { type: 'panic' }
  | { type: 'setStandby'; cueId: string }
  | { type: 'clock'; seq: number; clientSent: number }
  | { type: 'armStatus'; cueId: string; outputId: string; ready: boolean }
  | { type: 'addOutput'; name: string }
  | { type: 'renameOutput'; outputId: string; name: string }
  | { type: 'removeOutput'; outputId: string }
  | { type: 'addCue' }
  | { type: 'updateCue'; cueId: string; name: string }
  | { type: 'deleteCue'; cueId: string }
  | { type: 'moveCue'; cueId: string; direction: 'up' | 'down' }
  | { type: 'addAction'; cueId: string; outputId: string; kind: MediaKind }
  | { type: 'updateAction'; cueId: string; actionId: string; patch: ActionPatch }
  | { type: 'removeAction'; cueId: string; actionId: string }

export type ServerMessage =
  | { type: 'state'; show: ShowFile; live: LiveSnapshot; serverNow: number }
  | { type: 'clock'; seq: number; clientSent: number; serverRecv: number; serverSent: number }
  | { type: 'arm'; cueId: string | null; actions: CueAction[] }
  | { type: 'fire'; cueId: string; goAt: number; actions: CueAction[] }
  | { type: 'sync'; look: OutputLook | null }
  | { type: 'panic' }
  | { type: 'rejected'; reason: string }

const KINDS: readonly MediaKind[] = ['image', 'video', 'audio', 'webpage', 'blackout']

export function clipText(value: string, max: number): string {
  return value.trim().slice(0, max)
}

export function isMediaKind(value: unknown): value is MediaKind {
  return typeof value === 'string' && (KINDS as readonly string[]).includes(value)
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
  return patch
}

export function parseClientMessage(value: unknown): ClientMessage | null {
  if (!isRecord(value) || typeof value.type !== 'string') return null
  switch (value.type) {
    case 'hello': {
      if (value.role === 'controller' && typeof value.name === 'string') {
        return { type: 'hello', role: 'controller', name: clipText(value.name, 80) }
      }
      const outputId = readId(value.outputId)
      if (value.role === 'output' && outputId) return { type: 'hello', role: 'output', outputId }
      return null
    }
    case 'rename':
    case 'renameShow':
    case 'addOutput': {
      if (typeof value.name !== 'string') return null
      return { type: value.type, name: clipText(value.name, 80) }
    }
    case 'go':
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
      if (value.type === 'setStandby') return { type: 'setStandby', cueId }
      return { type: 'deleteCue', cueId }
    }
    case 'panic':
    case 'addCue':
      return { type: value.type }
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
      if (!cueId || typeof value.name !== 'string') return null
      return { type: 'updateCue', cueId, name: clipText(value.name, 80) }
    }
    case 'moveCue': {
      const cueId = readId(value.cueId)
      if (!cueId || (value.direction !== 'up' && value.direction !== 'down')) return null
      return { type: 'moveCue', cueId, direction: value.direction }
    }
    case 'addAction': {
      const cueId = readId(value.cueId)
      const outputId = readId(value.outputId)
      if (!cueId || !outputId || !isMediaKind(value.kind)) return null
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
    case 'arm':
      if (!Array.isArray(value.actions)) return null
      if (value.cueId !== null && typeof value.cueId !== 'string') return null
      return { type: 'arm', cueId: (value.cueId as string | null) ?? null, actions: value.actions as CueAction[] }
    case 'fire':
      if (typeof value.cueId !== 'string' || typeof value.goAt !== 'number' || !Array.isArray(value.actions)) return null
      return { type: 'fire', cueId: value.cueId, goAt: value.goAt, actions: value.actions as CueAction[] }
    case 'sync':
      if (value.look !== null && !isRecord(value.look)) return null
      return { type: 'sync', look: (value.look as OutputLook | null) ?? null }
    case 'panic':
      return { type: 'panic' }
    case 'rejected':
      if (typeof value.reason !== 'string') return null
      return { type: 'rejected', reason: value.reason }
    default:
      return null
  }
}

function cloneAction(action: CueAction): CueAction {
  return structuredClone(action)
}

/**
 * Fold a cue's actions for one output onto the look already playing there.
 * Image and web page replace the picture. Video replaces the picture.
 * Audio replaces the audio bed. Blackout clears both. Other layers stay.
 */
export function reduceLook(
  prev: OutputLook | null,
  cueId: string,
  goAt: number,
  actions: CueAction[],
): OutputLook | null {
  let visual = prev?.visual ? cloneAction(prev.visual) : null
  let audio = prev?.audio ? cloneAction(prev.audio) : null
  for (const action of actions) {
    if (action.kind === 'blackout') {
      visual = null
      audio = null
    } else if (action.kind === 'audio') {
      audio = cloneAction(action)
    } else {
      visual = cloneAction(action)
    }
  }
  if (!visual && !audio) return null
  return { cueId, goAt, visual, audio }
}

export function sameMedia(a: CueAction | null, b: CueAction | null): boolean {
  if (a === b) return true
  if (!a || !b) return !a && !b
  return (
    a.kind === b.kind &&
    (a.src ?? '') === (b.src ?? '') &&
    !!a.loop === !!b.loop &&
    (a.volume ?? 1) === (b.volume ?? 1)
  )
}

export function sameLook(a: OutputLook | null, b: OutputLook | null): boolean {
  if (a === b) return true
  if (!a || !b) return !a && !b
  return sameMedia(a.visual, b.visual) && sameMedia(a.audio, b.audio)
}
