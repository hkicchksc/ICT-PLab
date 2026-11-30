import { crc32 } from 'node:zlib'
import path from 'node:path'
import type { LibraryKind } from '../shared/protocol'

const IMAGE = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp'])
const VIDEO = new Set(['.mp4', '.webm', '.mov', '.m4v'])
const AUDIO = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.aac', '.flac'])

export const MEDIA_EXT = new Set([...IMAGE, ...VIDEO, ...AUDIO])

export function mediaKindOf(fileName: string): LibraryKind | null {
  const ext = path.extname(fileName).toLowerCase()
  if (IMAGE.has(ext)) return 'image'
  if (VIDEO.has(ext)) return 'video'
  if (AUDIO.has(ext)) return 'audio'
  return null
}

/** Stable library id for a stored file name. */
export function mediaIdFor(fileName: string, used: Set<string>): string {
  const stem = path.basename(fileName, path.extname(fileName))
  let id = /^[A-Za-z0-9_-]{1,80}$/.test(stem) ? stem : ''
  if (!id) {
    const safe = stem.replace(/[^A-Za-z0-9_-]+/g, '').slice(0, 40)
    const hash = (crc32(Buffer.from(fileName)) >>> 0).toString(16)
    id = `${safe || 'file'}-${hash}`.slice(0, 80)
  }
  let unique = id
  let n = 2
  while (used.has(unique)) {
    unique = `${id.slice(0, 70)}-${n}`
    n += 1
  }
  used.add(unique)
  return unique
}
