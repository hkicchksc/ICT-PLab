import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { clipText, type MapFile, type MediaAsset, type ProjectInfo } from '../shared/protocol'
import { hashPassword, parseAuthRecord, type AuthRecord } from './auth'
import { emptyMap, sanitizeMap } from './map'
import { mediaIdFor, mediaKindOf } from './media-files'
import { defaultShow, sanitizeShow, ShowStore, type Persisted } from './store'
import type { ZipSource } from './zip'

interface Catalog {
  activeId: string
  projects: ProjectInfo[]
}

const ID_OK = /^[A-Za-z0-9_-]{1,80}$/

function uniqueName(base: string, names: string[]): string {
  const clean = clipText(base, 80) || 'New project'
  if (!names.includes(clean)) return clean
  let n = 2
  while (names.includes(clipText(`${clean} ${n}`, 80))) n += 1
  return clipText(`${clean} ${n}`, 80)
}

function zipDownloadName(name: string): string {
  const safe = name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'project'
  return `${safe}.synclab.zip`
}

function sameLibrary(a: MediaAsset[], b: MediaAsset[]): boolean {
  if (a.length !== b.length) return false
  return a.every((item, index) => {
    const other = b[index]
    return (
      item.id === other.id &&
      item.fileName === other.fileName &&
      item.src === other.src &&
      item.kind === other.kind &&
      item.bytes === other.bytes
    )
  })
}

function readMapFile(file: string): MapFile {
  if (!fs.existsSync(file)) return emptyMap()
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    return sanitizeMap(parsed) ?? emptyMap()
  } catch {
    return emptyMap()
  }
}

function fileHints(data: Persisted): Map<string, string> {
  const hints = new Map<string, string>()
  const remember = (src: string | undefined, fileName: string | undefined) => {
    if (!src?.startsWith('/media/') || !fileName) return
    const base = path.basename(src.split('?')[0])
    if (base && !hints.has(base)) hints.set(base, fileName)
  }
  for (const asset of data.library) remember(asset.src, asset.fileName)
  for (const cue of data.cues) for (const action of cue.actions) remember(action.src, action.fileName)
  for (const look of Object.values(data.looks)) {
    remember(look.visual?.src, look.visual?.fileName)
    remember(look.audio?.src, look.audio?.fileName)
  }
  return hints
}

export function libraryFromDisk(data: Persisted, mediaDir: string): MediaAsset[] {
  if (!fs.existsSync(mediaDir)) return []
  const hints = fileHints(data)
  const used = new Set<string>()
  const assets: MediaAsset[] = []
  const names = fs.readdirSync(mediaDir).filter((name) => {
    const full = path.join(mediaDir, name)
    return mediaKindOf(name) !== null && fs.statSync(full).isFile()
  })
  names.sort((a, b) => a.localeCompare(b))
  for (const name of names) {
    const kind = mediaKindOf(name)
    if (!kind) continue
    const full = path.join(mediaDir, name)
    assets.push({
      id: mediaIdFor(name, used),
      fileName: clipText(hints.get(name) || name, 180) || name,
      src: `/media/${name}`,
      kind,
      bytes: fs.statSync(full).size,
    })
  }
  assets.sort((a, b) => a.fileName.localeCompare(b.fileName) || a.id.localeCompare(b.id))
  return assets
}

export function unwrapProject(value: unknown): unknown {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    if (record.format === 'synclab-project' && typeof record.show === 'object' && record.show !== null) return record.show
  }
  return value
}

export class ProjectLibrary {
  private catalog: Catalog = { activeId: '', projects: [] }
  private readonly loaded = new Map<string, ShowStore>()
  private readonly maps = new Map<string, MapFile>()
  private readonly auth = new Map<string, AuthRecord | null>()
  /** Project whose files `data`, `save`, and `mediaDir` currently use. */
  private focusId = ''

