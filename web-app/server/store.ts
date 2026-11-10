import fs from 'node:fs'
import path from 'node:path'
import {
  clipText,
  isMediaKind,
  type Cue,
  type CueAction,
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
    name: 'SyncLab',
    outputs: [
      { id: 'stage-left', name: 'Stage Left' },
      { id: 'stage-right', name: 'Stage Right' },
      { id: 'main-audio', name: 'Main Audio' },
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
  return { id, name }
}

function readAction(value: unknown, outputIds: Set<string>): CueAction | null {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.outputId !== 'string') return null
  if (!isMediaKind(value.kind) || !outputIds.has(value.outputId)) return null
  const action: CueAction = { id: value.id.trim(), outputId: value.outputId, kind: value.kind }
  if (typeof value.src === 'string' && value.src) action.src = value.src.slice(0, 2000)
  if (typeof value.fileName === 'string' && value.fileName) action.fileName = clipText(value.fileName, 180)
  if (typeof value.loop === 'boolean') action.loop = value.loop
  if (typeof value.volume === 'number' && Number.isFinite(value.volume)) {
    action.volume = Math.min(1, Math.max(0, value.volume))
  }
  return action
}

function readCue(value: unknown, outputIds: Set<string>): Cue | null {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.name !== 'string') return null
  const id = value.id.trim()
  const name = clipText(value.name, 80)
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id) || !name) return null
  const actions = Array.isArray(value.actions)
    ? value.actions.map((action) => readAction(action, outputIds)).filter((action): action is CueAction => !!action)
    : []
  return { id, name, continue: 'manual', actions }
}

function readLook(value: unknown, outputIds: Set<string>): OutputLook | null {
  if (!isRecord(value) || typeof value.cueId !== 'string' || typeof value.goAt !== 'number') return null
  const visual = value.visual === null ? null : readAction(value.visual, outputIds)
  const audio = value.audio === null ? null : readAction(value.audio, outputIds)
  if (value.visual && !visual) return null
  if (value.audio && !audio) return null
  if (!visual && !audio) return null
  return { cueId: value.cueId, goAt: value.goAt, visual, audio }
}

export function sanitizeShow(value: unknown): Persisted {
  const fallback = defaultShow()
  if (!isRecord(value)) return fallback
  const outputs = Array.isArray(value.outputs)
    ? value.outputs.map(readOutput).filter((output): output is OutputDef => !!output)
    : []
  const outputIds = new Set(outputs.map((output) => output.id))
  const cues = Array.isArray(value.cues)
    ? value.cues.map((cue) => readCue(cue, outputIds)).filter((cue): cue is Cue => !!cue)
    : []
  const name = typeof value.name === 'string' && value.name.trim() ? clipText(value.name, 80) : fallback.name
  let standbyCueId = typeof value.standbyCueId === 'string' ? value.standbyCueId : null
  if (standbyCueId && !cues.some((cue) => cue.id === standbyCueId)) standbyCueId = cues[0]?.id ?? null
  const looks: Record<string, OutputLook> = {}
  if (isRecord(value.looks)) {
    for (const [outputId, look] of Object.entries(value.looks)) {
      if (!outputIds.has(outputId)) continue
      const parsed = readLook(look, outputIds)
      if (parsed) looks[outputId] = parsed
    }
  }
  return { name, outputs, cues, standbyCueId, looks }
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
