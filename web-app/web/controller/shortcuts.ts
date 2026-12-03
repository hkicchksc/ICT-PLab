export type ShortcutAction =
  | 'go'
  | 'standby'
  | 'playCue'
  | 'selectUp'
  | 'selectDown'
  | 'fadeStop'
  | 'panic'

export interface KeyBinding {
  code: string
  ctrl?: boolean
  alt?: boolean
  shift?: boolean
  meta?: boolean
}

export type ShortcutMap = Record<ShortcutAction, KeyBinding>

export const SHORTCUT_LABELS: Record<ShortcutAction, string> = {
  go: 'Select cue, then GO',
  standby: 'Set standby on selection',
  playCue: 'Play selected cue',
  selectUp: 'Select previous cue',
  selectDown: 'Select next cue',
  fadeStop: 'Fade / cut (Esc again cuts)',
  panic: 'Panic (blackout)',
}

export const DEFAULT_SHORTCUTS: ShortcutMap = {
  go: { code: 'Space' },
  standby: { code: 'KeyS' },
  playCue: { code: 'KeyP' },
  selectUp: { code: 'ArrowUp' },
  selectDown: { code: 'ArrowDown' },
  fadeStop: { code: 'Escape' },
  panic: { code: 'KeyX', shift: true },
}

const STORAGE_KEY = 'synclab.shortcuts'

const ACTIONS = Object.keys(DEFAULT_SHORTCUTS) as ShortcutAction[]

function normalizeBinding(raw: unknown, fallback: KeyBinding): KeyBinding {
  if (!raw || typeof raw !== 'object') return { ...fallback }
  const value = raw as Record<string, unknown>
  const code = typeof value.code === 'string' && value.code ? value.code : fallback.code
  return {
    code,
    ctrl: !!value.ctrl,
    alt: !!value.alt,
    shift: !!value.shift,
    meta: !!value.meta,
  }
}

export function loadShortcuts(): ShortcutMap {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { ...DEFAULT_SHORTCUTS, go: { ...DEFAULT_SHORTCUTS.go }, standby: { ...DEFAULT_SHORTCUTS.standby }, playCue: { ...DEFAULT_SHORTCUTS.playCue }, selectUp: { ...DEFAULT_SHORTCUTS.selectUp }, selectDown: { ...DEFAULT_SHORTCUTS.selectDown }, fadeStop: { ...DEFAULT_SHORTCUTS.fadeStop }, panic: { ...DEFAULT_SHORTCUTS.panic } }
    const parsed = JSON.parse(raw) as Partial<Record<ShortcutAction, unknown>>
    const next = {} as ShortcutMap
    for (const action of ACTIONS) next[action] = normalizeBinding(parsed[action], DEFAULT_SHORTCUTS[action])
    return next
  } catch {
    return structuredClone(DEFAULT_SHORTCUTS)
  }
}

export function saveShortcuts(map: ShortcutMap): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(map))
}

export function bindingMatches(event: KeyboardEvent, binding: KeyBinding): boolean {
  if (event.code !== binding.code) return false
  if (!!event.ctrlKey !== !!binding.ctrl) return false
  if (!!event.altKey !== !!binding.alt) return false
  if (!!event.shiftKey !== !!binding.shift) return false
  if (!!event.metaKey !== !!binding.meta) return false
  return true
}

export function matchShortcut(event: KeyboardEvent, map: ShortcutMap): ShortcutAction | null {
  for (const action of ACTIONS) {
    if (bindingMatches(event, map[action])) return action
  }
  return null
}

export function formatBinding(binding: KeyBinding): string {
  const parts: string[] = []
  if (binding.ctrl) parts.push('Ctrl')
  if (binding.alt) parts.push('Alt')
  if (binding.shift) parts.push('Shift')
  if (binding.meta) parts.push('Meta')
  parts.push(prettyCode(binding.code))
  return parts.join('+')
}

export function bindingFromEvent(event: KeyboardEvent): KeyBinding | null {
  if (event.code === 'Tab' || event.code === 'CapsLock' || event.code.startsWith('Meta') || event.code.startsWith('Control') || event.code.startsWith('Alt') || event.code.startsWith('Shift')) {
    return null
  }
  return {
    code: event.code,
    ctrl: event.ctrlKey,
    alt: event.altKey,
    shift: event.shiftKey,
    meta: event.metaKey,
  }
}

function prettyCode(code: string): string {
  if (code === 'Space') return 'Space'
  if (code === 'Escape') return 'Esc'
  if (code === 'ArrowUp') return '↑'
  if (code === 'ArrowDown') return '↓'
  if (code === 'ArrowLeft') return '←'
  if (code === 'ArrowRight') return '→'
  if (code.startsWith('Key') && code.length === 4) return code.slice(3)
  if (code.startsWith('Digit') && code.length === 6) return code.slice(5)
  if (code.startsWith('Numpad')) return `Num ${code.slice(6)}`
  return code
}

export function findConflict(map: ShortcutMap, action: ShortcutAction, binding: KeyBinding): ShortcutAction | null {
  for (const other of ACTIONS) {
    if (other === action) continue
    const current = map[other]
    if (
      current.code === binding.code &&
      !!current.ctrl === !!binding.ctrl &&
      !!current.alt === !!binding.alt &&
      !!current.shift === !!binding.shift &&
      !!current.meta === !!binding.meta
    ) {
      return other
    }
  }
  return null
}
