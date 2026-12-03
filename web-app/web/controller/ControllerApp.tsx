import { useCallback, useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react'
import { cueNumbers, groupMembers, moveCueIds, placeCueIds, type CuePlacement } from '@shared/cue-list'
import {
  DEFAULT_AUTO_AFTER_MS,
  DEFAULT_FADE_MS,
  MAX_AUTO_AFTER_MS,
  MAX_FADE_MS,
  actionSummary,
  clampFadeMs,
  cueWarnings,
  isCueControl,
  isCueTriggerAddress,
  isOscAddress,
  isOscHost,
  isSafeSrc,
  mediaKindsFor,
  outputKindOf,
  type ActionPatch,
  type Cue,
  type CueAction,
  type CueContinue,
  type LiveSnapshot,
  type MediaAsset,
  type MediaKind,
  type MidiMessageKind,
  type OscArg,
  type OscArgType,
  type OscMessage,
  type OutputKind,
  type OutputLook,
  type OutputPresence,
  type ShowFile,
} from '@shared/protocol'
import { openShowSocket, type ShowSocket, type SocketStatus } from '../socket'
import { clampPanelWidth, loadLayout, saveLayout, workspaceColumns, type PanelLayout } from './layout'
import { SettingsDialog } from './SettingsDialog'
import { formatBinding, loadShortcuts, matchShortcut, type ShortcutMap } from './shortcuts'

const OPERATOR_KEY = 'synclab.operator'
const CLIENT_KEY = 'synclab.client'
const PROJECT_KEY = 'synclab.project'

function randomClientId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function browserClientId(): string {
  const existing = sessionStorage.getItem(CLIENT_KEY)
  if (existing && /^[A-Za-z0-9_-]{1,80}$/.test(existing)) return existing
  const created = randomClientId()
  sessionStorage.setItem(CLIENT_KEY, created)
  return created
}

function savedProjectId(): string | undefined {
  const value = sessionStorage.getItem(PROJECT_KEY)
  return value && /^[A-Za-z0-9_-]{1,80}$/.test(value) ? value : undefined
}

function apiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set('x-synclab-client', browserClientId())
  return fetch(input, { ...init, headers })
}

function mediaLabel(action: CueAction | null): string | null {
  if (!action) return null
  return actionSummary(action)
}

const KIND_LABEL: Record<MediaKind, string> = {
  image: 'Image',
  video: 'Video',
  audio: 'Audio',
  webpage: 'Web page',
  blackout: 'Blackout',
  osc: 'OSC',
  midi: 'MIDI',
  fade: 'Fade',
  title: 'Title',
  playCue: 'Play cue',
  stopCue: 'Stop cue',
}

const CUE_TARGET = '__cue__'
const CUE_CONTROL_KINDS: readonly MediaKind[] = ['playCue', 'stopCue']

function devicePill(kind: OutputKind, presence: OutputPresence | undefined): { text: string; tone: string } {
  if (!presence || presence.arm === 'holding') return { text: 'Idle', tone: 'holding' }
  if (presence.arm === 'armed') return { text: 'Ready', tone: 'armed' }
  return { text: kind === 'osc' ? 'Set address' : 'Choose port', tone: 'loading' }
}

function lookLabel(look: OutputLook | null): string {
  if (!look) return 'Black'
  const parts = [mediaLabel(look.visual), mediaLabel(look.audio)].filter((part): part is string => !!part)
  return parts.join(' + ') || 'Black'
}

function presenceLabel(presence: OutputPresence): { text: string; tone: string } {
  const extra = presence.clients > 1 ? ` · ${presence.clients}` : ''
  if (presence.clients === 0) return { text: 'Offline', tone: 'offline' }
  if (presence.arm === 'armed') return { text: `Armed${extra}`, tone: 'armed' }
  if (presence.arm === 'loading') return { text: `Loading${extra}`, tone: 'loading' }
  return { text: `Holding${extra}`, tone: 'holding' }
}

function formatSeconds(ms: number): string {
  const seconds = ms / 1000
  const text = Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1)
  return `${text}s`
}

function formatRemain(ms: number): string {
  const seconds = Math.max(0, ms) / 1000
  const text = seconds >= 10 ? String(Math.ceil(seconds)) : seconds.toFixed(1)
  return `${text}s`
}

function followMark(cue: Cue, cues: Cue[]): string | null {
  const target = cue.loopToCueId ? cues.findIndex((item) => item.id === cue.loopToCueId) : -1
  const targetName = target >= 0 ? `${target + 1} ${cues[target].name}` : ''
  if (cue.continue === 'follow') return targetName ? `Follow → ${targetName}` : 'Follow'
  if (cue.continue !== 'auto') return null
  const after = formatSeconds(cue.autoAfterMs ?? 0)
  if (!targetName) return `Auto ${after}`
  return `Loop → ${targetName} · ${after}`
}

function childCues(cues: Cue[], cue: Cue): Cue[] {
  return cue.role === 'group' ? cues.filter((item) => item.parentId === cue.id) : []
}

function actionsOf(cues: Cue[], cue: Cue): CueAction[] {
  if (cue.role === 'group') return childCues(cues, cue).flatMap((item) => item.actions)
  return cue.actions
}

function controlLabel(action: CueAction, cues: Cue[]): string {
  const verb = action.kind === 'stopCue' ? 'Stop' : 'Play'
  const target = action.targetCueId ? cues.find((item) => item.id === action.targetCueId) : undefined
  if (!target) return `${verb} cue`
  const number = cueNumbers(cues).get(target.id)
  return number ? `${verb} ${number} ${target.name}` : `${verb} ${target.name}`
}

function warningsFor(cue: Cue, cues: Cue[], outputs: ShowFile['outputs'], midiPorts: string[]): string[] {
  const warnings = cue.role === 'group'
    ? childCues(cues, cue).flatMap((item) => cueWarnings(item, outputs, midiPorts))
    : cueWarnings(cue, outputs, midiPorts)
  const owned = cue.role === 'group' ? childCues(cues, cue) : [cue]
  for (const item of owned) {
    for (const action of item.actions) {
      if (!isCueControl(action.kind) || !action.targetCueId) continue
      if (action.targetCueId === item.id || !cues.some((other) => other.id === action.targetCueId)) {
        warnings.push(action.kind === 'stopCue' ? 'Stop target is missing' : 'Play target is missing')
      }
    }
  }
  if (cue.oscTrigger && cues.some((item) => item.id !== cue.id && item.oscTrigger === cue.oscTrigger)) {
    warnings.push('Another cue uses this OSC trigger')
  }
  return warnings
}

function sameCueOrder(cues: Cue[], next: Cue[]): boolean {
  return next.length === cues.length && next.every((cue, index) => cue.id === cues[index]?.id)
}

function followMode(cue: Cue): 'wait' | 'auto' | 'follow' | 'loop' {
  if (cue.continue === 'follow') return 'follow'
  if (cue.continue !== 'auto') return 'wait'
  return cue.loopToCueId ? 'loop' : 'auto'
}

