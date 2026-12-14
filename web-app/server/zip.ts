import fs from 'node:fs'
import path from 'node:path'
import { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { crc32, createInflateRaw } from 'node:zlib'
import { mediaKindOf } from './media-files'

const MAX_ZIP = 0xffffffff

export interface ZipSource {
  name: string
  filePath?: string
  data?: Buffer
}

function writeAll(stream: Writable, chunk: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(chunk, (err) => (err ? reject(err) : resolve()))
  })
}

interface Prepared {
  name: Buffer
  size: number
  pump: (stream: Writable) => Promise<number>
}

async function prepare(entry: ZipSource): Promise<Prepared> {
  const name = entry.name.replace(/\\/g, '/')
  if (!name || name.startsWith('/') || name.split('/').includes('..')) throw new Error('Bad export path')
  const encoded = Buffer.from(name, 'utf8')
  if (entry.data) {
    const data = entry.data
    if (data.length >= MAX_ZIP) throw new Error('This project is too large to export')
    return {
      name: encoded,
      size: data.length,
      pump: async (stream) => {
        if (data.length > 0) await writeAll(stream, data)
        return data.length === 0 ? 0 : crc32(data) >>> 0
      },
    }
  }
  if (!entry.filePath) throw new Error('Missing export file')
  const filePath = entry.filePath
  const stat = await fs.promises.stat(filePath)
  if (!stat.isFile() || stat.size >= MAX_ZIP) throw new Error('This project is too large to export')
  return {
    name: encoded,
    size: stat.size,
    pump: async (stream) => {
      const fh = await fs.promises.open(filePath, 'r')
      try {
        const buf = Buffer.alloc(1024 * 1024)
        let crc = 0
        while (true) {
          const { bytesRead } = await fh.read(buf, 0, buf.length, null)
          if (bytesRead === 0) break
          const chunk = Buffer.from(buf.subarray(0, bytesRead))
          crc = crc32(chunk, crc) >>> 0
          await writeAll(stream, chunk)
        }
        return crc
      } finally {
        await fh.close()
      }
    },
  }
}

/** STORE-method zip. Each file is read once; the CRC follows it in a data descriptor. */
export async function writeZip(stream: Writable, entries: ZipSource[]): Promise<void> {
  const central: Buffer[] = []
  let offset = 0
  let total = 0
  for (const entry of entries) {
    const item = await prepare(entry)
    if (total + item.size >= MAX_ZIP) throw new Error('This project is too large to export')
    total += item.size
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    // Bit 3: sizes follow the file. Bit 11: the file name is UTF-8.
    local.writeUInt16LE(0x0808, 6)
    local.writeUInt16LE(item.name.length, 26)
    await writeAll(stream, local)
    await writeAll(stream, item.name)
    const crc = await item.pump(stream)
    const descriptor = Buffer.alloc(16)
    descriptor.writeUInt32LE(0x08074b50, 0)
    descriptor.writeUInt32LE(crc, 4)
    descriptor.writeUInt32LE(item.size, 8)
    descriptor.writeUInt32LE(item.size, 12)
    await writeAll(stream, descriptor)

    const header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(20, 6)
    header.writeUInt16LE(0x0808, 8)
    header.writeUInt32LE(crc, 16)
    header.writeUInt32LE(item.size, 20)
    header.writeUInt32LE(item.size, 24)
    header.writeUInt16LE(item.name.length, 28)
    header.writeUInt32LE(offset, 42)
    central.push(header, item.name)
    offset += local.length + item.name.length + item.size + descriptor.length
  }

  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  await writeAll(stream, directory)
  await writeAll(stream, end)
}

interface CdEntry {
  name: string
  method: number
  compSize: number
  localOffset: number
}

function classify(name: string): 'project' | 'show' | 'map' | { file: string } | null {
  const parts = name.replace(/\\/g, '/').split('/').filter(Boolean)
  if (parts.some((part) => part === '..' || part === '.' || part === '__MACOSX' || part.startsWith('.'))) return null
  const file = parts[parts.length - 1]
  if (!file) return null
  if (file === 'synclab-project.json') return parts.length <= 2 ? 'project' : null
  if (file === 'show.json') return parts.length <= 2 ? 'show' : null
  if (file === 'map.json') return parts.length <= 2 ? 'map' : null
  if (parts.length < 2 || parts[parts.length - 2] !== 'media') return null
  if (file !== path.basename(file) || !mediaKindOf(file)) return null
  if (file.length > 180) return null
  return { file }
}