  constructor(private readonly dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true })
    this.catalog = this.boot()
    this.focusId = this.catalog.activeId
    this.ensure(this.catalog.activeId)
  }

  get activeId(): string {
    return this.catalog.activeId
  }

  has(id: string): boolean {
    return this.catalog.projects.some((item) => item.id === id)
  }

  /** Use one project's files without changing the project new clients join. */
  bind(id: string): void {
    if (!this.has(id)) return
    this.focusId = id
    this.ensure(id)
  }

  get data(): Persisted {
    return this.ensure(this.focusedId()).data
  }

  dataFor(id: string): Persisted | null {
    return this.loaded.get(id)?.data ?? null
  }

  /** Load the show if needed and return it without changing the house project. */
  peek(id: string): Persisted | null {
    if (!this.has(id)) return null
    return this.ensure(id).data
  }

  list(): ProjectInfo[] {
    return this.catalog.projects.map((item) => {
      const info: ProjectInfo = { id: item.id, name: item.name }
      if (this.isPasswordProtected(item.id)) info.passwordProtected = true
      return info
    })
  }

  isPasswordProtected(id: string): boolean {
    return this.readAuth(id) !== null
  }

  authRecord(id: string): AuthRecord | null {
    return this.readAuth(id)
  }

  async setPassword(id: string, password: string): Promise<boolean> {
    if (!this.has(id)) return false
    const record = await hashPassword(password)
    const file = this.authPath(id)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(record, null, 2))
    this.auth.set(id, record)
    return true
  }

  clearPassword(id: string): boolean {
    if (!this.has(id)) return false
    const file = this.authPath(id)
    if (fs.existsSync(file)) fs.rmSync(file, { force: true })
    this.auth.set(id, null)
    return true
  }

  mediaDir(): string {
    return path.join(this.projectDir(this.focusedId()), 'media')
  }

  mediaDirOf(id: string): string | null {
    if (!this.has(id)) return null
    return path.join(this.projectDir(id), 'media')
  }

  /** Media for the project a newly connected client joins. */
  houseMediaDir(): string {
    return path.join(this.projectDir(this.catalog.activeId), 'media')
  }

  save(): void {
    const id = this.focusedId()
    const store = this.ensure(id)
    store.save()
    this.rememberName(id, store.data.name)
  }

  /** map.json beside show.json. A missing file is an empty projector map. */
  readMap(): MapFile {
    const id = this.focusedId()
    const cached = this.maps.get(id)
    if (cached) return cached
    const loaded = readMapFile(this.mapPath(id))
    this.maps.set(id, loaded)
    return loaded
  }

  writeMap(map: MapFile): void {
    const id = this.focusedId()
    const clean = sanitizeMap(map) ?? emptyMap()
    this.maps.set(id, clean)
    const file = this.mapPath(id)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(clean, null, 2))
  }

  open(id: string): boolean {
    if (!this.has(id)) return false
    if (id !== this.catalog.activeId) {
      const previous = this.loaded.get(this.catalog.activeId)
      if (previous) {
        previous.save()
        this.rememberName(this.catalog.activeId, previous.data.name)
      }
      this.catalog.activeId = id
      this.writeCatalog()
    }
    this.focusId = id
    this.ensure(id)
    return true
  }

  create(name?: string): ProjectInfo {
    const id = randomUUID()
    const title = uniqueName(name || 'New project', this.catalog.projects.map((item) => item.name))
    const dir = this.projectDir(id)
    fs.mkdirSync(path.join(dir, 'media'), { recursive: true })
    const show = defaultShow()
    show.name = title
    fs.writeFileSync(path.join(dir, 'show.json'), JSON.stringify(show, null, 2))
    this.catalog.projects.push({ id, name: title })
    this.writeCatalog()
    return { id, name: title }
  }

  remove(id: string): { ok: true; switched: boolean } | { ok: false; error: string } {
    if (this.catalog.projects.length <= 1) return { ok: false, error: 'Keep at least one project' }
    const index = this.catalog.projects.findIndex((item) => item.id === id)
    if (index < 0) return { ok: false, error: 'Project not found' }
    const wasActive = id === this.catalog.activeId
    fs.rmSync(this.projectDir(id), { recursive: true, force: true })
    this.catalog.projects.splice(index, 1)
    this.loaded.delete(id)
    this.maps.delete(id)
    this.auth.delete(id)
    if (this.focusId === id) this.focusId = ''
    if (!wasActive) {
      this.writeCatalog()
      return { ok: true, switched: false }
    }
    this.catalog.activeId = this.catalog.projects[0].id
    this.writeCatalog()
    this.ensure(this.catalog.activeId)
    return { ok: true, switched: true }
  }

  addMedia(storedName: string, fileName: string, bytes: number): MediaAsset | null {
    const kind = mediaKindOf(storedName)
    if (!kind || storedName !== path.basename(storedName) || storedName.includes('..')) return null
    const src = `/media/${storedName}`
    const existing = this.data.library.find((item) => item.src === src)
    if (existing) {
      existing.fileName = clipText(fileName, 180) || existing.fileName
      existing.bytes = bytes
      existing.kind = kind
      this.save()
      return existing
    }
    const used = new Set(this.data.library.map((item) => item.id))
    const asset: MediaAsset = {
      id: mediaIdFor(storedName, used),
      fileName: clipText(fileName, 180) || storedName,
      src,
      kind,
      bytes,
    }
    this.data.library.push(asset)
    this.data.library.sort((a, b) => a.fileName.localeCompare(b.fileName) || a.id.localeCompare(b.id))
    this.save()
    return asset
  }

  removeMedia(id: string): string | null {
    const asset = this.data.library.find((item) => item.id === id)
    if (!asset) return 'File not found'
    if (this.mediaInUse(asset.src)) return 'That file is still used in this project'
    this.parkMedia(asset.src)
    this.data.library = this.data.library.filter((item) => item.id !== id)
    this.save()
    return null
  }

  /** Display name only — id and /media src stay so cues and map keep working. */
  renameMedia(id: string, fileName: string): MediaAsset | string {
    const asset = this.data.library.find((item) => item.id === id)
    if (!asset) return 'File not found'
    const next = clipText(fileName, 180)
    if (!next) return 'Name is required'
    if (next === asset.fileName) return asset
    asset.fileName = next
    for (const cue of this.data.cues) {
      for (const action of cue.actions) {
        if (action.src === asset.src) action.fileName = next
      }
    }
    for (const look of Object.values(this.data.looks)) {
      if (look.visual?.src === asset.src) look.visual.fileName = next
      if (look.audio?.src === asset.src) look.audio.fileName = next
    }
    this.data.library.sort((a, b) => a.fileName.localeCompare(b.fileName) || a.id.localeCompare(b.id))
    this.save()
    return asset
  }

  parkMedia(src: string): void {
    const from = this.mediaFile(src, this.mediaDir())
    if (!from || !fs.existsSync(from)) return
    const trash = this.trashDir()
    fs.mkdirSync(trash, { recursive: true })
    const to = this.mediaFile(src, trash)
    if (!to) return
    if (fs.existsSync(to)) fs.rmSync(to, { force: true })
    fs.renameSync(from, to)
  }

  restoreParked(srcs: Iterable<string>): void {
    const trash = this.trashDir()
    if (!fs.existsSync(trash)) return
    for (const src of srcs) {
      const from = this.mediaFile(src, trash)
      const to = this.mediaFile(src, this.mediaDir())
      if (!from || !to || !fs.existsSync(from) || fs.existsSync(to)) continue
      fs.mkdirSync(this.mediaDir(), { recursive: true })
      fs.renameSync(from, to)
    }
  }

  sweepParked(keep: Set<string>): void {
    const trash = this.trashDir()
    if (!fs.existsSync(trash)) return
    for (const name of fs.readdirSync(trash)) {
      const src = `/media/${name}`
      if (keep.has(src)) continue
      const full = this.mediaFile(src, trash)
      if (!full || !fs.existsSync(full) || !fs.statSync(full).isFile()) continue
      fs.rmSync(full, { force: true })
    }
  }

  exportBundle(id: string): { downloadName: string; entries: ZipSource[] } | null {
    const entry = this.catalog.projects.find((item) => item.id === id)
    if (!entry) return null
    const loaded = this.loaded.get(id)
    if (loaded) {
      loaded.save()
      this.rememberName(id, loaded.data.name)
    }
    const showPath = path.join(this.projectDir(id), 'show.json')
    const show = JSON.parse(fs.readFileSync(showPath, 'utf8')) as unknown
    const json = Buffer.from(JSON.stringify({ format: 'synclab-project', version: 1, show }, null, 2))
    const entries: ZipSource[] = [{ name: 'synclab-project.json', data: json }]
    const mapPath = path.join(this.projectDir(id), 'map.json')
    if (fs.existsSync(mapPath) && fs.statSync(mapPath).isFile()) {
      entries.push({ name: 'map.json', filePath: mapPath })
    }
    const mediaDir = path.join(this.projectDir(id), 'media')
    if (fs.existsSync(mediaDir)) {
      for (const file of fs.readdirSync(mediaDir)) {
        const full = path.join(mediaDir, file)
        if (!mediaKindOf(file) || !fs.statSync(full).isFile()) continue
        entries.push({ name: `media/${file}`, filePath: full })
      }
    }
    return { downloadName: zipDownloadName(entry.name), entries }
  }

  prepareImport(): { id: string; mediaDir: string } {
    const id = randomUUID()
    const mediaDir = path.join(this.projectDir(id), 'media')
    fs.mkdirSync(mediaDir, { recursive: true })
    return { id, mediaDir }
  }

  abortImport(id: string): void {
    if (!ID_OK.test(id)) return
    fs.rmSync(this.projectDir(id), { recursive: true, force: true })
  }

  commitImport(id: string, raw: unknown, map?: unknown): ProjectInfo {
    if (!ID_OK.test(id)) throw new Error('This file is not a PLab project')
    const show = sanitizeShow(unwrapProject(raw))
    const dir = this.projectDir(id)
    fs.mkdirSync(path.join(dir, 'media'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'show.json'), JSON.stringify(show, null, 2))
    if (map !== undefined && map !== null) {
      const clean = sanitizeMap(map)
      if (!clean) throw new Error('This file is not a PLab project')
      fs.writeFileSync(path.join(dir, 'map.json'), JSON.stringify(clean, null, 2))
      this.maps.set(id, clean)
    }
    const store = this.load(id)
    store.save()
    const info = { id, name: store.data.name }
    this.catalog.projects.push(info)
    this.writeCatalog()
    return info
  }

  private mediaInUse(src: string): boolean {
    for (const cue of this.data.cues) {
      if (cue.actions.some((action) => action.src === src)) return true
    }
    for (const look of Object.values(this.data.looks)) {
      if (look.visual?.src === src || look.audio?.src === src) return true
    }
    return false
  }

  private boot(): Catalog {
    const catalogPath = path.join(this.dataDir, 'projects.json')
    if (!fs.existsSync(catalogPath)) this.migrateLegacy()
    return this.readCatalog()
  }

  private migrateLegacy(): void {
    const id = randomUUID()
    const dir = this.projectDir(id)
    fs.mkdirSync(dir, { recursive: true })
    const legacyShow = path.join(this.dataDir, 'show.json')
    const legacyMedia = path.join(this.dataDir, 'media')
    if (fs.existsSync(legacyShow)) fs.renameSync(legacyShow, path.join(dir, 'show.json'))
    if (fs.existsSync(legacyMedia) && fs.statSync(legacyMedia).isDirectory()) {
      fs.renameSync(legacyMedia, path.join(dir, 'media'))
    } else if (!fs.existsSync(path.join(dir, 'media'))) {
      fs.mkdirSync(path.join(dir, 'media'), { recursive: true })
    }
    // Point the catalog at the folder before reading it, so a failed load can be retried.
    this.catalog = { activeId: id, projects: [{ id, name: 'PLab' }] }
    this.writeCatalog()
    const store = this.load(id)
    this.catalog.projects[0].name = store.data.name
    this.writeCatalog()
  }

  private readCatalog(): Catalog {
    const file = path.join(this.dataDir, 'projects.json')
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown
    const projects: ProjectInfo[] = []
    if (typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as Catalog).projects)) {
      for (const item of (parsed as Catalog).projects) {
        if (!item || typeof item.id !== 'string' || !ID_OK.test(item.id)) continue
        if (!fs.existsSync(path.join(this.projectDir(item.id), 'show.json'))) continue
        projects.push({ id: item.id, name: typeof item.name === 'string' && item.name.trim() ? clipText(item.name, 80) : 'PLab' })
      }
    }
    if (projects.length === 0) {
      this.catalog = { activeId: '', projects: [] }
      const created = this.create('PLab')
      this.catalog.activeId = created.id
      this.writeCatalog()
      return { activeId: created.id, projects: [{ id: created.id, name: created.name }] }
    }
    const requested = typeof parsed === 'object' && parsed !== null ? (parsed as Catalog).activeId : ''
    const activeId = projects.some((item) => item.id === requested) ? requested : projects[0].id
    const catalog = { activeId, projects }
    this.catalog = catalog
    this.writeCatalog()
    return catalog
  }

  private load(id: string): ShowStore {
    const store = new ShowStore(path.join(this.projectDir(id), 'show.json'))
    const next = libraryFromDisk(store.data, path.join(this.projectDir(id), 'media'))
    if (!sameLibrary(store.data.library, next)) {
      store.data.library = next
      store.save()
    }
    this.rememberName(id, store.data.name)
    return store
  }

  private rememberName(id: string, name: string): void {
    const entry = this.catalog?.projects.find((item) => item.id === id)
    if (!entry || entry.name === name) return
    entry.name = name
    this.writeCatalog()
  }

  private writeCatalog(): void {
    const file = path.join(this.dataDir, 'projects.json')
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(this.catalog, null, 2))
    fs.renameSync(tmp, file)
  }

  private focusedId(): string {
    if (this.focusId && this.has(this.focusId)) return this.focusId
    return this.catalog.activeId
  }

  private ensure(id: string): ShowStore {
    const found = this.loaded.get(id)
    if (found) return found
    const store = this.load(id)
    this.loaded.set(id, store)
    return store
  }

  private trashDir(): string {
    return path.join(this.projectDir(this.focusedId()), 'trash')
  }

  private mediaFile(src: string, root: string): string | null {
    const base = path.basename(src.split('?')[0])
    if (!base || !mediaKindOf(base)) return null
    const dir = path.resolve(root)
    const full = path.resolve(dir, base)
    if (full !== dir && !full.startsWith(dir + path.sep)) return null
    return full
  }

  private mapPath(id: string): string {
    return path.join(this.projectDir(id), 'map.json')
  }

  private authPath(id: string): string {
    return path.join(this.projectDir(id), 'auth.json')
  }

  private readAuth(id: string): AuthRecord | null {
    if (!this.has(id)) return null
    if (this.auth.has(id)) return this.auth.get(id) ?? null
    const file = this.authPath(id)
    if (!fs.existsSync(file)) {
      this.auth.set(id, null)
      return null
    }
    try {
      const parsed = parseAuthRecord(JSON.parse(fs.readFileSync(file, 'utf8')) as unknown)
      this.auth.set(id, parsed)
      return parsed
    } catch {
      this.auth.set(id, null)
      return null
    }
  }

  private projectDir(id: string): string {
    if (!ID_OK.test(id)) throw new Error('Project not found')
    const root = path.resolve(this.dataDir, 'projects')
    const dir = path.resolve(root, id)
    if (dir !== root && !dir.startsWith(root + path.sep)) throw new Error('Project not found')
    return dir
  }
}