function acceptFor(kind: MediaKind): string {
  if (kind === 'image') return 'image/*,.svg,.webp'
  if (kind === 'video') return 'video/*,.mp4,.webm,.mov,.m4v'
  if (kind === 'audio') return 'audio/*,.mp3,.wav,.ogg,.m4a,.aac,.flac'
  return ''
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

function cueIsPlaying(cueId: string, looks: LiveSnapshot['looks'] | undefined): boolean {
  if (!looks) return false
  return Object.values(looks).some((look) => look?.cueId === cueId)
}

function cuePending(live: LiveSnapshot | null, cueId: string): LiveSnapshot['pendingAuto'] {
  if (!live) return null
  if (live.pendingAuto?.cueId === cueId) return live.pendingAuto
  for (const run of live.groupRuns ?? []) {
    if (run.pending?.cueId === cueId) return run.pending
  }
  return null
}

function outputCueUses(cues: Cue[], outputId: string): number {
  let count = 0
  for (const cue of cues) for (const action of cue.actions) if (action.outputId === outputId) count += 1
  return count
}

function mediaUses(cues: Cue[], looks: LiveSnapshot['looks'] | undefined, src: string): number {
  let count = 0
  for (const cue of cues) for (const action of cue.actions) if (action.src === src) count += 1
  for (const look of Object.values(looks ?? {})) {
    if (!look) continue
    if (look.visual?.src === src) count += 1
    if (look.audio?.src === src) count += 1
  }
  return count
}

function confirmCueDelete(cues: Cue[], ids: string[]): boolean {
  const targets = cues.filter((cue) => ids.includes(cue.id))
  if (!targets.length) return false
  if (targets.length === 1) {
    const cue = targets[0]
    if (cue.role === 'group') {
      const kids = cues.filter((item) => item.parentId === cue.id).length
      const detail = kids === 0 ? '' : kids === 1 ? ' The cue inside it is deleted too.' : ` The ${kids} cues inside it are deleted too.`
      return window.confirm(`Delete group "${cue.name}"?${detail}`)
    }
    return window.confirm(`Delete cue "${cue.name}"?`)
  }
  const selected = new Set(ids)
  let buried = 0
  for (const cue of cues) {
    if (cue.role !== 'group' || !selected.has(cue.id)) continue
    for (const child of cues) if (child.parentId === cue.id && !selected.has(child.id)) buried += 1
  }
  const detail = buried ? ' Cues inside a selected group are deleted too.' : ''
  return window.confirm(`Delete ${targets.length} cues?${detail}`)
}

async function errorText(response: Response, fallback: string): Promise<string> {
  try {
    const body = (await response.json()) as { error?: string }
    return body.error || fallback
  } catch {
    return fallback
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const field = target.closest('input, textarea, select, [contenteditable="true"]')
  if (!field) return false
  if (field instanceof HTMLInputElement) {
    const skip = ['button', 'checkbox', 'radio', 'file', 'submit', 'reset', 'color']
    if (skip.includes(field.type)) return false
  }
  return true
}

function normalizePage(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return ''
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  return isSafeSrc(withScheme) ? withScheme : null
}

export function ControllerApp() {
  const sockRef = useRef<ShowSocket | null>(null)
  const knownCueIds = useRef<Set<string>>(new Set())
  const selectNew = useRef(false)
  const anchorRef = useRef<string | null>(null)
  const pendingSelect = useRef<((cues: Cue[]) => { id: string; ids: string[] } | null) | null>(null)
  const selectedIdRef = useRef<string | null>(null)
  const spaceArmedId = useRef<string | null>(null)
  const goFromId = useRef<string | null>(null)
  const statusRef = useRef<SocketStatus>('connecting')
  const [status, setStatus] = useState<SocketStatus>('connecting')
  const [show, setShow] = useState<ShowFile | null>(null)
  const [live, setLive] = useState<LiveSnapshot | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [clipboard, setClipboard] = useState<Cue[] | null>(null)
  const [openActions, setOpenActions] = useState<Set<string>>(new Set())
  const [hosts, setHosts] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [uploadingId, setUploadingId] = useState<string | null>(null)
  const [operator, setOperator] = useState(() => localStorage.getItem(OPERATOR_KEY) || 'Operator')
  const [outputDraft, setOutputDraft] = useState('')
  const [outputKind, setOutputKind] = useState<OutputKind>('screen')
  const [skew, setSkew] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  const [draggingIds, setDraggingIds] = useState<string[]>([])
  const [dropTarget, setDropTarget] = useState<{ id: string; placement: CuePlacement } | null>(null)
  const draggingIdsRef = useRef<string[]>([])
  const projectMenuRef = useRef<HTMLDetailsElement>(null)
  const [cueMenu, setCueMenu] = useState<{ cueId: string; x: number; y: number } | null>(null)
  const [shortcuts, setShortcuts] = useState<ShortcutMap>(() => loadShortcuts())
  const [layout, setLayout] = useState<PanelLayout>(() => loadLayout())
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [cueAck, setCueAck] = useState<{ cueId: string; tick: number; kind: 'play' | 'go' } | null>(null)
  const layoutRef = useRef(layout)
  layoutRef.current = layout
  const showRef = useRef(show)
  showRef.current = show
  statusRef.current = status

  const send = useCallback((msg: Parameters<ShowSocket['send']>[0]) => {
    sockRef.current?.send(msg)
  }, [])

  const patchLayout = useCallback((patch: Partial<PanelLayout>) => {
    setLayout((current) => {
      const next = { ...current, ...patch }
      saveLayout(next)
      return next
    })
  }, [])

  useEffect(() => {
    const sock = openShowSocket({
      hello: () => ({
        type: 'hello',
        role: 'controller',
        name: localStorage.getItem(OPERATOR_KEY) || 'Operator',
        clientId: browserClientId(),
        projectId: savedProjectId(),
      }),
      onStatus: setStatus,
      onMessage: (msg) => {
        if (msg.type === 'rejected') {
          setError(msg.reason)
          return
        }
        if (msg.type !== 'state') return
        if (selectNew.current) {
          const fresh = msg.show.cues.find((cue) => !knownCueIds.current.has(cue.id))
          if (fresh) {
            setSelectedId(fresh.id)
            setSelectedIds([fresh.id])
            anchorRef.current = fresh.id
            selectNew.current = false
          }
        }
        if (pendingSelect.current) {
          const picked = pendingSelect.current(msg.show.cues)
          if (picked) {
            setSelectedId(picked.id)
            setSelectedIds(picked.ids)
            anchorRef.current = picked.id
            pendingSelect.current = null
          }
        }
        knownCueIds.current = new Set(msg.show.cues.map((cue) => cue.id))
        sessionStorage.setItem(PROJECT_KEY, msg.live.activeProjectId)
        setSkew(msg.serverNow - Date.now())
        setShow(msg.show)
        setLive(msg.live)
      },
    })
    sockRef.current = sock
    return () => sock.close()
  }, [])

  useEffect(() => {
    fetch('/api/info')
      .then((response) => response.json())
      .then((body: { hosts?: string[] }) => setHosts(body.hosts ?? []))
      .catch(() => setHosts([]))
  }, [])

  useEffect(() => {
    if (!error) return
    const timer = window.setTimeout(() => setError(null), 3500)
    return () => window.clearTimeout(timer)
  }, [error])

  useEffect(() => {
    document.title = show ? `${show.name} · SyncLab` : 'SyncLab'
  }, [show?.name])

  useEffect(() => {
    if (!show) return
    const ids = new Set(show.cues.map((cue) => cue.id))
    setSelectedIds((current) => {
      const next = current.filter((id) => ids.has(id))
      return next.length === current.length ? current : next
    })
    setSelectedId((current) => {
      if (current && ids.has(current)) return current
      const still = selectedIds.filter((id) => ids.has(id))
      if (still.length) return still[still.length - 1]
      return live?.standbyCueId && ids.has(live.standbyCueId) ? live.standbyCueId : (show.cues[0]?.id ?? null)
    })
  }, [show, live?.standbyCueId, selectedIds])

  useEffect(() => {
    selectedIdRef.current = selectedId
  }, [selectedId])

  useEffect(() => {
    const from = goFromId.current
    if (!from) return
    if (selectedIdRef.current !== from) {
      goFromId.current = null
      return
    }
    const standby = live?.standbyCueId ?? null
    if (standby === from) return
    goFromId.current = null
    spaceArmedId.current = null
    if (!standby || !show?.cues.some((cue) => cue.id === standby)) return
    selectedIdRef.current = standby
    setSelectedId(standby)
    setSelectedIds([standby])
    anchorRef.current = standby
  }, [live?.standbyCueId, show])

  useEffect(() => {
    document.querySelector('[data-standby="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [live?.standbyCueId])

  useEffect(() => {
    document.querySelector('[data-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [selectedId])

  const pendingCueId = live?.pendingAuto?.cueId ?? null
  const groupClock = (live?.groupRuns ?? []).some((run) => !!run.pending && !run.pending.followCueId)
  const fadingUntil = live?.fadingUntil ?? null
  useEffect(() => {
    if (!pendingCueId && !fadingUntil && !groupClock) return
    setNow(Date.now())
    const id = window.setInterval(() => setNow(Date.now()), 200)
    return () => window.clearInterval(id)
  }, [pendingCueId, fadingUntil, groupClock])

  const standby = show?.cues.find((cue) => cue.id === live?.standbyCueId) ?? null
  const selected = show?.cues.find((cue) => cue.id === selectedId) ?? null

  const acknowledgeCue = useCallback((cueId: string, kind: 'play' | 'go') => {
    setCueAck({ cueId, tick: Date.now(), kind })
  }, [])

  const go = useCallback(() => {
    if (!live?.standbyCueId || status !== 'open') return
    spaceArmedId.current = null
    if (selectedIdRef.current === live.standbyCueId) goFromId.current = live.standbyCueId
    send({ type: 'go', cueId: live.standbyCueId })
    acknowledgeCue(live.standbyCueId, 'go')
  }, [acknowledgeCue, live?.standbyCueId, send, status])

  const fadeOrCut = useCallback(() => {
    if (status !== 'open') return
    const until = live?.fadingUntil
    if (until && until > Date.now() + skew) send({ type: 'panic' })
    else send({ type: 'fadeStop' })
  }, [live?.fadingUntil, send, skew, status])

  const chosenIds = useCallback((): string[] => {
    if (selectedIds.length) return selectedIds
    return selectedId ? [selectedId] : []
  }, [selectedId, selectedIds])

  const copyCues = useCallback(() => {
    const cues = show?.cues
    if (!cues) return
    const ids = new Set(chosenIds())
    const taken = new Set<string>()
    const out: Cue[] = []
    for (const cue of cues) {
      if (taken.has(cue.id) || !ids.has(cue.id)) continue
      if (cue.role === 'group') {
        out.push(cue)
        taken.add(cue.id)
        for (const child of cues) {
          if (child.parentId !== cue.id) continue
          out.push(child)
          taken.add(child.id)
        }
        continue
      }
      const copy: Cue = { ...cue, actions: cue.actions.map((action) => ({ ...action, oscArgs: action.oscArgs?.map((arg) => ({ ...arg })) })) }
      delete copy.parentId
      out.push(copy)
      taken.add(cue.id)
    }
    if (out.length) setClipboard(structuredClone(out))
  }, [chosenIds, show])

  const pasteCues = useCallback(() => {
    if (!clipboard?.length || !show || show.locked) return
    const ids = new Set(chosenIds())
    const last = [...show.cues].reverse().find((cue) => ids.has(cue.id))
    const before = new Set(show.cues.map((cue) => cue.id))
    pendingSelect.current = (cues) => {
      const fresh = cues.filter((cue) => !before.has(cue.id))
      if (!fresh.length) return null
      return { id: fresh[0].id, ids: fresh.map((cue) => cue.id) }
    }
    send({ type: 'pasteCues', afterCueId: last?.id ?? null, cues: clipboard })
  }, [chosenIds, clipboard, send, show])

  const groupSelected = useCallback(() => {
    if (!show || show.locked) return
    const ids = chosenIds()
    if (groupMembers(show.cues, ids).length < 2) return
    const before = new Set(show.cues.map((cue) => cue.id))
    pendingSelect.current = (cues) => {
      const fresh = cues.find((cue) => cue.role === 'group' && !before.has(cue.id))
      return fresh ? { id: fresh.id, ids: [fresh.id] } : null
    }
    send({ type: 'groupCues', cueIds: ids })
  }, [chosenIds, send, show])

  const ungroupSelected = useCallback(() => {
    if (!show || show.locked) return
    const ids = chosenIds().filter((id) => show.cues.some((cue) => cue.id === id && cue.role === 'group'))
    if (!ids.length) return
    send({ type: 'ungroupCues', cueIds: ids })
  }, [chosenIds, send, show])

  const deleteCues = useCallback((ids: string[]) => {
    if (!show || show.locked || !ids.length) return
    if (!confirmCueDelete(show.cues, ids)) return
    if (ids.length === 1) send({ type: 'deleteCue', cueId: ids[0] })
    else send({ type: 'deleteCues', cueIds: ids })
  }, [send, show])

  const deleteSelected = useCallback(() => {
    deleteCues(chosenIds())
  }, [chosenIds, deleteCues])

  const clearDrag = useCallback(() => {
    draggingIdsRef.current = []
    setDraggingIds([])
    setDropTarget(null)
  }, [])

  const placementFor = useCallback((cue: Cue, clientY: number, top: number, height: number): CuePlacement => {
    const y = (clientY - top) / Math.max(height, 1)
    if (cue.role === 'group') {
      if (y < 0.25) return 'before'
      if (y > 0.75) return 'after'
      return 'into'
    }
    return y < 0.5 ? 'before' : 'after'
  }, [])

  const onCueDragStart = useCallback(
    (event: DragEvent<HTMLElement>, cueId: string) => {
      if (!show || show.locked) {
        event.preventDefault()
        return
      }
      const selected = chosenIds()
      const ids = selected.includes(cueId) && selected.length > 1 ? selected : [cueId]
      draggingIdsRef.current = ids
      setDraggingIds(ids)
      setDropTarget(null)
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('text/plain', ids.join(','))
    },
    [chosenIds, show],
  )

  const onCueDragOver = useCallback(
    (event: DragEvent<HTMLElement>, cue: Cue) => {
      const ids = draggingIdsRef.current
      if (!ids.length || !show || show.locked) return
      if (ids.includes(cue.id)) {
        setDropTarget(null)
        return
      }
      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
      const rect = event.currentTarget.getBoundingClientRect()
      const placement = placementFor(cue, event.clientY, rect.top, rect.height)
      setDropTarget((current) => (current?.id === cue.id && current.placement === placement ? current : { id: cue.id, placement }))
    },
    [placementFor, show],
  )

  const onCueDrop = useCallback(
    (event: DragEvent<HTMLElement>, cue: Cue) => {
      event.preventDefault()
      const ids = draggingIdsRef.current
      if (!ids.length || !show || show.locked || ids.includes(cue.id)) {
        clearDrag()
        return
      }
      const rect = event.currentTarget.getBoundingClientRect()
      const placement = placementFor(cue, event.clientY, rect.top, rect.height)
      const next = placeCueIds(show.cues, ids, cue.id, placement)
      if (!sameCueOrder(show.cues, next) || next.some((item, index) => item.parentId !== show.cues[index]?.parentId)) {
        send({ type: 'placeCues', cueIds: ids, targetId: cue.id, placement })
      }
      clearDrag()
    },
    [clearDrag, placementFor, send, show],
  )

  const selectCue = useCallback(
    (event: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }, cueId: string, visible: string[]) => {
      spaceArmedId.current = null
      selectedIdRef.current = cueId
      if (event.shiftKey && anchorRef.current) {
        const start = visible.indexOf(anchorRef.current)
        const end = visible.indexOf(cueId)
        if (start >= 0 && end >= 0) {
          const [lo, hi] = start < end ? [start, end] : [end, start]
          setSelectedIds(visible.slice(lo, hi + 1))
          setSelectedId(cueId)
          return
        }
      }
      if (event.metaKey || event.ctrlKey) {
        setSelectedIds((current) => {
          const base = current.length ? current : selectedId ? [selectedId] : []
          return base.includes(cueId) ? base.filter((id) => id !== cueId) : [...base, cueId]
        })
        setSelectedId(cueId)
        anchorRef.current = cueId
        return
      }
      setSelectedIds([cueId])
      setSelectedId(cueId)
      anchorRef.current = cueId
    },
    [selectedId],
  )

  const undoShow = useCallback(() => {
    if (show?.locked || !live?.canUndo) return
    send({ type: 'undo' })
  }, [live?.canUndo, send, show?.locked])

  const redoShow = useCallback(() => {
    if (show?.locked || !live?.canRedo) return
    send({ type: 'redo' })
  }, [live?.canRedo, send, show?.locked])

  const moveSelection = useCallback((direction: -1 | 1) => {
    const cues = showRef.current?.cues
    if (!cues) return
    const visible = cues
      .filter((cue) => {
        if (!cue.parentId) return true
        const parent = cues.find((item) => item.id === cue.parentId)
        return !(parent?.role === 'group' && parent.collapsed)
      })
      .map((cue) => cue.id)
    if (!visible.length) return
    const current = selectedIdRef.current && visible.includes(selectedIdRef.current) ? selectedIdRef.current : null
    const index = current ? visible.indexOf(current) : direction > 0 ? -1 : visible.length
    const next = visible[Math.min(visible.length - 1, Math.max(0, index + direction))]
    if (!next || next === selectedIdRef.current) return
    spaceArmedId.current = null
    selectedIdRef.current = next
    setSelectedId(next)
    setSelectedIds([next])
    anchorRef.current = next
  }, [])

  const setStandbySelected = useCallback(() => {
    if (!selectedId || status !== 'open') return
    send({ type: 'setStandby', cueId: selectedId })
  }, [selectedId, send, status])

  useEffect(() => {
    if (!cueAck) return
    const timer = window.setTimeout(() => {
      setCueAck((current) => (current?.tick === cueAck.tick ? null : current))
    }, 1800)
    return () => window.clearTimeout(timer)
  }, [cueAck])

  const playSelected = useCallback(() => {
    if (!selectedId || status !== 'open') return
    send({ type: 'playCue', cueId: selectedId })
    acknowledgeCue(selectedId, 'play')
  }, [acknowledgeCue, selectedId, send, status])

  const pressSpace = useCallback(() => {
    if (statusRef.current !== 'open') return
    const selected = selectedIdRef.current
    if (!selected) {
      const standby = live?.standbyCueId
      if (standby) {
        send({ type: 'go', cueId: standby })
        acknowledgeCue(standby, 'go')
      }
      return
    }
    if (spaceArmedId.current !== selected) {
      spaceArmedId.current = selected
      if (live?.standbyCueId !== selected) send({ type: 'setStandby', cueId: selected })
      return
    }
    spaceArmedId.current = null
    goFromId.current = selected
    send({ type: 'go', cueId: selected })
    acknowledgeCue(selected, 'go')
  }, [acknowledgeCue, live?.standbyCueId, send])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (settingsOpen) return
      if (isEditableTarget(event.target)) return
      if (event.code === 'Escape' && !event.repeat && cueMenu) {
        event.preventDefault()
        event.stopPropagation()
        setCueMenu(null)
        return
      }
      const key = event.key.toLowerCase()
      if ((event.ctrlKey || event.metaKey) && !event.altKey && key === 'z') {
        event.preventDefault()
        event.stopPropagation()
        if (event.shiftKey) redoShow()
        else undoShow()
        return
      }
      if ((event.ctrlKey || event.metaKey) && !event.altKey && key === 'y') {
        event.preventDefault()
        event.stopPropagation()
        redoShow()
        return
      }
      if ((event.ctrlKey || event.metaKey) && !event.altKey && key === 'c') {
        event.preventDefault()
        event.stopPropagation()
        copyCues()
        return
      }
      if ((event.ctrlKey || event.metaKey) && !event.altKey && key === 'v') {
        event.preventDefault()
        event.stopPropagation()
        pasteCues()
        return
      }
      if ((event.ctrlKey || event.metaKey) && !event.altKey && key === 'g') {
        event.preventDefault()
        event.stopPropagation()
        groupSelected()
        return
      }
      if ((event.key === 'Delete' || event.key === 'Backspace') && !event.repeat) {
        event.preventDefault()
        event.stopPropagation()
        deleteSelected()
        return
      }
      const action = matchShortcut(event, shortcuts)
      if (!action) return
      event.preventDefault()
      event.stopPropagation()
      if (event.repeat && action !== 'selectUp' && action !== 'selectDown') return
      if (action === 'go') pressSpace()
      else if (action === 'standby') setStandbySelected()
      else if (action === 'playCue') playSelected()
      else if (action === 'selectUp') moveSelection(-1)
      else if (action === 'selectDown') moveSelection(1)
      else if (action === 'fadeStop') fadeOrCut()
      else if (action === 'panic') send({ type: 'panic' })
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [
    copyCues,
    cueMenu,
    deleteSelected,
    fadeOrCut,
    groupSelected,
    moveSelection,
    pasteCues,
    playSelected,
    pressSpace,
    redoShow,
    send,
    setStandbySelected,
    settingsOpen,
    shortcuts,
    undoShow,
  ])

  const targetIds = new Set(
    standby && show
      ? actionsOf(show.cues, standby)
          .filter((action) => !isCueControl(action.kind))
          .map((action) => action.outputId)
      : [],
  )
  const nameOf = (outputId: string) => show?.outputs.find((output) => output.id === outputId)?.name ?? outputId
  const kindOfId = (outputId: string) => outputKindOf(show?.outputs.find((output) => output.id === outputId) ?? { kind: 'screen' })
  const loadingNames = (live?.outputs ?? [])
    .filter((output) => targetIds.has(output.outputId) && kindOfId(output.outputId) === 'screen' && output.clients > 0 && output.arm === 'loading')
    .map((output) => nameOf(output.outputId))
  const setupNames = (live?.outputs ?? [])
    .filter((output) => targetIds.has(output.outputId) && kindOfId(output.outputId) !== 'screen' && output.arm === 'loading')
    .map((output) => nameOf(output.outputId))
  const offlineNames = (live?.outputs ?? [])
    .filter((output) => targetIds.has(output.outputId) && kindOfId(output.outputId) === 'screen' && output.clients === 0)
    .map((output) => nameOf(output.outputId))

  async function upload(cueId: string, actionId: string, file: File) {
    const body = new FormData()
    body.append('file', file)
    setUploadingId(actionId)
    try {
      const response = await apiFetch('/api/media', { method: 'POST', body })
      const payload = (await response.json()) as { url?: string; fileName?: string; error?: string }
      if (!response.ok || !payload.url) {
        setError(payload.error || 'Upload failed')
        return
      }
      send({
        type: 'updateAction',
        cueId,
        actionId,
        patch: { src: payload.url, fileName: payload.fileName ?? file.name },
      })
    } catch {
      setError('Upload failed')
    } finally {
      setUploadingId(null)
    }
  }

  function closeProjects() {
    projectMenuRef.current?.removeAttribute('open')
  }

  async function createProject() {
    const response = await apiFetch('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
    if (!response.ok) setError(await errorText(response, 'Could not create a project'))
  }

  async function openProject(id: string) {
    if (id === live?.activeProjectId) return
    const response = await apiFetch(`/api/projects/${encodeURIComponent(id)}/open`, { method: 'POST' })
    if (!response.ok) setError(await errorText(response, 'Could not open that project'))
  }

  function exportProject() {
    if (!live?.activeProjectId) return
    const link = document.createElement('a')
    link.href = `/api/projects/${encodeURIComponent(live.activeProjectId)}/export`
    link.download = ''
    link.click()
  }

  async function importProject(file: File) {
    const body = new FormData()
    body.append('file', file)
    const response = await apiFetch('/api/projects/import', { method: 'POST', body })
    if (!response.ok) setError(await errorText(response, 'Import failed'))
  }

  async function deleteProject() {
    if (!live?.activeProjectId || live.projects.length < 2) return
    const name = show?.name || 'this project'
    if (!window.confirm(`Delete "${name}"? Its cues and media are removed from this server.`)) return
    const response = await apiFetch(`/api/projects/${encodeURIComponent(live.activeProjectId)}`, { method: 'DELETE' })
    if (!response.ok) setError(await errorText(response, 'Could not delete that project'))
  }

  async function uploadLibrary(file: File) {
    const body = new FormData()
    body.append('file', file)
    setUploadingId('library')
    try {
      const response = await apiFetch('/api/media', { method: 'POST', body })
      if (!response.ok) setError(await errorText(response, 'Upload failed'))
    } catch {
      setError('Upload failed')
    } finally {
      setUploadingId(null)
    }
  }

  function removeOutput(outputId: string, name: string) {
    if (outputCueUses(show?.cues ?? [], outputId) > 0) return
    if (!window.confirm(`Remove "${name}"?`)) return
    send({ type: 'removeOutput', outputId })
  }

  async function removeAsset(id: string, fileName: string) {
    if (!window.confirm(`Remove "${fileName}" from the library?`)) return
    const response = await apiFetch(`/api/media/${encodeURIComponent(id)}`, { method: 'DELETE' })
    if (!response.ok) setError(await errorText(response, 'Could not remove that file'))
  }

  const picked = new Set(chosenIds())
  const numbers = cueNumbers(show?.cues ?? [])
  const visibleCues = (show?.cues ?? []).filter((cue) => {
    if (!cue.parentId) return true
    const parent = show?.cues.find((item) => item.id === cue.parentId)
    return !(parent?.role === 'group' && parent.collapsed)
  })
  const visibleIds = visibleCues.map((cue) => cue.id)
  const canGroup = !!show && !show.locked && groupMembers(show.cues, [...picked]).length >= 2
  const canUngroup = !!show && !show.locked && [...picked].some((id) => show.cues.some((cue) => cue.id === id && cue.role === 'group'))
  const menuCue = cueMenu ? show?.cues.find((cue) => cue.id === cueMenu.cueId) ?? null : null

  function openCueMenu(event: { clientX: number; clientY: number; preventDefault: () => void; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }, cueId: string) {
    event.preventDefault()
    if (!picked.has(cueId) || event.shiftKey || event.metaKey || event.ctrlKey) {
      selectCue({ shiftKey: false, metaKey: false, ctrlKey: false }, cueId, visibleIds)
    }
    const pad = 8
    const width = 300
    const height = 420
    setCueMenu({
      cueId,
      x: Math.max(pad, Math.min(event.clientX, window.innerWidth - width - pad)),
      y: Math.max(pad, Math.min(event.clientY, window.innerHeight - height - pad)),
    })
  }

  return (
    <div className="app" onContextMenu={(event) => {
      if (!(event.target as HTMLElement | null)?.closest('.cue-row, .cue-props-menu')) setCueMenu(null)
    }}>
      <header className="topbar">
        <div className="brand">
          <span className="mark" aria-hidden="true" />
          <span className="word">SyncLab</span>
          {show && (
            <TextCommit
              className="show-name"
              value={show.name}
              ariaLabel="Show name"
              disabled={!!show.locked}
              onCommit={(name) => send({ type: 'renameShow', name })}
            />
          )}
          {show && (
            <button
              type="button"
              className="text-btn"
              disabled={status !== 'open'}
              onClick={() => send({ type: 'setLocked', locked: !show.locked })}
            >
              {show.locked ? 'Unlock' : 'Lock'}
            </button>
          )}
          {show && (
            <>
              <button
                type="button"
                className="text-btn"
                title="Undo (Ctrl+Z)"
                disabled={status !== 'open' || !!show.locked || !live?.canUndo}
                onClick={() => send({ type: 'undo' })}
              >
                Undo
              </button>
              <button
                type="button"
                className="text-btn"
                title="Redo (Ctrl+Y)"
                disabled={status !== 'open' || !!show.locked || !live?.canRedo}
                onClick={() => send({ type: 'redo' })}
              >
                Redo
              </button>
            </>
          )}
          {show && live && (
            <details className="project-menu" ref={projectMenuRef}>
              <summary>Projects</summary>
              <div className="project-panel">
                <p className="project-hint">Each client keeps its own project. Opening one here leaves every other client on the project they already have.</p>
                <div className="project-list">
                  {live.projects.map((project) => (
                    <button
                      key={project.id}
                      type="button"
                      className={project.id === live.activeProjectId ? 'is-active' : ''}
                      onClick={() => {
                        closeProjects()
                        void openProject(project.id)
                      }}
                    >
                      {project.name}
                    </button>
                  ))}
                </div>
                <button type="button" disabled={status !== 'open'} onClick={() => { closeProjects(); void createProject() }}>
                  New project
                </button>
                <button type="button" disabled={status !== 'open'} onClick={() => { closeProjects(); exportProject() }}>
                  Export
                </button>
                <label className="project-import">
                  Import
                  <input
                    type="file"
                    hidden
                    accept=".zip,.json,application/zip,application/json"
                    disabled={status !== 'open'}
                    onChange={(event) => {
                      const file = event.target.files?.[0]
                      event.target.value = ''
                      closeProjects()
                      if (file) void importProject(file)
                    }}
                  />
                </label>
                <button type="button" className="danger" disabled={status !== 'open' || live.projects.length < 2} onClick={() => { closeProjects(); void deleteProject() }}>
                  Delete project
                </button>
              </div>
            </details>
          )}
          <button type="button" className="text-btn" onClick={() => setSettingsOpen(true)} title="Shortcuts, panels, logs">
            Settings
          </button>
          <a className="text-btn" href="/logs" target="_blank" rel="noreferrer" title="Open SyncLab logs">
            Logs
          </a>
          {!layout.cuesVisible && (
            <button type="button" className="text-btn" onClick={() => patchLayout({ cuesVisible: true })}>
              Show cues
            </button>
          )}
          {!layout.inspectorVisible && (
            <button type="button" className="text-btn" onClick={() => patchLayout({ inspectorVisible: true })}>
              Show settings
            </button>
          )}
          {!layout.outputsVisible && (
            <button type="button" className="text-btn" onClick={() => patchLayout({ outputsVisible: true })}>
              Show outputs
            </button>
          )}
        </div>
        <div className="presence">
          {error && <span className="err">{error}</span>}
          <span className={status === 'open' ? 'dot on' : 'dot off'} />
          <span className="conn-label">{status === 'open' ? 'Live' : status === 'closed' ? 'Reconnecting' : 'Connecting'}</span>
          {live && (
            <span className="who" title={live.oscListen > 0 ? '/synclab/go fires the standby cue. A cue number, id, or name on /synclab/cue fires that cue.' : 'The OSC listener is not bound.'}>
              {live.oscListen > 0 ? `OSC ${live.oscListen}` : 'OSC off'}
            </span>
          )}
          {live?.controllers.map((controller) => (
            <span className="who" key={controller.id}>
              {controller.name}
            </span>
          ))}
          <TextCommit
            className="operator"
            value={operator}
            ariaLabel="Your name"
            onCommit={(name) => {
              const next = name.trim() || 'Operator'
              setOperator(next)
              localStorage.setItem(OPERATOR_KEY, next)
              send({ type: 'rename', name: next })
            }}
          />
        </div>
      </header>

      <div className="workspace" style={{ gridTemplateColumns: workspaceColumns(layout) }}>
        {layout.cuesVisible && (
        <aside className="cues">
          <div className="panel-head">
            <h2>Cues{picked.size > 1 ? ` · ${picked.size}` : ''}</h2>
            <div className="head-actions">
              <button type="button" className="text-btn" title="Hide cue list" onClick={() => patchLayout({ cuesVisible: false })}>
                Hide
              </button>
              <button
                type="button"
                className="text-btn"
                disabled={!!show?.locked}
                onClick={() => {
                  pendingSelect.current = null
                  selectNew.current = true
                  send({ type: 'addCue' })
                }}
              >
                Add cue
              </button>
            </div>
          </div>
          <div className="cue-tools">
            <button type="button" className="text-btn" disabled={!canGroup} title="Put the selected cues in a group. GO fires them together. Play runs them in order, and each cue keeps its own After this cue." onClick={groupSelected}>
              Group
            </button>
            <button type="button" className="text-btn" disabled={!canUngroup} title="Take the selected cues out of their group." onClick={ungroupSelected}>
              Ungroup
            </button>
            <button type="button" className="text-btn" disabled={picked.size === 0} title="Copy the selected cues" onClick={copyCues}>
              Copy
            </button>
            <button type="button" className="text-btn" disabled={!clipboard?.length || !!show?.locked} title="Paste after the selection" onClick={pasteCues}>
              Paste
            </button>
          </div>
          <div className="cue-scroll">
            {visibleCues.map((cue) => {
              const isStandby = cue.id === live?.standbyCueId
              const isOsc = cue.id === live?.oscCueId
              const isPlaying = cueIsPlaying(cue.id, live?.looks)
              const isSelected = picked.has(cue.id)
              const mark = followMark(cue, show?.cues ?? [])
              const kids = show ? childCues(show.cues, cue) : []
              const warnings = show ? warningsFor(cue, show.cues, show.outputs, live?.midiPorts ?? []) : []
              const run = cue.role === 'group' ? live?.groupRuns?.find((item) => item.groupId === cue.id) : undefined
              const childRun = cue.parentId ? live?.groupRuns?.find((item) => item.groupId === cue.parentId) : undefined
              const waiting = cuePending(live, cue.id)
              const remain = waiting && !waiting.followCueId ? waiting.goAt - (now + skew) : null
              const followWait = waiting?.followCueId ? 'when media ends' : ''
              const manualNext = childRun && !childRun.pending && childRun.nextCueId === cue.id ? 'next in group' : ''
              const groupLine = cue.role === 'group' ? `${kids.length} ${kids.length === 1 ? 'cue' : 'cues'}` : ''
              const runningLine = run ? 'Playing' : ''
              const childPlaying = cue.role === 'group' && kids.some((kid) => cueIsPlaying(kid.id, live?.looks))
              const showStop = isPlaying || !!run || childPlaying
              const moveIds = picked.has(cue.id) && picked.size > 1 ? [...picked] : [cue.id]
              const actionsOpen = openActions.has(cue.id)
              const showActions = cue.role !== 'group' && cue.actions.length > 0
              const dropClass =
                dropTarget?.id === cue.id
                  ? dropTarget.placement === 'before'
                    ? ' drop-before'
                    : dropTarget.placement === 'after'
                      ? ' drop-after'
                      : ' drop-into'
                  : ''
              const isDragging = draggingIds.includes(cue.id)
              const justAck = cueAck?.cueId === cue.id
              const justPlayed = justAck && cueAck?.kind === 'play'
              const justGo = justAck && cueAck?.kind === 'go'
              return (
                <div key={cue.id} className={cue.parentId ? 'cue-block is-child' : 'cue-block'}>
                  <div
                    className={`cue-row${isSelected ? ' is-selected' : ''}${isStandby ? ' is-standby' : ''}${isOsc ? ' is-osc' : ''}${cue.role === 'group' ? ' is-group' : ''}${run ? ' is-running' : ''}${justAck ? ' is-played' : ''}${isDragging ? ' is-dragging' : ''}${dropClass}`}
                    data-standby={isStandby ? 'true' : 'false'}
                    data-selected={isSelected && selectedId === cue.id ? 'true' : 'false'}
                    onMouseDown={(event) => {
                      const target = event.target as HTMLElement
                      if (target.closest('.cue-grip')) return
                      if (!target.closest('button, a')) return
                      event.preventDefault()
                      const active = document.activeElement
                      if (active instanceof HTMLElement) active.blur()
                    }}
                    onContextMenu={(event) => openCueMenu(event, cue.id)}
                    onDragOver={(event) => onCueDragOver(event, cue)}
                    onDragLeave={(event) => {
                      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                        setDropTarget((current) => (current?.id === cue.id ? null : current))
                      }
                    }}
                    onDrop={(event) => onCueDrop(event, cue)}
                  >
                    {justAck && cueAck && <span key={cueAck.tick} className="cue-played-flash" aria-hidden="true" />}
                    <button
                      type="button"
                      className="cue-grip"
                      draggable={!show?.locked}
                      aria-label="Drag to reorder"
                      title="Drag to reorder"
                      disabled={!!show?.locked}
                      onDragStart={(event) => onCueDragStart(event, cue.id)}
                      onDragEnd={clearDrag}
                    >
                      ⋮⋮
                    </button>
                    {cue.role === 'group' ? (
                      <button
                        type="button"
                        className="twist"
                        aria-expanded={!cue.collapsed}
                        aria-label={cue.collapsed ? 'Expand group' : 'Collapse group'}
                        onClick={() => send({ type: 'updateCue', cueId: cue.id, collapsed: !cue.collapsed })}
                      >
                        {cue.collapsed ? '▸' : '▾'}
                      </button>
                    ) : showActions ? (
                      <button
                        type="button"
                        className="twist"
                        aria-expanded={actionsOpen}
                        aria-label={actionsOpen ? 'Hide actions' : 'Show actions'}
                        onClick={() =>
                          setOpenActions((current) => {
                            const next = new Set(current)
                            if (next.has(cue.id)) next.delete(cue.id)
                            else next.add(cue.id)
                            return next
                          })
                        }
                      >
                        {actionsOpen ? '▾' : '▸'}
                      </button>
                    ) : (
                      <span className="twist-spacer" />
                    )}
                    <button type="button" className="cue-main" onClick={(event) => selectCue(event, cue.id, visibleIds)} onDoubleClick={() => send({ type: 'setStandby', cueId: cue.id })}>
                      <span className="num">{numbers.get(cue.id)}</span>
                      <span className="cue-text">
                        <span className="cue-name">{cue.name}</span>
                        {cue.note && <span className="cue-note">{cue.note}</span>}
                        {cue.oscTrigger && <span className="cue-follow">{cue.oscTrigger}</span>}
                        {(mark || groupLine || runningLine || manualNext || remain !== null || followWait) && (
                          <span className="cue-follow">
                            {[mark, groupLine, runningLine, manualNext, remain !== null ? `in ${formatRemain(remain)}` : followWait]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                        )}
                      </span>
                      {warnings.length > 0 && (
                        <span className="warn-badge" title={warnings.join('\n')}>
                          {warnings.length}
                        </span>
                      )}
                      {isOsc && <span className="osc-hit">OSC</span>}
                      {isStandby && <span className="stby">STBY</span>}
                      {justPlayed && <span className="played-hit">Played</span>}
                      {justGo && <span className="played-hit">GO</span>}
                    </button>
                    <button
                      type="button"
                      className={`cue-play${justPlayed ? ' is-ack' : ''}`}
                      aria-label={justPlayed ? `Played ${cue.name}` : `Play ${cue.name}`}
                      title={
                        justPlayed
                          ? 'Played. Standby stays.'
                          : cue.role === 'group'
                            ? 'Play this group. Cues run in order and each one uses its own After this cue. Other groups keep playing. Standby stays.'
                            : 'Play this cue. Standby stays, and the following cue does not run.'
                      }
                      disabled={status !== 'open'}
                      onClick={() => {
                        send({ type: 'playCue', cueId: cue.id })
                        acknowledgeCue(cue.id, 'play')
                      }}
                    >
                      {justPlayed ? '✓' : '▶'}
                    </button>
                    {showStop && (
                      <button
                        type="button"
                        className="cue-stop"
                        aria-label={`Stop ${cue.name}`}
                        title={
                          cue.role === 'group'
                            ? 'Stop this group and cancel its After this cue chain. Other groups keep playing. Standby stays.'
                            : 'Stop this cue. Standby stays, and the following cue does not run.'
                        }
                        disabled={status !== 'open'}
                        onClick={() => send({ type: 'stopCue', cueId: cue.id })}
                      >
                        ■
                      </button>
                    )}
                    <div className="nudge">
                      <button
                        type="button"
                        aria-label="Move cue up"
                        disabled={!show || !!show.locked || sameCueOrder(show.cues, moveCueIds(show.cues, moveIds, 'up'))}
                        onClick={() => send({ type: 'moveCues', cueIds: moveIds, direction: 'up' })}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        aria-label="Move cue down"
                        disabled={!show || !!show.locked || sameCueOrder(show.cues, moveCueIds(show.cues, moveIds, 'down'))}
                        onClick={() => send({ type: 'moveCues', cueIds: moveIds, direction: 'down' })}
                      >
                        ↓
                      </button>
                    </div>
                  </div>
                  {showActions && actionsOpen && (
                    <ul className="cue-action-list">
                      {cue.actions.map((action) => (
                        <li key={action.id}>
                          {isCueControl(action.kind) ? controlLabel(action, show?.cues ?? []) : `${nameOf(action.outputId)} · ${actionSummary(action)}`}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )
            })}
            {show && show.cues.length === 0 && <p className="empty">No cues yet.</p>}
          </div>
        </aside>
        )}

        {layout.cuesVisible && layout.inspectorVisible && (
          <PanelResize
            ariaLabel="Resize cue list"
            onDrag={(delta) => patchLayout({ cuesWidth: clampPanelWidth(layoutRef.current.cuesWidth + delta) })}
          />
        )}

        {layout.inspectorVisible && (
        <main className="inspector">
          {selected && show ? (
            <CueInspector
              cue={selected}
              cues={show.cues}
              outputs={show.outputs}
              isStandby={selected.id === live?.standbyCueId}
              locked={!!show.locked}
              warnings={warningsFor(selected, show.cues, show.outputs, live?.midiPorts ?? [])}
              library={show.library ?? []}
              uploadingId={uploadingId}
              selectedCount={picked.has(selected.id) ? picked.size : 1}
              oscListen={live?.oscListen ?? 0}
              onHide={() => patchLayout({ inspectorVisible: false })}
              onRename={(name) => send({ type: 'updateCue', cueId: selected.id, name })}
              onUpdate={(patch) => send({ type: 'updateCue', cueId: selected.id, ...patch })}
              onStandby={() => send({ type: 'setStandby', cueId: selected.id })}
              onUngroup={() => send({ type: 'ungroupCues', cueIds: [selected.id] })}
              onDelete={() => {
                const ids = picked.has(selected.id) && picked.size > 1 ? [...picked] : [selected.id]
                deleteCues(ids)
              }}
              onAdd={(outputId, kind) => send({ type: 'addAction', cueId: selected.id, outputId, kind })}
              onPatch={(actionId, patch) => send({ type: 'updateAction', cueId: selected.id, actionId, patch })}
              onRemove={(actionId) => {
                const action = selected.actions.find((item) => item.id === actionId)
                const outputName = show.outputs.find((output) => output.id === action?.outputId)?.name
                const label = !action ? 'this action' : isCueControl(action.kind) ? controlLabel(action, show.cues) : actionSummary(action)
                const where = action && !isCueControl(action.kind) && outputName ? ` on ${outputName}` : ''
                if (!window.confirm(`Remove ${label}${where} from "${selected.name}"?`)) return
                send({ type: 'removeAction', cueId: selected.id, actionId })
              }}
              onUpload={(actionId, file) => void upload(selected.id, actionId, file)}
              onError={setError}
            />
          ) : (
            <>
              <div className="panel-head">
                <h2>Cue</h2>
                <button type="button" className="text-btn" title="Hide cue settings" onClick={() => patchLayout({ inspectorVisible: false })}>
                  Hide
                </button>
              </div>
              <p className="empty">Select a cue, or add one.</p>
            </>
          )}
        </main>
        )}

        {(layout.inspectorVisible || layout.cuesVisible) && layout.outputsVisible && (
          <PanelResize
            ariaLabel="Resize outputs"
            onDrag={(delta) => {
              if (layoutRef.current.inspectorVisible) {
                patchLayout({ outputsWidth: clampPanelWidth(layoutRef.current.outputsWidth - delta) })
              } else {
                patchLayout({ cuesWidth: clampPanelWidth(layoutRef.current.cuesWidth + delta) })
              }
            }}
          />
        )}

        {layout.outputsVisible && (
        <aside className="outputs">
          <div className="panel-head">
            <h2>Outputs</h2>
            <button type="button" className="text-btn" title="Hide outputs" onClick={() => patchLayout({ outputsVisible: false })}>
              Hide
            </button>
          </div>
          <div className="output-scroll">
            {show && (
              <OscEmergencySection
                locked={!!show.locked}
                oscPanic={show.oscPanic ?? []}
                oscHardStop={show.oscHardStop ?? []}
                onError={setError}
                onChange={(patch) => send({ type: 'updateOscEmergency', ...patch })}
              />
            )}
            {show?.outputs.map((output) => {
              const kind = outputKindOf(output)
              const presence = live?.outputs.find((item) => item.outputId === output.id)
              const pill = kind === 'screen' ? (presence ? presenceLabel(presence) : { text: 'Offline', tone: 'offline' }) : devicePill(kind, presence)
              const projectQuery = live && live.houseProjectId && live.activeProjectId !== live.houseProjectId
                ? `?project=${encodeURIComponent(live.activeProjectId)}`
                : ''
              const localUrl = `${location.origin}/out/${encodeURIComponent(output.id)}${projectQuery}`
              const shareHost = location.hostname === 'localhost' || location.hostname === '127.0.0.1' ? hosts[0] : ''
              const shareUrl = shareHost
                ? `${location.protocol}//${shareHost}${location.port ? `:${location.port}` : ''}/out/${encodeURIComponent(output.id)}${projectQuery}`
                : ''
              const now = kind === 'screen' ? lookLabel(live?.looks[output.id] ?? null) : live?.sent?.[output.id] || 'Idle'
              const cueUses = outputCueUses(show.cues, output.id)
              return (
                <article key={output.id} className="output-card">
                  <div className="output-title">
                    <TextCommit
                      className="output-name"
                      value={output.name}
                      ariaLabel={`${output.name} name`}
                      disabled={!!show.locked}
                      onCommit={(name) => send({ type: 'renameOutput', outputId: output.id, name })}
                    />
                    <span className={`pill ${pill.tone}`}>{pill.text}</span>
                  </div>
                  {kind !== 'screen' && <p className="kind-tag">{kind === 'osc' ? 'OSC' : 'MIDI'}</p>}
                  <p className="now">Now: {now}</p>
                  {kind === 'osc' && (
                    <>
                      <label className="field">
                        <FieldLabel tip="The computer that receives this output's OSC messages.">Host</FieldLabel>
                        <HostField
                          value={output.host ?? '127.0.0.1'}
                          disabled={!!show.locked}
                          onCommit={(host) => send({ type: 'updateOutput', outputId: output.id, host })}
                          onError={setError}
                        />
                      </label>
                      <label className="field">
                        <FieldLabel tip="The UDP port on that computer.">Port</FieldLabel>
                        <IntField
                          value={output.port ?? 8000}
                          min={1}
                          max={65535}
                          ariaLabel={`${output.name} port`}
                          disabled={!!show.locked}
                          onCommit={(port) => send({ type: 'updateOutput', outputId: output.id, port })}
                        />
                      </label>
                    </>
                  )}
                  {kind === 'midi' && (
                    <label className="field">
                      <FieldLabel tip="The MIDI device on the show server that this output sends to when a cue fires.">Port on this server</FieldLabel>
                      <select
                        aria-label={`${output.name} MIDI port`}
                        value={output.midiPort ?? ''}
                        disabled={!!show.locked}
                        onChange={(event) => send({ type: 'updateOutput', outputId: output.id, midiPort: event.target.value })}
                      >
                        <option value="">Select a port</option>
                        {output.midiPort && !(live?.midiPorts ?? []).includes(output.midiPort) && (
                          <option value={output.midiPort}>{output.midiPort} (missing)</option>
                        )}
                        {(live?.midiPorts ?? []).map((port) => (
                          <option key={port} value={port}>
                            {port}
                          </option>
                        ))}
                      </select>
                      {(live?.midiPorts.length ?? 0) === 0 && <span className="hint">No MIDI ports found on the show server.</span>}
                    </label>
                  )}
                  {kind === 'screen' && (
                    <>
                      <div className="out-links">
                        <a href={localUrl} target="_blank" rel="noreferrer">
                          Open
                        </a>
                        <button
                          type="button"
                          className="text-btn danger"
                          disabled={!!show.locked || cueUses > 0}
                          title={cueUses > 0 ? 'This output is still used. Take it off those cues first.' : 'Remove this output'}
                          onClick={() => removeOutput(output.id, output.name)}
                        >
                          Remove
                        </button>
                      </div>
                      <input className="lan-url" readOnly value={shareUrl && shareUrl !== localUrl ? shareUrl : localUrl} onFocus={(event) => event.target.select()} aria-label={`${output.name} address`} />
                    </>
                  )}
                  {kind !== 'screen' && (
                    <div className="out-links">
                      <button
                        type="button"
                        className="text-btn danger"
                        disabled={!!show.locked || cueUses > 0}
                        title={cueUses > 0 ? 'This output is still used. Take it off those cues first.' : 'Remove this output'}
                        onClick={() => removeOutput(output.id, output.name)}
                      >
                        Remove
                      </button>
                    </div>
                  )}
                </article>
              )
            })}
            <form
              className="add-output"
              onSubmit={(event) => {
                event.preventDefault()
                const name = outputDraft.trim()
                if (!name) return
                send({ type: 'addOutput', name, kind: outputKind })
                setOutputDraft('')
              }}
            >
              <input
                value={outputDraft}
                onChange={(event) => setOutputDraft(event.target.value)}
                placeholder="New output name"
                aria-label="New output name"
                disabled={!!show?.locked}
              />
              <select aria-label="New output kind" value={outputKind} disabled={!!show?.locked} onChange={(event) => setOutputKind(event.target.value as OutputKind)}>
                <option value="screen">Screen</option>
                <option value="osc">OSC</option>
                <option value="midi">MIDI</option>
              </select>
              <button type="submit" disabled={!!show?.locked}>
                Add
              </button>
            </form>
            {layout.libraryVisible ? (
              <section className="library-block">
                <div className="library-head">
                  <h2>Library</h2>
                  <div className="head-actions">
                    <button type="button" className="text-btn" title="Hide media library" onClick={() => patchLayout({ libraryVisible: false })}>
                      Hide
                    </button>
                    <label className={`text-btn${show?.locked || uploadingId === 'library' ? ' is-disabled' : ''}`}>
                      {uploadingId === 'library' ? 'Uploading…' : 'Add'}
                      <input
                        type="file"
                        hidden
                        accept="image/*,video/*,audio/*,.svg,.webp,.mp4,.webm,.mov,.m4v,.mp3,.wav,.ogg,.m4a,.aac,.flac"
                        disabled={!!show?.locked || uploadingId === 'library'}
                        onChange={(event) => {
                          const file = event.target.files?.[0]
                          event.target.value = ''
                          if (file) void uploadLibrary(file)
                        }}
                      />
                    </label>
                  </div>
                </div>
                {(show?.library.length ?? 0) === 0 && <p className="empty">No media yet. Add a file here, then reuse it from any cue.</p>}
                <ul className="library-list">
                  {(show?.library ?? []).map((asset) => {
                    const used = mediaUses(show?.cues ?? [], live?.looks, asset.src)
                    return (
                      <li key={asset.id} className="library-item">
                        {asset.kind === 'image' ? (
                          <img className="library-thumb" src={asset.src} alt="" />
                        ) : (
                          <span className="library-thumb library-kind-mark">{asset.kind === 'video' ? 'Vid' : 'Aud'}</span>
                        )}
                        <span className="library-meta">
                          <span className="library-name" title={asset.fileName}>{asset.fileName}</span>
                          <span className="library-kind">
                            {asset.kind} · {formatBytes(asset.bytes)}
                            {used > 0 ? ` · ${used} in use` : ''}
                          </span>
                        </span>
                        <button
                          type="button"
                          className="text-btn danger"
                          disabled={!!show?.locked || used > 0}
                          title={used > 0 ? 'This file is still used. Take it off those cues first.' : 'Remove from the library'}
                          onClick={() => void removeAsset(asset.id, asset.fileName)}
                        >
                          Remove
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </section>
            ) : (
              <button type="button" className="text-btn library-restore" onClick={() => patchLayout({ libraryVisible: true })}>
                Show library
              </button>
            )}
          </div>
        </aside>
        )}
      </div>

      {menuCue && cueMenu && show && (
        <CuePropsMenu
          cue={menuCue}
          cues={show.cues}
          x={cueMenu.x}
          y={cueMenu.y}
          locked={!!show.locked}
          isStandby={menuCue.id === live?.standbyCueId}
          canGroup={canGroup}
          canUngroup={canUngroup}
          canPaste={!!clipboard?.length && !show.locked}
          selectedCount={picked.has(menuCue.id) ? picked.size : 1}
          onClose={() => setCueMenu(null)}
          onRename={(name) => send({ type: 'updateCue', cueId: menuCue.id, name })}
          onUpdate={(patch) => send({ type: 'updateCue', cueId: menuCue.id, ...patch })}
          onStandby={() => {
            send({ type: 'setStandby', cueId: menuCue.id })
            setCueMenu(null)
          }}
          onGroup={() => {
            groupSelected()
            setCueMenu(null)
          }}
          onUngroup={() => {
            ungroupSelected()
            setCueMenu(null)
          }}
          onCopy={() => {
            copyCues()
            setCueMenu(null)
          }}
          onPaste={() => {
            pasteCues()
            setCueMenu(null)
          }}
          onDelete={() => {
            setCueMenu(null)
            deleteSelected()
          }}
        />
      )}

      <footer className="transport">
        <button type="button" className="go" disabled={!standby || status !== 'open'} onClick={go}>
          GO
        </button>
        <div className="transport-meta">
          <p>
            Standby: <strong>{standby?.name ?? 'none'}</strong>
          </p>
          {cueAck && (
            <p className="played-line" role="status">
              {cueAck.kind === 'go' ? 'GO' : 'Played'}: <strong>{show?.cues.find((cue) => cue.id === cueAck.cueId)?.name ?? 'cue'}</strong>
            </p>
          )}
          {loadingNames.length > 0 && <p className="warn-line">Loading: {loadingNames.join(', ')}</p>}
          {setupNames.length > 0 && <p className="warn-line">Not ready: {setupNames.join(', ')}</p>}
          {offlineNames.length > 0 && <p className="muted-line">Offline: {offlineNames.join(', ')}</p>}
          {standby && show && warningsFor(standby, show.cues, show.outputs, live?.midiPorts ?? []).length > 0 && (
            <p className="warn-line">{warningsFor(standby, show.cues, show.outputs, live?.midiPorts ?? []).join(' · ')}</p>
          )}
          {fadingUntil !== null && fadingUntil > now + skew && <p className="warn-line">Fading out</p>}
          <p className="muted-line">
            {formatBinding(shortcuts.go)} select, again GO · {formatBinding(shortcuts.selectUp)}/{formatBinding(shortcuts.selectDown)} move ·{' '}
            {formatBinding(shortcuts.standby)} standby · {formatBinding(shortcuts.playCue)} play · {formatBinding(shortcuts.fadeStop)} fade · rev{' '}
            {live?.revision ?? 0}
          </p>
        </div>
        <button type="button" className="panic" disabled={status !== 'open'} onClick={() => send({ type: 'panic' })}>
          Panic
        </button>
      </footer>

      {settingsOpen && (
        <SettingsDialog
          shortcuts={shortcuts}
          layout={layout}
          onShortcuts={setShortcuts}
          onLayout={setLayout}
          onClose={() => setSettingsOpen(false)}
        />
      )}
    </div>
  )
}

function PanelResize({ ariaLabel, onDrag }: { ariaLabel: string; onDrag: (deltaX: number) => void }) {
  return (
    <div
      className="panel-resize"
      role="separator"
      aria-orientation="vertical"
      aria-label={ariaLabel}
      onPointerDown={(event) => {
        event.preventDefault()
        const target = event.currentTarget
        target.setPointerCapture(event.pointerId)
        let last = event.clientX
        const move = (next: PointerEvent) => {
          const delta = next.clientX - last
          last = next.clientX
          onDrag(delta)
        }
        const up = () => {
          target.releasePointerCapture(event.pointerId)
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
      }}
    />
  )
}

function CuePropsMenu({
  cue,
  cues,
  x,
  y,
  locked,
  isStandby,
  canGroup,
  canUngroup,
  canPaste,
  selectedCount,
  onClose,
  onRename,
  onUpdate,
  onStandby,
  onGroup,
  onUngroup,
  onCopy,
  onPaste,
  onDelete,
}: {
  cue: Cue
  cues: Cue[]
  x: number
  y: number
  locked: boolean
  isStandby: boolean
  canGroup: boolean
  canUngroup: boolean
  canPaste: boolean
  selectedCount: number
  onClose: () => void
  onRename: (name: string) => void
  onUpdate: (patch: {
    continue?: CueContinue
    autoAfterMs?: number
    loopToCueId?: string | null
    note?: string
    preWaitMs?: number
  }) => void
  onStandby: () => void
  onGroup: () => void
  onUngroup: () => void
  onCopy: () => void
  onPaste: () => void
  onDelete: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const mode = followMode(cue)
  const isGroupCue = cue.role === 'group'
  const numbers = cueNumbers(cues)

  useEffect(() => {
    function onClick(event: MouseEvent) {
      const target = event.target as Node | null
      if (target && ref.current?.contains(target)) return
      onClose()
    }
    window.addEventListener('click', onClick)
    return () => window.removeEventListener('click', onClick)
  }, [onClose])

  function setMode(next: 'wait' | 'auto' | 'follow' | 'loop') {
    if (next === 'wait') {
      onUpdate({ continue: 'manual' })
      return
    }
    if (next === 'follow') {
      onUpdate({ continue: 'follow', loopToCueId: null })
      return
    }
    const autoAfterMs = cue.autoAfterMs ?? DEFAULT_AUTO_AFTER_MS
    if (next === 'auto') {
      onUpdate({ continue: 'auto', autoAfterMs, loopToCueId: null })
      return
    }
    const known = cue.loopToCueId && cues.some((item) => item.id === cue.loopToCueId)
    onUpdate({ continue: 'auto', autoAfterMs, loopToCueId: known ? cue.loopToCueId : cue.id })
  }

  return (
    <div ref={ref} className="cue-props-menu" role="dialog" aria-label="Cue properties" style={{ left: x, top: y }}>
      <div className="cue-props-head">
        <strong>{isGroupCue ? 'Group' : 'Cue'} properties</strong>
        <button type="button" className="text-btn" onClick={onClose} aria-label="Close">
          Close
        </button>
      </div>
      <fieldset className="cue-props-fields plain-set" disabled={locked}>
        <label className="field">
          <span className="field-name">Name</span>
          <TextCommit value={cue.name} ariaLabel="Cue name" onCommit={onRename} />
        </label>
        <label className="field">
          <span className="field-name">Note</span>
          <NoteField value={cue.note ?? ''} onCommit={(note) => onUpdate({ note })} />
        </label>
        <label className="field">
          <span className="field-name">Pre-wait</span>
          <SecondsField ms={cue.preWaitMs ?? 0} ariaLabel="Pre-wait" onCommit={(preWaitMs) => onUpdate({ preWaitMs })} />
        </label>
        <div className="field">
          <span className="field-name">After this cue</span>
          <select aria-label="After this cue" value={mode} onChange={(event) => setMode(event.target.value as 'wait' | 'auto' | 'follow' | 'loop')}>
            <option value="wait">Wait for GO</option>
            <option value="auto">Auto next</option>
            {!isGroupCue && <option value="follow">When media ends</option>}
            {isGroupCue && mode === 'follow' && <option value="follow">When media ends</option>}
            <option value="loop">Loop to cue</option>
          </select>
        </div>
        {(mode === 'auto' || mode === 'loop') && (
          <label className="field">
            <span className="field-name">After</span>
            <SecondsField ms={cue.autoAfterMs ?? DEFAULT_AUTO_AFTER_MS} onCommit={(autoAfterMs) => onUpdate({ autoAfterMs })} />
          </label>
        )}
        {mode === 'loop' && (
          <div className="field">
            <span className="field-name">Loop to</span>
            <select
              aria-label="Loop to cue"
              value={cues.some((item) => item.id === cue.loopToCueId) ? cue.loopToCueId : cue.id}
              onChange={(event) => onUpdate({ loopToCueId: event.target.value })}
            >
              {cues.map((item) => (
                <option key={item.id} value={item.id}>
                  {numbers.get(item.id)} {item.name}
                </option>
              ))}
            </select>
          </div>
        )}
      </fieldset>
      <div className="cue-props-actions">
        <button type="button" className="text-btn" disabled={isStandby} onClick={onStandby}>
          Set standby
        </button>
        <button type="button" className="text-btn" disabled={!canGroup} onClick={onGroup}>
          Group
        </button>
        <button type="button" className="text-btn" disabled={!canUngroup} onClick={onUngroup}>
          Ungroup
        </button>
        <button type="button" className="text-btn" onClick={onCopy}>
          Copy
        </button>
        <button type="button" className="text-btn" disabled={!canPaste} onClick={onPaste}>
          Paste
        </button>
        <button type="button" className="text-btn danger" disabled={locked} onClick={onDelete}>
          {selectedCount > 1 ? `Delete ${selectedCount}` : isGroupCue ? 'Delete group' : 'Delete cue'}
        </button>
      </div>
    </div>
  )
}

function CueInspector({
  cue,
  cues,
  outputs,
  isStandby,
  locked,
  warnings,
  library,
  uploadingId,
  selectedCount,
  oscListen,
  onHide,
  onRename,
  onUpdate,
  onStandby,
  onUngroup,
  onDelete,
  onAdd,
  onPatch,
  onRemove,
  onUpload,
  onError,
}: {
  cue: Cue
  cues: Cue[]
  outputs: ShowFile['outputs']
  isStandby: boolean
  locked: boolean
  warnings: string[]
  library: MediaAsset[]
  uploadingId: string | null
  selectedCount: number
  oscListen: number
  onHide?: () => void
  onRename: (name: string) => void
  onUpdate: (patch: {
    continue?: CueContinue
    autoAfterMs?: number
    loopToCueId?: string | null
    note?: string
    preWaitMs?: number
    followActionId?: string | null
    oscTrigger?: string | null
    oscTriggerStandby?: boolean
  }) => void
  onStandby: () => void
  onUngroup: () => void
  onDelete: () => void
  onAdd: (outputId: string, kind: MediaKind) => void
  onPatch: (actionId: string, patch: ActionPatch) => void
  onRemove: (actionId: string) => void
  onUpload: (actionId: string, file: File) => void
  onError: (message: string) => void
}) {
  const [draftOutput, setDraftOutput] = useState(outputs[0]?.id ?? CUE_TARGET)
  const [draftKind, setDraftKind] = useState<MediaKind>('image')
  const [folded, setFolded] = useState<Set<string>>(new Set())
  const mode = followMode(cue)
  const isGroupCue = cue.role === 'group'
  const kids = childCues(cues, cue)
  const numbers = cueNumbers(cues)
  const cueControlDraft = draftOutput === CUE_TARGET
  const draftOutputDef = outputs.find((output) => output.id === draftOutput)
  const kindChoices = cueControlDraft ? CUE_CONTROL_KINDS : mediaKindsFor(outputKindOf(draftOutputDef ?? { kind: 'screen' }))
  const activeKind = kindChoices.includes(draftKind) ? draftKind : kindChoices[0]

  useEffect(() => {
    if (draftOutput === CUE_TARGET) return
    if (!outputs.some((output) => output.id === draftOutput)) setDraftOutput(outputs[0]?.id ?? CUE_TARGET)
  }, [outputs, draftOutput])

  function setMode(next: 'wait' | 'auto' | 'follow' | 'loop') {
    if (next === 'wait') {
      onUpdate({ continue: 'manual' })
      return
    }
    if (next === 'follow') {
      onUpdate({ continue: 'follow', loopToCueId: null })
      return
    }
    const autoAfterMs = cue.autoAfterMs ?? DEFAULT_AUTO_AFTER_MS
    if (next === 'auto') {
      onUpdate({ continue: 'auto', autoAfterMs, loopToCueId: null })
      return
    }
    const known = cue.loopToCueId && cues.some((item) => item.id === cue.loopToCueId)
    onUpdate({ continue: 'auto', autoAfterMs, loopToCueId: known ? cue.loopToCueId : cue.id })
  }

  return (
    <div className="inspector-body">
      <div className="panel-head">
        <h2>{isGroupCue ? 'Group' : 'Cue'}</h2>
        <div className="head-actions">
          {onHide && (
            <button type="button" className="text-btn" title="Hide cue settings" onClick={onHide}>
              Hide
            </button>
          )}
          <button type="button" className="text-btn" disabled={isStandby} onClick={onStandby}>
            Set standby
          </button>
          {isGroupCue && (
            <button type="button" className="text-btn" disabled={locked} onClick={onUngroup}>
              Ungroup
            </button>
          )}
          <button type="button" className="text-btn danger" disabled={locked} onClick={onDelete}>
            {selectedCount > 1 ? `Delete ${selectedCount}` : isGroupCue ? 'Delete group' : 'Delete cue'}
          </button>
        </div>
      </div>
      <fieldset className="inspector-scroll plain-set" disabled={locked}>
        {warnings.length > 0 && (
          <div className="warn-list">
            {warnings.map((warning) => (
              <p key={warning} className="warn-line">
                {warning}
              </p>
            ))}
          </div>
        )}
        <label className="field">
          <FieldLabel tip="The name shown in the cue list. GO does not read it.">Name</FieldLabel>
          <TextCommit value={cue.name} ariaLabel="Cue name" onCommit={onRename} />
        </label>
        <label className="field">
          <FieldLabel tip="A reminder under the cue name. GO ignores it.">Note</FieldLabel>
          <NoteField value={cue.note ?? ''} onCommit={(note) => onUpdate({ note })} />
        </label>
        <label className="field">
          <FieldLabel tip="GO is accepted at once. This cue's actions start after this many seconds.">Pre-wait</FieldLabel>
          <SecondsField ms={cue.preWaitMs ?? 0} ariaLabel="Pre-wait" onCommit={(preWaitMs) => onUpdate({ preWaitMs })} />
        </label>
        <label className="field">
          <FieldLabel tip="A message to this address fires this cue, even when another cue is on standby. Standby stays where it is unless Change standby is checked. The show server is the listener. /synclab/go still fires standby.">
            OSC trigger
          </FieldLabel>
          <AddressField
            allowEmpty
            label="OSC trigger"
            value={cue.oscTrigger ?? ''}
            onCommit={(oscTrigger) => onUpdate({ oscTrigger: oscTrigger || null })}
            onError={onError}
          />
          <span className="hint">
            {oscListen > 0 ? `UDP ${oscListen} · ` : ''}
            /synclab/cue/{numbers.get(cue.id)}/go
          </span>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={cue.oscTriggerStandby === true}
            aria-label="Change standby"
            onChange={(event) => onUpdate({ oscTriggerStandby: event.target.checked })}
          />
          <FieldLabel tip="When this address arrives, standby moves onto this cue and it fires, then standby moves on. Leave this off to fire the cue and keep the current standby.">
            Change standby
          </FieldLabel>
        </label>
        <div className="field">
          <FieldLabel
            tip={
              cue.parentId
                ? 'Used when you Play this cue\'s group. Wait holds for the next Play. Auto and When media ends start the next cue in the group. Other groups keep their own place.'
                : 'What happens after this cue fires with GO: wait for the next GO, start the next cue on a timer, start it when the media ends, or jump to a cue you pick. Play fires this cue only.'
            }
          >
            After this cue
          </FieldLabel>
          <select aria-label="After this cue" value={mode} onChange={(event) => setMode(event.target.value as 'wait' | 'auto' | 'follow' | 'loop')}>
            <option value="wait">Wait for GO</option>
            <option value="auto">Auto next</option>
            {!isGroupCue && <option value="follow">When media ends</option>}
            {isGroupCue && mode === 'follow' && <option value="follow">When media ends</option>}
            <option value="loop">Loop to cue</option>
          </select>
        </div>
        {(mode === 'auto' || mode === 'loop') && (
          <label className="field">
            <FieldLabel tip="How long after this cue starts before the next cue fires.">After</FieldLabel>
            <SecondsField ms={cue.autoAfterMs ?? DEFAULT_AUTO_AFTER_MS} onCommit={(autoAfterMs) => onUpdate({ autoAfterMs })} />
          </label>
        )}
        {mode === 'loop' && (
          <div className="field">
            <FieldLabel tip="The cue that fires when this wait ends, instead of the next row.">Loop to</FieldLabel>
            <select
              aria-label="Loop to cue"
              value={cues.some((item) => item.id === cue.loopToCueId) ? cue.loopToCueId : cue.id}
              onChange={(event) => onUpdate({ loopToCueId: event.target.value })}
            >
              {cues.map((item) => (
                <option key={item.id} value={item.id}>
                  {numbers.get(item.id)} {item.name}
                </option>
              ))}
            </select>
          </div>
        )}
        {mode === 'follow' && (
          <>
            <div className="field">
              <FieldLabel tip="The audio or video whose end starts the next cue. An output window for that screen has to be open.">Follow</FieldLabel>
              <select
                aria-label="Follow action"
                value={cue.actions.some((action) => action.id === cue.followActionId) ? cue.followActionId : ''}
                onChange={(event) => onUpdate({ followActionId: event.target.value || null })}
              >
                <option value="">First audio or video</option>
                {cue.actions
                  .filter((action) => action.kind === 'audio' || action.kind === 'video')
                  .map((action) => (
                    <option key={action.id} value={action.id}>
                      {actionSummary(action)}
                    </option>
                  ))}
              </select>
            </div>
            <div className="field">
              <FieldLabel tip="The cue that fires when that media ends. Next cue means the following row.">Then</FieldLabel>
              <select
                aria-label="Cue after the media ends"
                value={cue.loopToCueId ?? ''}
                onChange={(event) => onUpdate({ loopToCueId: event.target.value || null })}
              >
                <option value="">Next cue</option>
                {cues.map((item) => (
                  <option key={item.id} value={item.id}>
                    {numbers.get(item.id)} {item.name}
                  </option>
                ))}
              </select>
            </div>
          </>
        )}
        {isGroupCue && (
          <div className="group-note">
            <p className="empty">
              Play runs these cues in order. Each cue uses its own After this cue, and other groups can play at the same time. GO still fires every cue in the group together, then moves standby past the group.
            </p>
            {kids.length === 0 ? (
              <p className="empty">This group is empty.</p>
            ) : (
              <ul className="group-members">
                {kids.map((child) => (
                  <li key={child.id}>
                    {numbers.get(child.id)} {child.name}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        {!isGroupCue && <div className="actions">
          {cue.actions.map((action) => {
            const control = isCueControl(action.kind)
            const outputName = outputs.find((output) => output.id === action.outputId)?.name ?? 'Output'
            const closed = folded.has(action.id)
            return (
            <article key={action.id} className="action">
              <div className="action-head">
                <button
                  type="button"
                  className="twist"
                  aria-expanded={!closed}
                  aria-label={closed ? 'Expand action' : 'Collapse action'}
                  onClick={() =>
                    setFolded((current) => {
                      const next = new Set(current)
                      if (next.has(action.id)) next.delete(action.id)
                      else next.add(action.id)
                      return next
                    })
                  }
                >
                  {closed ? '▸' : '▾'}
                </button>
                <span className="action-summary">
                  {control ? controlLabel(action, cues) : `${outputName} · ${actionSummary(action)}`}
                </span>
                <button type="button" className="text-btn danger" onClick={() => onRemove(action.id)}>
                  Remove
                </button>
              </div>
              {!closed && (
              <>
              {control ? (
                <>
                  <label className="field">
                    <FieldLabel tip="Play starts another cue at the same moment as this one. Stop cuts a cue before this cue's actions start. Standby stays here, and that cue's After this cue does not run.">
                      Does
                    </FieldLabel>
                    <select
                      aria-label="Cue action"
                      value={action.kind}
                      onChange={(event) => onPatch(action.id, { kind: event.target.value as MediaKind })}
                    >
                      <option value="playCue">Play cue</option>
                      <option value="stopCue">Stop cue</option>
                    </select>
                  </label>
                  <label className="field">
                    <FieldLabel
                      tip={
                        action.kind === 'stopCue'
                          ? 'The cue that is cut when this cue fires. A group stops only that group.'
                          : 'The cue that starts with this one. A group fires every cue inside it together.'
                      }
                    >
                      Cue
                    </FieldLabel>
                    <select
                      aria-label="Cue to play or stop"
                      value={cues.some((item) => item.id === action.targetCueId && item.id !== cue.id) ? action.targetCueId : ''}
                      onChange={(event) => onPatch(action.id, { targetCueId: event.target.value || null })}
                    >
                      <option value="">Choose a cue</option>
                      {cues
                        .filter((item) => item.id !== cue.id)
                        .map((item) => (
                          <option key={item.id} value={item.id}>
                            {numbers.get(item.id)} {item.name}
                            {item.role === 'group' ? ' (group)' : ''}
                          </option>
                        ))}
                    </select>
                  </label>
                </>
              ) : (
              <>
              <label className="field">
                <FieldLabel tip="The screen, OSC, or MIDI output this action targets when the cue fires.">Output</FieldLabel>
                <select value={action.outputId} onChange={(event) => onPatch(action.id, { outputId: event.target.value })}>
                  {outputs.map((output) => {
                    const tag = outputKindOf(output) === 'osc' ? 'OSC' : outputKindOf(output) === 'midi' ? 'MIDI' : ''
                    return (
                      <option key={output.id} value={output.id}>
                        {tag ? `${output.name} · ${tag}` : output.name}
                      </option>
                    )
                  })}
                </select>
              </label>
              {outputKindOf(outputs.find((output) => output.id === action.outputId) ?? { kind: 'screen' }) === 'screen' && (
                <label className="field">
                  <FieldLabel tip="What this action does on that output when the cue fires.">Media</FieldLabel>
                  <select value={action.kind} onChange={(event) => onPatch(action.id, { kind: event.target.value as MediaKind })}>
                    <option value="image">Image</option>
                    <option value="video">Video</option>
                    <option value="audio">Audio</option>
                    <option value="webpage">Web page</option>
                    <option value="title">Title</option>
                    <option value="fade">Fade</option>
                    <option value="blackout">Blackout</option>
                  </select>
                </label>
              )}
              {action.kind === 'osc' && <OscFields action={action} onPatch={(patch) => onPatch(action.id, patch)} onError={onError} />}
              {action.kind === 'midi' && <MidiFields action={action} onPatch={(patch) => onPatch(action.id, patch)} />}
              {action.kind === 'webpage' && (
                <label className="field">
                  <FieldLabel tip="The web page that output opens when the cue fires.">Page URL</FieldLabel>
                  <TextCommit
                    value={action.src ?? ''}
                    ariaLabel="Page URL"
                    placeholder="https://"
                    onCommit={(value) => {
                      const next = normalizePage(value)
                      if (next === null) {
                        onError('Use an http or https address')
                        return
                      }
                      onPatch(action.id, { src: next || null, fileName: null })
                    }}
                  />
                </label>
              )}
              {(action.kind === 'image' || action.kind === 'video' || action.kind === 'audio') && (
                <div className="field">
                  <FieldLabel tip="Upload a file, or pick one already in this project's library. Other cues in this project can use the same file.">File</FieldLabel>
                  <select
                    aria-label="Library file"
                    value={library.find((asset) => asset.src === action.src)?.id ?? ''}
                    onChange={(event) => {
                      const asset = library.find((item) => item.id === event.target.value)
                      if (!asset) return
                      onPatch(action.id, { src: asset.src, fileName: asset.fileName })
                    }}
                  >
                    <option value="">{action.fileName || action.src ? 'From library' : 'Choose from library'}</option>
                    {library
                      .filter((asset) => asset.kind === action.kind)
                      .map((asset) => (
                        <option key={asset.id} value={asset.id}>
                          {asset.fileName}
                        </option>
                      ))}
                  </select>
                  <span className="file-btn">
                    {uploadingId === action.id ? 'Uploading…' : action.fileName || action.src || 'Upload a new file'}
                    <input
                      type="file"
                      hidden
                      accept={acceptFor(action.kind)}
                      disabled={uploadingId === action.id}
                      onChange={(event) => {
                        const file = event.target.files?.[0]
                        event.target.value = ''
                        if (file) onUpload(action.id, file)
                      }}
                    />
                  </span>
                </div>
              )}
              {action.kind === 'title' && (
                <label className="field">
                  <FieldLabel tip="The words drawn on that screen when the cue fires.">Title</FieldLabel>
                  <TextCommit value={action.titleText ?? ''} ariaLabel="Title text" onCommit={(titleText) => onPatch(action.id, { titleText })} />
                </label>
              )}
              {action.kind === 'fade' && (
                <>
                  <label className="field volume">
                    <FieldLabel tip="The level this fade reaches on that output when the cue fires, from 0 to 100.">Level {Math.round((action.volume ?? 0) * 100)}</FieldLabel>
                    <VolumeField value={action.volume ?? 0} onCommit={(volume) => onPatch(action.id, { volume })} />
                  </label>
                  <label className="field">
                    <FieldLabel tip="How long that fade takes to reach the level.">Duration</FieldLabel>
                    <SecondsField
                      ms={action.durationMs ?? DEFAULT_FADE_MS}
                      maxMs={MAX_FADE_MS}
                      ariaLabel="Fade duration"
                      onCommit={(durationMs) => onPatch(action.id, { durationMs: clampFadeMs(durationMs) })}
                    />
                  </label>
                </>
              )}
              {(action.kind === 'video' || action.kind === 'audio') && (
                <div className="media-options">
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={!!action.loop}
                      onChange={(event) => onPatch(action.id, { loop: event.target.checked })}
                    />
                    Loop
                  </label>
                  <label className="field volume">
                    <FieldLabel tip="How loud this plays when the cue fires, from 0 to 100.">Volume {Math.round((action.volume ?? 1) * 100)}</FieldLabel>
                    <VolumeField value={action.volume ?? 1} onCommit={(volume) => onPatch(action.id, { volume })} />
                  </label>
                </div>
              )}
              {(action.kind === 'image' || action.kind === 'video' || action.kind === 'audio' || action.kind === 'webpage' || action.kind === 'title') && (
                <FadeTimes action={action} onPatch={(patch) => onPatch(action.id, patch)} />
              )}
              {action.kind === 'blackout' && (
                <label className="field">
                  <FieldLabel tip="How long the screen takes to go black when this cue fires.">Fade out</FieldLabel>
                  <SecondsField
                    ms={action.fadeOutMs ?? 0}
                    maxMs={MAX_FADE_MS}
                    ariaLabel="Fade out"
                    onCommit={(fadeOutMs) => onPatch(action.id, { fadeOutMs: clampFadeMs(fadeOutMs) })}
                  />
                </label>
              )}
              </>
              )}
              </>
              )}
            </article>
            )
          })}
          {cue.actions.length === 0 && <p className="empty">This cue changes nothing. GO still advances standby.</p>}
        </div>}
        {!isGroupCue && <form
          className="add-action"
          onSubmit={(event) => {
            event.preventDefault()
            if (draftOutput === CUE_TARGET) {
              onAdd('', activeKind)
              return
            }
            if (!draftOutput) return
            onAdd(draftOutput, activeKind)
          }}
        >
          <select value={draftOutput} onChange={(event) => setDraftOutput(event.target.value)} aria-label="Output for the new action">
            <option value={CUE_TARGET}>Another cue</option>
            {outputs.map((output) => {
              const tag = outputKindOf(output) === 'osc' ? 'OSC' : outputKindOf(output) === 'midi' ? 'MIDI' : ''
              return (
                <option key={output.id} value={output.id}>
                  {tag ? `${output.name} · ${tag}` : output.name}
                </option>
              )
            })}
          </select>
          <select value={activeKind} onChange={(event) => setDraftKind(event.target.value as MediaKind)} aria-label="Media for the new action">
            {kindChoices.map((kind) => (
              <option key={kind} value={kind}>
                {KIND_LABEL[kind]}
              </option>
            ))}
          </select>
          <button type="submit" disabled={draftOutput !== CUE_TARGET && !draftOutput}>
            Add action
          </button>
        </form>}
        {!isGroupCue && cueControlDraft && (
          <p className="hint">Play starts that cue at the same time. Stop cuts it first. Standby stays here.</p>
        )}
      </fieldset>
    </div>
  )
}

function FieldLabel({ tip, children }: { tip: string; children: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [place, setPlace] = useState<{ left: number; top: number; above: boolean } | null>(null)
  function showTip() {
    const rect = ref.current?.getBoundingClientRect()
    if (!rect) return
    const above = window.innerHeight - rect.bottom < 88 && rect.top > 88
    setPlace({
      left: Math.max(8, Math.min(rect.left, window.innerWidth - 280)),
      top: above ? rect.top - 6 : rect.bottom + 6,
      above,
    })
  }
  return (
    <span
      ref={ref}
      className="field-name"
      tabIndex={0}
      onMouseEnter={showTip}
      onMouseLeave={() => setPlace(null)}
      onFocus={showTip}
      onBlur={() => setPlace(null)}
    >
      {children}
      {place && (
        <span className={`field-tip${place.above ? ' is-above' : ''}`} role="tooltip" style={{ left: place.left, top: place.top }}>
          {tip}
        </span>
      )}
    </span>
  )
}

function FadeTimes({ action, onPatch }: { action: CueAction; onPatch: (patch: ActionPatch) => void }) {
  const layered = action.kind === 'audio' || action.kind === 'video'
  return (
    <div className="fade-times">
      <label className="field">
        <FieldLabel tip="How long this picture or sound takes to reach full level when the cue fires.">Fade in</FieldLabel>
        <SecondsField
          ms={action.fadeInMs ?? 0}
          maxMs={MAX_FADE_MS}
          ariaLabel="Fade in"
          onCommit={(fadeInMs) => onPatch({ fadeInMs: clampFadeMs(fadeInMs) })}
        />
      </label>
      <label className="field">
        <FieldLabel tip="How long this picture or sound takes to leave when a later cue replaces it. Esc uses the longest of these.">Fade out</FieldLabel>
        <SecondsField
          ms={action.fadeOutMs ?? 0}
          maxMs={MAX_FADE_MS}
          ariaLabel="Fade out"
          onCommit={(fadeOutMs) => onPatch({ fadeOutMs: clampFadeMs(fadeOutMs) })}
        />
      </label>
      {layered && (
        <label className="check">
          <input type="checkbox" checked={!!action.fadeOthers} onChange={(event) => onPatch({ fadeOthers: event.target.checked })} />
          Fade and stop the others
        </label>
      )}
    </div>
  )
}

function SecondsField({
  ms,
  onCommit,
  maxMs = MAX_AUTO_AFTER_MS,
  ariaLabel = 'After',
}: {
  ms: number
  onCommit: (ms: number) => void
  maxMs?: number
  ariaLabel?: string
}) {
  const seconds = ms / 1000
  const [draft, setDraft] = useState(String(seconds))
  const focused = useRef(false)
  useEffect(() => {
    if (!focused.current) setDraft(String(seconds))
  }, [seconds])
  return (
    <input
      type="number"
      min={0}
      max={maxMs / 1000}
      step={0.1}
      aria-label={ariaLabel}
      value={draft}
      onFocus={() => {
        focused.current = true
      }}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        focused.current = false
        const parsed = Number(draft)
        if (!Number.isFinite(parsed)) {
          setDraft(String(seconds))
          return
        }
        onCommit(Math.min(maxMs, Math.max(0, Math.round(parsed * 1000))))
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur()
      }}
    />
  )
}

function NoteField({ value, onCommit }: { value: string; onCommit: (value: string) => void }) {
  const [draft, setDraft] = useState(value)
  const focused = useRef(false)
  useEffect(() => {
    if (!focused.current) setDraft(value)
  }, [value])
  return (
    <textarea
      className="note"
      aria-label="Cue note"
      rows={2}
      value={draft}
      onFocus={() => {
        focused.current = true
      }}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        focused.current = false
        if (draft !== value) onCommit(draft)
      }}
    />
  )
}

function TextCommit({
  value,
  onCommit,
  className,
  ariaLabel,
  placeholder,
  disabled,
}: {
  value: string
  onCommit: (value: string) => void
  className?: string
  ariaLabel: string
  placeholder?: string
  disabled?: boolean
}) {
  const [draft, setDraft] = useState(value)
  const focused = useRef(false)
  useEffect(() => {
    if (!focused.current) setDraft(value)
  }, [value])
  return (
    <input
      className={className}
      aria-label={ariaLabel}
      placeholder={placeholder}
      disabled={disabled}
      value={draft}
      onFocus={() => {
        focused.current = true
      }}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        focused.current = false
        if (draft !== value) onCommit(draft)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur()
      }}
    />
  )
}

function OscEmergencySection({
  locked,
  oscPanic,
  oscHardStop,
  onChange,
  onError,
}: {
  locked: boolean
  oscPanic: OscMessage[]
  oscHardStop: OscMessage[]
  onChange: (patch: { oscPanic?: OscMessage[]; oscHardStop?: OscMessage[] }) => void
  onError: (message: string) => void
}) {
  return (
    <article className="output-card osc-emergency">
      <div className="output-title">
        <h3 className="output-name">OSC Panic &amp; Hard stop</h3>
      </div>
      <p className="hint">
        These address patterns go to every OSC output. Panic is the Panic button. Hard stop is Esc cut and fade done. Leave a list empty to skip OSC for that action.
      </p>
      <OscMessageList
        label="Panic"
        tip="Sent to all OSC devices when Panic fires."
        messages={oscPanic}
        locked={locked}
        defaultAddress="/panic"
        onError={onError}
        onChange={(next) => onChange({ oscPanic: next })}
      />
      <OscMessageList
        label="Hard stop"
        tip="Sent to all OSC devices when Esc cuts or a fade finishes."
        messages={oscHardStop}
        locked={locked}
        defaultAddress="/stop"
        onError={onError}
        onChange={(next) => onChange({ oscHardStop: next })}
      />
    </article>
  )
}

function OscMessageList({
  label,
  tip,
  messages,
  locked,
  defaultAddress,
  onChange,
  onError,
}: {
  label: string
  tip: string
  messages: OscMessage[]
  locked: boolean
  defaultAddress: string
  onChange: (next: OscMessage[]) => void
  onError: (message: string) => void
}) {
  return (
    <div className="osc-emergency-list">
      <FieldLabel tip={tip}>{label}</FieldLabel>
      {messages.map((message, index) => (
        <div key={`${index}-${message.address}`} className="osc-emergency-row">
          <label className="field">
            <span className="field-label">Address</span>
            <AddressField
              value={message.address}
              onCommit={(address) =>
                onChange(messages.map((item, itemIndex) => (itemIndex === index ? { ...item, address } : item)))
              }
              onError={onError}
            />
          </label>
          <div className="osc-args">
            <span className="field-label">Arguments</span>
            {(message.args ?? []).map((arg, argIndex) => (
              <OscArgRow
                key={`${argIndex}-${arg.type}`}
                arg={arg}
                onChange={(next) =>
                  onChange(
                    messages.map((item, itemIndex) => {
                      if (itemIndex !== index) return item
                      const args = [...(item.args ?? [])]
                      args[argIndex] = next
                      return { ...item, args }
                    }),
                  )
                }
                onRemove={() =>
                  onChange(
                    messages.map((item, itemIndex) => {
                      if (itemIndex !== index) return item
                      const args = (item.args ?? []).filter((_, i) => i !== argIndex)
                      return args.length > 0 ? { ...item, args } : { address: item.address }
                    }),
                  )
                }
              />
            ))}
            <div className="osc-emergency-actions">
              <button
                type="button"
                className="text-btn"
                disabled={locked || (message.args?.length ?? 0) >= 32}
                onClick={() =>
                  onChange(
                    messages.map((item, itemIndex) =>
                      itemIndex === index ? { ...item, args: [...(item.args ?? []), { type: 'i', value: 0 }] } : item,
                    ),
                  )
                }
              >
                Add argument
              </button>
              <button
                type="button"
                className="text-btn danger"
                disabled={locked}
                onClick={() => onChange(messages.filter((_, itemIndex) => itemIndex !== index))}
              >
                Remove pattern
              </button>
            </div>
          </div>
        </div>
      ))}
      <button
        type="button"
        className="text-btn"
        disabled={locked || messages.length >= 32}
        onClick={() => onChange([...messages, { address: defaultAddress }])}
      >
        Add {label.toLowerCase()} pattern
      </button>
    </div>
  )
}

function OscFields({
  action,
  onPatch,
  onError,
}: {
  action: CueAction
  onPatch: (patch: ActionPatch) => void
  onError: (message: string) => void
}) {
  const args = action.oscArgs ?? []
  return (
    <>
      <label className="field">
        <FieldLabel tip="The OSC address sent to this output when the cue fires.">Address</FieldLabel>
        <AddressField
          value={action.oscAddress ?? '/cue'}
          onCommit={(oscAddress) => onPatch({ oscAddress })}
          onError={onError}
        />
      </label>
      <div className="osc-args">
        <FieldLabel tip="The values sent with that OSC address.">Arguments</FieldLabel>
        {args.map((arg, index) => (
          <OscArgRow
            key={`${index}-${arg.type}`}
            arg={arg}
            onChange={(next) => onPatch({ oscArgs: args.map((item, itemIndex) => (itemIndex === index ? next : item)) })}
            onRemove={() => onPatch({ oscArgs: args.filter((_, itemIndex) => itemIndex !== index) })}
          />
        ))}
        <button
          type="button"
          className="text-btn"
          disabled={args.length >= 32}
          onClick={() => onPatch({ oscArgs: [...args, { type: 'i', value: 0 }] })}
        >
          Add argument
        </button>
      </div>
    </>
  )
}

function OscArgRow({ arg, onChange, onRemove }: { arg: OscArg; onChange: (arg: OscArg) => void; onRemove: () => void }) {
  return (
    <div className="arg-row">
      <select
        aria-label="Argument type"
        value={arg.type}
        onChange={(event) => {
          const type = event.target.value as OscArgType
          if (type === 'T' || type === 'F') onChange({ type })
          else if (type === 's') onChange({ type, value: typeof arg.value === 'string' ? arg.value : '' })
          else onChange({ type, value: typeof arg.value === 'number' ? arg.value : 0 })
        }}
      >
        <option value="i">int</option>
        <option value="f">float</option>
        <option value="s">string</option>
        <option value="T">true</option>
        <option value="F">false</option>
      </select>
      {arg.type === 's' && (
        <TextCommit
          value={typeof arg.value === 'string' ? arg.value : ''}
          ariaLabel="Argument value"
          onCommit={(value) => onChange({ type: 's', value: value.slice(0, 200) })}
        />
      )}
      {arg.type === 'i' && (
        <IntField
          value={typeof arg.value === 'number' ? arg.value : 0}
          min={-2147483648}
          max={2147483647}
          ariaLabel="Argument value"
          onCommit={(value) => onChange({ type: 'i', value })}
        />
      )}
      {arg.type === 'f' && (
        <FloatField value={typeof arg.value === 'number' ? arg.value : 0} onCommit={(value) => onChange({ type: 'f', value })} />
      )}
      <button type="button" className="text-btn" aria-label="Remove argument" onClick={onRemove}>
        ×
      </button>
    </div>
  )
}

function MidiFields({ action, onPatch }: { action: CueAction; onPatch: (patch: ActionPatch) => void }) {
  const message = action.midiMessage ?? 'noteOn'
  const data1Label = message === 'cc' ? 'Controller' : message === 'program' ? 'Program' : 'Note'
  const data2Label = message === 'cc' ? 'Value' : 'Velocity'
  return (
    <>
      <label className="field">
        <FieldLabel tip="The kind of MIDI message sent when the cue fires.">Message</FieldLabel>
        <select
          aria-label="MIDI message"
          value={message}
          onChange={(event) => onPatch({ midiMessage: event.target.value as MidiMessageKind })}
        >
          <option value="noteOn">Note on</option>
          <option value="noteOff">Note off</option>
          <option value="cc">Control change</option>
          <option value="program">Program change</option>
        </select>
      </label>
      <label className="field">
        <FieldLabel tip="The MIDI channel this message uses, from 1 to 16.">Channel</FieldLabel>
        <IntField
          value={action.midiChannel ?? 1}
          min={1}
          max={16}
          ariaLabel="MIDI channel"
          onCommit={(midiChannel) => onPatch({ midiChannel })}
        />
      </label>
      <label className="field">
        <FieldLabel tip={data1Label === 'Controller' ? 'The controller number sent with this control change.' : data1Label === 'Program' ? 'The program number sent when the cue fires.' : 'The note number sent when the cue fires.'}>{data1Label}</FieldLabel>
        <IntField
          value={action.midiData1 ?? 60}
          min={0}
          max={127}
          ariaLabel={data1Label}
          onCommit={(midiData1) => onPatch({ midiData1 })}
        />
      </label>
      {message !== 'program' && (
        <label className="field">
          <FieldLabel tip={data2Label === 'Value' ? 'The control value sent when the cue fires, from 0 to 127.' : 'How hard the note is played, from 0 to 127.'}>{data2Label}</FieldLabel>
          <IntField
            value={action.midiData2 ?? 127}
            min={0}
            max={127}
            ariaLabel={data2Label}
            onCommit={(midiData2) => onPatch({ midiData2 })}
          />
        </label>
      )}
    </>
  )
}

function IntField({
  value,
  min,
  max,
  ariaLabel,
  onCommit,
  disabled,
}: {
  value: number
  min: number
  max: number
  ariaLabel: string
  onCommit: (value: number) => void
  disabled?: boolean
}) {
  const [draft, setDraft] = useState(String(value))
  const focused = useRef(false)
  useEffect(() => {
    if (!focused.current) setDraft(String(value))
  }, [value])
  return (
    <input
      type="number"
      min={min}
      max={max}
      step={1}
      aria-label={ariaLabel}
      disabled={disabled}
      value={draft}
      onFocus={() => {
        focused.current = true
      }}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        focused.current = false
        const parsed = Number(draft)
        if (!Number.isFinite(parsed)) {
          setDraft(String(value))
          return
        }
        onCommit(Math.min(max, Math.max(min, Math.round(parsed))))
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur()
      }}
    />
  )
}

function FloatField({ value, onCommit }: { value: number; onCommit: (value: number) => void }) {
  const [draft, setDraft] = useState(String(value))
  const focused = useRef(false)
  useEffect(() => {
    if (!focused.current) setDraft(String(value))
  }, [value])
  return (
    <input
      type="number"
      step="any"
      aria-label="Argument value"
      value={draft}
      onFocus={() => {
        focused.current = true
      }}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        focused.current = false
        const parsed = Number(draft)
        if (!Number.isFinite(parsed)) {
          setDraft(String(value))
          return
        }
        onCommit(parsed)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur()
      }}
    />
  )
}

function HostField({
  value,
  onCommit,
  onError,
  disabled,
}: {
  value: string
  onCommit: (host: string) => void
  onError: (message: string) => void
  disabled?: boolean
}) {
  const [draft, setDraft] = useState(value)
  const focused = useRef(false)
  useEffect(() => {
    if (!focused.current) setDraft(value)
  }, [value])
  return (
    <input
      aria-label="OSC host"
      spellCheck={false}
      disabled={disabled}
      value={draft}
      onFocus={() => {
        focused.current = true
      }}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        focused.current = false
        const next = draft.trim()
        if (!next || next === value) {
          setDraft(value)
          return
        }
        if (!isOscHost(next)) {
          setDraft(value)
          onError('Use a hostname or IPv4 address')
          return
        }
        onCommit(next)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur()
      }}
    />
  )
}

function AddressField({
  value,
  onCommit,
  onError,
  allowEmpty = false,
  label = 'OSC address',
}: {
  value: string
  onCommit: (address: string) => void
  onError: (message: string) => void
  allowEmpty?: boolean
  label?: string
}) {
  const [draft, setDraft] = useState(value)
  const focused = useRef(false)
  useEffect(() => {
    if (!focused.current) setDraft(value)
  }, [value])
  return (
    <input
      className="mono"
      aria-label={label}
      spellCheck={false}
      value={draft}
      onFocus={() => {
        focused.current = true
      }}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        focused.current = false
        const trimmed = draft.trim()
        const next = trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed
        if (!next) {
          if (allowEmpty && value) onCommit('')
          else setDraft(value)
          return
        }
        if (next === value) {
          setDraft(value)
          return
        }
        if (allowEmpty) {
          if (!isCueTriggerAddress(next)) {
            setDraft(value)
            onError(isOscAddress(next) ? 'That address is a show command. Pick another one.' : 'OSC address starts with / and has no spaces')
          } else onCommit(next)
          return
        }
        if (!isOscAddress(next)) {
          setDraft(value)
          onError('OSC address starts with / and has no spaces')
          return
        }
        onCommit(next)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur()
      }}
    />
  )
}

function VolumeField({ value, onCommit }: { value: number; onCommit: (volume: number) => void }) {
  const [draft, setDraft] = useState(value)
  useEffect(() => setDraft(value), [value])
  return (
    <input
      type="range"
      min={0}
      max={1}
      step={0.01}
      value={draft}
      aria-label="Volume"
      onChange={(event) => setDraft(Number(event.target.value))}
      onPointerUp={(event) => onCommit(Number((event.target as HTMLInputElement).value))}
      onKeyUp={(event) => onCommit(Number((event.target as HTMLInputElement).value))}
      onBlur={(event) => onCommit(Number(event.target.value))}
    />
  )
}
