export interface PanelLayout {
  cuesWidth: number
  outputsWidth: number
  cuesVisible: boolean
  inspectorVisible: boolean
  outputsVisible: boolean
  libraryVisible: boolean
}

export const DEFAULT_LAYOUT: PanelLayout = {
  cuesWidth: 300,
  outputsWidth: 320,
  cuesVisible: true,
  inspectorVisible: true,
  outputsVisible: true,
  libraryVisible: true,
}

const STORAGE_KEY = 'synclab.layout'
const MIN_WIDTH = 180
const MAX_WIDTH = 640

export function clampPanelWidth(width: number): number {
  return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(width)))
}

export function loadLayout(): PanelLayout {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { ...DEFAULT_LAYOUT }
    const parsed = JSON.parse(raw) as Partial<PanelLayout>
    return {
      cuesWidth: clampPanelWidth(typeof parsed.cuesWidth === 'number' ? parsed.cuesWidth : DEFAULT_LAYOUT.cuesWidth),
      outputsWidth: clampPanelWidth(typeof parsed.outputsWidth === 'number' ? parsed.outputsWidth : DEFAULT_LAYOUT.outputsWidth),
      cuesVisible: parsed.cuesVisible !== false,
      inspectorVisible: parsed.inspectorVisible !== false,
      outputsVisible: parsed.outputsVisible !== false,
      libraryVisible: parsed.libraryVisible !== false,
    }
  } catch {
    return { ...DEFAULT_LAYOUT }
  }
}

export function saveLayout(layout: PanelLayout): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(layout))
}

/** Matches the order of panel and resize children in the controller workspace. */
export function workspaceColumns(layout: PanelLayout): string {
  const parts: string[] = []
  const count = Number(layout.cuesVisible) + Number(layout.inspectorVisible) + Number(layout.outputsVisible)
  if (layout.cuesVisible) {
    parts.push(count === 1 ? 'minmax(0, 1fr)' : `${layout.cuesWidth}px`)
  }
  if (layout.cuesVisible && layout.inspectorVisible) parts.push('6px')
  if (layout.inspectorVisible) parts.push('minmax(0, 1fr)')
  if ((layout.inspectorVisible || layout.cuesVisible) && layout.outputsVisible) parts.push('6px')
  if (layout.outputsVisible) {
    if (count === 1) parts.push('minmax(0, 1fr)')
    else if (layout.inspectorVisible) parts.push(`${layout.outputsWidth}px`)
    else parts.push('minmax(0, 1fr)')
  }
  return parts.length ? parts.join(' ') : 'minmax(0, 1fr)'
}
