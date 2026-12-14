import { clipText, outputKindOf, type MapFile, type MapSlice, type MapSurface, type OutputDef } from '../shared/protocol'

const ID_OK = /^[A-Za-z0-9_-]{1,80}$/

export function emptyMap(): MapFile {
  return { assets: [], projectors: {}, virtualProjectors: {} }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** Keep a plain object that has a projectors object. Other projector fields stay. */
export function sanitizeMap(value: unknown): MapFile | null {
  if (!isRecord(value) || !isRecord(value.projectors)) return null
  return {
    // Project Library owns media; map.json no longer stores a parallel catalog.
    assets: [],
    projectors: structuredClone(value.projectors),
    virtualProjectors: isRecord(value.virtualProjectors) ? structuredClone(value.virtualProjectors) : {},
  }
}

function projectorLabel(proj: Record<string, unknown>, id: string): string {
  if (typeof proj.name === 'string' && proj.name.trim()) return clipText(proj.name, 80)
  return clipText(`Projector ${id}`, 80) || 'Projector'
}

function surfaceLabel(raw: Record<string, unknown>, id: string, fallback: string): string {
  if (typeof raw.name === 'string' && raw.name.trim()) return clipText(raw.name, 80)
  return clipText(fallback, 80) || fallback
}

function scenesOf(raw: unknown): { id: string; name: string }[] {
  if (!isRecord(raw) || !Array.isArray(raw.groups)) return []
  const scenes: { id: string; name: string }[] = []
  for (const group of raw.groups) {
    if (!isRecord(group) || typeof group.id !== 'string') continue
    const id = group.id.trim()
    if (!ID_OK.test(id)) continue
    const name = typeof group.name === 'string' && group.name.trim() ? clipText(group.name, 80) : 'Scene'
    scenes.push({ id, name })
  }
  return scenes
}

export function mapSurfaces(map: MapFile): MapSurface[] {
  const surfaces: MapSurface[] = []
  for (const [id, raw] of Object.entries(map.projectors)) {
    if (!ID_OK.test(id) || !isRecord(raw)) continue
    surfaces.push({
      id,
      name: surfaceLabel(raw, id, `Projector ${id}`),
      kind: 'projector',
      scenes: scenesOf(raw),
    })
  }
  for (const [id, raw] of Object.entries(map.virtualProjectors)) {
    if (!ID_OK.test(id) || !isRecord(raw)) continue
    surfaces.push({
      id,
      name: surfaceLabel(raw, id, `Virtual ${id}`),
      kind: 'vp',
      scenes: scenesOf(raw),
    })
  }
  return surfaces
}

/**
 * Give every physical projector a map output. Drop a map output when no
 * projector still names it. Screen, OSC, MIDI, and DMX outputs stay.
 */
export function assignProjectorOutputs(
  map: MapFile,
  outputs: OutputDef[],
  createId: () => string,
): { map: MapFile; outputs: OutputDef[]; removedOutputIds: string[] } {
  const nextMap = structuredClone(map)
  const nextOutputs = outputs.map((output) => ({ ...output }))
  for (const [id, raw] of Object.entries(nextMap.projectors)) {
    if (!isRecord(raw)) continue
    const current = typeof raw.outputId === 'string' ? raw.outputId : ''
    const existing = nextOutputs.find((output) => output.id === current && outputKindOf(output) === 'map')
    if (existing) {
      raw.outputId = existing.id
      continue
    }
    const created: OutputDef = { id: createId(), name: projectorLabel(raw, id), kind: 'map' }
    nextOutputs.push(created)
    raw.outputId = created.id
  }
  const used = new Set<string>()
  for (const raw of Object.values(nextMap.projectors)) {
    if (isRecord(raw) && typeof raw.outputId === 'string' && raw.outputId) used.add(raw.outputId)
  }
  const removedOutputIds = nextOutputs
    .filter((output) => outputKindOf(output) === 'map' && !used.has(output.id))
    .map((output) => output.id)
  const kept = nextOutputs.filter((output) => outputKindOf(output) !== 'map' || used.has(output.id))
  return { map: nextMap, outputs: kept, removedOutputIds }
}

function findGroup(raw: unknown, sceneId: string): Record<string, unknown> | null {
  if (!isRecord(raw) || !Array.isArray(raw.groups)) return null
  for (const group of raw.groups) {
    if (isRecord(group) && group.id === sceneId) return group
  }
  return null
}

function resolutionOf(proj: Record<string, unknown>): { w: number; h: number } | null {
  if (!isRecord(proj.resolution)) return null
  const w = proj.resolution.w
  const h = proj.resolution.h
  if (typeof w !== 'number' || typeof h !== 'number' || !Number.isFinite(w) || !Number.isFinite(h)) return null
  return { w, h }
}

function outputIdOf(proj: Record<string, unknown>): string | null {
  return typeof proj.outputId === 'string' && proj.outputId ? proj.outputId : null
}

function layersOf(scene: Record<string, unknown>): unknown[] {
  return Array.isArray(scene.layers) ? structuredClone(scene.layers) : []
}

function transitionOf(scene: Record<string, unknown>): { type: string; duration: number } {
  const type = typeof scene.transition === 'string' && scene.transition ? scene.transition : 'cut'
  const duration = typeof scene.transDuration === 'number' && Number.isFinite(scene.transDuration) ? scene.transDuration : 0
  return { type, duration }
}

/** House warp stored on the projector or VP (durable across scenes / cue media). */
function surfaceGeoOf(raw: Record<string, unknown>): Record<string, unknown> | null {
  return isRecord(raw.surfaceGeo) ? structuredClone(raw.surfaceGeo) : null
}

function greyscaleMaskOf(raw: Record<string, unknown>): boolean {
  return raw.greyscaleMask === true
}

function stageMaskSrcOf(raw: Record<string, unknown>): string | null {
  return typeof raw.stageMaskSrc === 'string' && raw.stageMaskSrc.startsWith('/media/') ? raw.stageMaskSrc : null
}

const GEO_KEYS = ['corners', 'meshGrid', 'warpMode', 'gridSize', 'meshUseTriangles', 'meshFixEdges', 'bezierData'] as const

/** Apply durable house warp onto non-inset layers. Inset layers keep their own warp. */
export function applySurfaceGeo(layers: unknown[], surfaceGeo: Record<string, unknown> | null): unknown[] {
  if (!surfaceGeo) return layers
  return layers.map((layer) => {
    if (!isRecord(layer) || layer.inset === true) return layer
    const next: Record<string, unknown> = { ...layer }
    for (const key of GEO_KEYS) {
      if (key in surfaceGeo) next[key] = structuredClone(surfaceGeo[key])
    }
    return next
  })
}

function fullFrameCorners(): Record<string, { x: number; y: number }> {
  return {
    topLeft: { x: -1, y: 1 },
    topRight: { x: 1, y: 1 },
    bottomLeft: { x: -1, y: -1 },
    bottomRight: { x: 1, y: -1 },
  }
}

function isVideoSrc(src: string, fileName?: string | null): boolean {
  const name = `${fileName ?? ''} ${src}`.toLowerCase()
  return /\.(mp4|webm|mov|m4v)(\?|$)/i.test(name)
}

/** One full-frame Library media layer for a map cue that skips the scene list. */
export function mediaLayerFromLibrary(
  src: string,
  fileName: string | null | undefined,
  surfaceGeo: Record<string, unknown> | null,
): Record<string, unknown> {
  const video = isVideoSrc(src, fileName)
  const corners = isRecord(surfaceGeo?.corners)
    ? structuredClone(surfaceGeo!.corners)
    : fullFrameCorners()
  const layer: Record<string, unknown> = {
    id: 'cue-media',
    name: fileName || 'Media',
    type: video ? 'video' : 'image',
    sourceType: video ? 'video-file' : 'file',
    src,
    warpMode: typeof surfaceGeo?.warpMode === 'string' ? surfaceGeo.warpMode : 'corner',
    gridSize: typeof surfaceGeo?.gridSize === 'number' ? surfaceGeo.gridSize : 3,
    meshGrid: Array.isArray(surfaceGeo?.meshGrid) ? structuredClone(surfaceGeo!.meshGrid) : undefined,
    meshUseTriangles: surfaceGeo?.meshUseTriangles !== false,
    meshFixEdges: surfaceGeo?.meshFixEdges === true,
    corners,
    mask: { type: 'none', src: '', softness: 0.1 },
    opacity: 1,
    blendMode: 'Normal',
    zIndex: 0,
    color: { brightness: 0, contrast: 1, saturation: 1 },
    visible: true,
    locked: false,
  }
  if (isRecord(surfaceGeo?.bezierData)) layer.bezierData = structuredClone(surfaceGeo!.bezierData)
  if (fileName) layer.fileName = fileName
  return layer
}

export interface MapActionMedia {
  src?: string | null
  fileName?: string | null
}

interface VpMember {
  projId: string
  x: number
  y: number
  blend: { left: number; right: number; top: number; bottom: number; gamma: number }
}

function membersOf(vp: Record<string, unknown>): VpMember[] {
  if (!Array.isArray(vp.members)) return []
  const members: VpMember[] = []
  for (const item of vp.members) {
    if (!isRecord(item) || typeof item.projId !== 'string' || !item.projId) continue
    const blendRaw = isRecord(item.blend) ? item.blend : {}
    const gamma = num(blendRaw.gamma)
    members.push({
      projId: item.projId,
      x: num(item.x),
      y: num(item.y),
      blend: {
        left: num(blendRaw.left),
        right: num(blendRaw.right),
        top: num(blendRaw.top),
        bottom: num(blendRaw.bottom),
        gamma: gamma > 0 ? gamma : 1,
      },
    })
  }
  return members
}

/** Same edge math as the map editor's getVPResolution. */
function vpResolution(map: MapFile, members: VpMember[]): { w: number; h: number } {
  let maxX = 0
  let maxY = 0
  for (const member of members) {
    const proj = map.projectors[member.projId]
    if (!isRecord(proj)) continue
    const res = resolutionOf(proj)
    if (!res) continue
    maxX = Math.max(maxX, member.x + res.w)
    maxY = Math.max(maxY, member.y + res.h)
  }
  return { w: maxX, h: maxY }
}

function resolveLayers(
  surface: Record<string, unknown>,
  sceneId: string | undefined,
  media: MapActionMedia | undefined,
): { layers: unknown[]; transition: { type: string; duration: number }; sceneId: string } | null {
  const surfaceGeo = surfaceGeoOf(surface)
  const src = typeof media?.src === 'string' && media.src ? media.src : ''
  if (src && !sceneId) {
    return {
      layers: applySurfaceGeo([mediaLayerFromLibrary(src, media?.fileName, surfaceGeo)], surfaceGeo),
      transition: { type: 'cut', duration: 0 },
      sceneId: '',
    }
  }
  if (!sceneId) return null
  const scene = findGroup(surface, sceneId)
  if (!scene) return null
  return {
    layers: applySurfaceGeo(layersOf(scene), surfaceGeo),
    transition: transitionOf(scene),
    sceneId,
  }
}

function physicalSlice(
  map: MapFile,
  projectorId: string,
  sceneId: string | undefined,
  media?: MapActionMedia,
): MapSlice | null {
  const raw = map.projectors[projectorId]
  if (!isRecord(raw)) return null
  const outputId = outputIdOf(raw)
  if (!outputId) return null
  const resolved = resolveLayers(raw, sceneId, media)
  if (!resolved) return null
  return {
    outputId,
    projectorId,
    surfaceId: projectorId,
    sceneId: resolved.sceneId,
    layers: resolved.layers,
    correction: raw.correction || null,
    overlapMap: raw.overlapMap || null,
    greyscaleMask: greyscaleMaskOf(raw),
    stageMaskSrc: stageMaskSrcOf(raw),
    transition: resolved.transition,
  }
}

/** One slice per member. Crop and edge blend match broadcastVP in the map editor. */
function vpSlices(map: MapFile, vpId: string, sceneId: string | undefined, media?: MapActionMedia): MapSlice[] {
  const raw = map.virtualProjectors[vpId]
  if (!isRecord(raw)) return []
  const resolved = resolveLayers(raw, sceneId, media)
  if (!resolved) return []
  const members = membersOf(raw)
  const total = vpResolution(map, members)
  if (total.w === 0 || total.h === 0) return []
  const slices: MapSlice[] = []
  for (const member of members) {
    const projRaw = map.projectors[member.projId]
    if (!isRecord(projRaw)) continue
    const res = resolutionOf(projRaw)
    const outputId = outputIdOf(projRaw)
    if (!res || !outputId) continue
    const cropOffset = {
      left: (member.x / total.w) * 2 - 1,
      right: ((member.x + res.w) / total.w) * 2 - 1,
      top: 1 - (member.y / total.h) * 2,
      bottom: 1 - ((member.y + res.h) / total.h) * 2,
    }
    const pw = res.w
    const ph = res.h
    const bl = member.blend
    slices.push({
      outputId,
      projectorId: member.projId,
      surfaceId: vpId,
      sceneId: resolved.sceneId,
      layers: structuredClone(resolved.layers),
      cropOffset,
      edgeBlend: {
        left: pw === 0 ? 0 : bl.left / pw,
        right: pw === 0 ? 0 : bl.right / pw,
        top: ph === 0 ? 0 : bl.top / ph,
        bottom: ph === 0 ? 0 : bl.bottom / ph,
        gamma: bl.gamma,
      },
      correction: projRaw.correction || null,
      overlapMap: projRaw.overlapMap || null,
      greyscaleMask: greyscaleMaskOf(raw) || greyscaleMaskOf(projRaw),
      stageMaskSrc: stageMaskSrcOf(raw) || stageMaskSrcOf(projRaw),
      transition: resolved.transition,
    })
  }
  return slices
}

/**
 * A physical surface is one slice, even when that projector also sits in a
 * virtual projector. A virtual surface is one slice per member.
 * Pass Library media (src) with no sceneId to skip the scene catalog.
 */
export function slicesForAction(
  map: MapFile,
  surfaceId: string | undefined,
  sceneId: string | undefined,
  media?: MapActionMedia,
): MapSlice[] {
  if (!surfaceId) return []
  if (isRecord(map.projectors[surfaceId])) {
    const slice = physicalSlice(map, surfaceId, sceneId, media)
    return slice ? [slice] : []
  }
  if (isRecord(map.virtualProjectors[surfaceId])) return vpSlices(map, surfaceId, sceneId, media)
  return []
}

/**
 * Editor preview. Physical projectors that belong to a virtual projector are
 * covered by that virtual projector's active scene, the same way broadcast()
 * skips them and broadcastVP paints the members.
 */
export function previewSlices(map: MapFile): MapSlice[] {
  const claimed = new Set<string>()
  for (const raw of Object.values(map.virtualProjectors)) {
    if (!isRecord(raw)) continue
    for (const member of membersOf(raw)) claimed.add(member.projId)
  }
  const slices: MapSlice[] = []
  for (const [id, raw] of Object.entries(map.projectors)) {
    if (claimed.has(id) || !isRecord(raw)) continue
    const sceneId = typeof raw.activeGroupId === 'string' ? raw.activeGroupId : ''
    if (!sceneId) continue
    const slice = physicalSlice(map, id, sceneId)
    if (slice) slices.push(slice)
  }
  for (const [id, raw] of Object.entries(map.virtualProjectors)) {
    if (!isRecord(raw)) continue
    const sceneId = typeof raw.activeGroupId === 'string' ? raw.activeGroupId : ''
    if (!sceneId) continue
    slices.push(...vpSlices(map, id, sceneId))
  }
  return slices
}