async function findEocd(file: fs.promises.FileHandle, size: number): Promise<{ count: number; cdSize: number; cdOffset: number }> {
  const tailLen = Math.min(size, 22 + 65535)
  const buf = Buffer.alloc(tailLen)
  await file.read(buf, 0, tailLen, size - tailLen)
  for (let i = tailLen - 22; i >= 0; i -= 1) {
    if (buf.readUInt32LE(i) !== 0x06054b50) continue
    const comment = buf.readUInt16LE(i + 20)
    if (i + 22 + comment !== tailLen) continue
    const cdSize = buf.readUInt32LE(i + 12)
    const cdOffset = buf.readUInt32LE(i + 16)
    if (cdOffset === MAX_ZIP || cdSize === MAX_ZIP) throw new Error('This project is too large to import')
    return { count: buf.readUInt16LE(i + 10), cdSize, cdOffset }
  }
  throw new Error('This file is not a PLab project')
}

function parseCentral(buf: Buffer, count: number): CdEntry[] {
  const entries: CdEntry[] = []
  let pos = 0
  while (entries.length < count && pos + 46 <= buf.length) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) throw new Error('This file is not a PLab project')
    const flags = buf.readUInt16LE(pos + 8)
    if (flags & 0x1) throw new Error('This file is not a PLab project')
    const method = buf.readUInt16LE(pos + 10)
    const compSize = buf.readUInt32LE(pos + 20)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const localOffset = buf.readUInt32LE(pos + 42)
    if (compSize === MAX_ZIP || localOffset === MAX_ZIP) throw new Error('This project is too large to import')
    const name = buf.toString('utf8', pos + 46, pos + 46 + nameLen)
    entries.push({ name, method, compSize, localOffset })
    pos += 46 + nameLen + extraLen + commentLen
  }
  if (entries.length !== count) throw new Error('This file is not a PLab project')
  return entries
}

function inside(root: string, dest: string): string {
  const resolvedRoot = path.resolve(root)
  const resolved = path.resolve(dest)
  if (resolved !== resolvedRoot && !resolved.startsWith(resolvedRoot + path.sep)) {
    throw new Error('This file is not a PLab project')
  }
  return resolved
}

async function readEntry(zipPath: string, start: number, compSize: number, method: number): Promise<Buffer> {
  if (compSize === 0 && method === 0) return Buffer.alloc(0)
  const input = fs.createReadStream(zipPath, { start, end: start + compSize - 1 })
  const source = method === 8 ? input.pipe(createInflateRaw()) : input
  const chunks: Buffer[] = []
  for await (const chunk of source) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}

async function writeEntry(zipPath: string, start: number, compSize: number, method: number, dest: string): Promise<void> {
  if (compSize === 0 && method === 0) {
    await fs.promises.writeFile(dest, Buffer.alloc(0))
    return
  }
  const input = fs.createReadStream(zipPath, { start, end: start + compSize - 1 })
  const output = fs.createWriteStream(dest)
  if (method === 0) {
    await pipeline(input, output)
    return
  }
  if (method !== 8) throw new Error('This file is not a PLab project')
  await pipeline(input, createInflateRaw(), output)
}

export interface ExtractedProject {
  project: Buffer
  map: Buffer | null
}

/** Writes media files into `mediaDir` and returns the project JSON plus map.json when the zip has one. */
export async function extractProjectZip(zipPath: string, mediaDir: string): Promise<ExtractedProject> {
  const stat = await fs.promises.stat(zipPath)
  const file = await fs.promises.open(zipPath, 'r')
  try {
    const eocd = await findEocd(file, stat.size)
    const central = Buffer.alloc(eocd.cdSize)
    const read = await file.read(central, 0, eocd.cdSize, eocd.cdOffset)
    if (read.bytesRead !== eocd.cdSize) throw new Error('This file is not a PLab project')
    const entries = parseCentral(central, eocd.count)
    let project: Buffer | null = null
    let legacy: Buffer | null = null
    let map: Buffer | null = null
    const seen = new Set<string>()
    for (const entry of entries) {
      const kind = classify(entry.name)
      if (!kind) continue
      if (entry.method !== 0 && entry.method !== 8) throw new Error('This file is not a PLab project')
      const header = Buffer.alloc(30)
      const headerRead = await file.read(header, 0, 30, entry.localOffset)
      if (headerRead.bytesRead !== 30 || header.readUInt32LE(0) !== 0x04034b50) {
        throw new Error('This file is not a PLab project')
      }
      const nameLen = header.readUInt16LE(26)
      const extraLen = header.readUInt16LE(28)
      const dataStart = entry.localOffset + 30 + nameLen + extraLen
      if (kind === 'project' || kind === 'show' || kind === 'map') {
        const bytes = await readEntry(zipPath, dataStart, entry.compSize, entry.method)
        if (kind === 'project') project = bytes
        else if (kind === 'show') legacy = bytes
        else map = bytes
        continue
      }
      if (seen.has(kind.file)) throw new Error('This file is not a PLab project')
      seen.add(kind.file)
      const dest = inside(mediaDir, path.join(mediaDir, kind.file))
      await writeEntry(zipPath, dataStart, entry.compSize, entry.method, dest)
    }
    const json = project ?? legacy
    if (!json) throw new Error('This file is not a PLab project')
    return { project: json, map }
  } finally {
    await file.close()
  }
}
