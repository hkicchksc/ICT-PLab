import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import multer from 'multer'
import { WebSocketServer } from 'ws'
import { isUdpPort } from '../shared/protocol'
import { Hub } from './hub'
import { ShowStore } from './store'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const MEDIA_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp',
  '.mp4', '.webm', '.mov', '.m4v',
  '.mp3', '.wav', '.ogg', '.m4a', '.aac', '.flac',
])

export interface RunningServer {
  port: number
  /** UDP port that fires cues. 0 means the listener is not bound. */
  oscListen: number
  close(): Promise<void>
}

/** `0` in the environment turns the listener off. An omitted value is 9040. An explicit `0` asks the OS for a port. */
export function oscListenPort(explicit?: number): number | null {
  if (explicit === 0) return 0
  if (explicit !== undefined) return isUdpPort(explicit) ? explicit : null
  const raw = process.env.OSC_LISTEN
  if (raw !== undefined && raw.trim() === '0') return null
  if (raw === undefined || raw.trim() === '') return 9040
  const port = Number(raw)
  return isUdpPort(port) ? port : 9040
}

const VIRTUAL_IFACE = /vethernet|virtual|hyper-v|wsl|docker|vmware|virtualbox|bluetooth|loopback|tailscale|zerotier/i

export function lanHosts(): string[] {
  const preferred: string[] = []
  const other: string[] = []
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    const virtual = VIRTUAL_IFACE.test(name)
    for (const entry of entries ?? []) {
      const family = entry.family as string | number
      if (entry.internal || (family !== 'IPv4' && family !== 4)) continue
      ;(virtual ? other : preferred).push(entry.address)
    }
  }
  return [...preferred, ...other]
}

export async function startServer(options: { port: number; host: string; dataDir: string; oscListen?: number }): Promise<RunningServer> {
  const dataDir = options.dataDir
  const mediaDir = path.join(dataDir, 'media')
  fs.mkdirSync(mediaDir, { recursive: true })
  const store = new ShowStore(path.join(dataDir, 'show.json'))
  const hub = new Hub(store)
  const oscListen = await hub.openOsc(oscListenPort(options.oscListen))

  const upload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => cb(null, mediaDir),
      filename: (_req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase().slice(0, 8)
        cb(null, `${randomUUID()}${ext}`)
      },
    }),
    limits: { fileSize: 1024 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase()
      if (!MEDIA_EXT.has(ext)) {
        cb(new Error('Use an image, video, or audio file'))
        return
      }
      cb(null, true)
    },
  })

  const app = express()
  const server = http.createServer(app)
  const wss = new WebSocketServer({ server, path: '/ws' })

  app.get('/api/info', (_req, res) => {
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : options.port
    res.json({ hosts: lanHosts(), port })
  })

  app.post('/api/media', (req, res, next) => {
    upload.single('file')(req, res, (err: unknown) => {
      if (err) {
        next(err)
        return
      }
      const file = req.file
      if (!file) {
        res.status(400).json({ error: 'File is required' })
        return
      }
      const fileName = path.basename(file.originalname).slice(0, 180) || 'file'
      res.json({ url: `/media/${file.filename}`, fileName })
    })
  })

  app.use('/media', express.static(mediaDir, { maxAge: 0, etag: true }))

  const distDir = path.join(rootDir, 'dist')
  const indexHtml = path.join(distDir, 'index.html')
  if (fs.existsSync(indexHtml)) {
    app.use(express.static(distDir))
    app.get(/^(?!\/api|\/media|\/ws).*/, (_req, res) => {
      res.sendFile(indexHtml)
    })
  }

  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const message = err instanceof Error ? err.message : 'Request failed'
    if (!res.headersSent) res.status(400).json({ error: message })
  })

  wss.on('connection', (ws) => {
    const conn = hub.add(ws)
    ws.on('message', (data) => {
      let raw: unknown
      try {
        raw = JSON.parse(data.toString())
      } catch {
        return
      }
      try {
        hub.handle(conn, raw)
      } catch (err) {
        console.error(err)
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'rejected', reason: 'Server error' }))
      }
    })
    ws.on('close', () => hub.remove(conn))
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err)
    server.once('error', onError)
    server.listen(options.port, options.host, () => {
      server.off('error', onError)
      resolve()
    })
  })

  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : options.port
  return {
    port,
    oscListen,
    async close() {
      hub.dispose()
      for (const client of wss.clients) client.terminate()
      await new Promise<void>((resolve) => wss.close(() => resolve()))
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
    },
  }
}

function invokedDirectly(): boolean {
  const arg = process.argv[1]
  if (!arg) return false
  return fileURLToPath(import.meta.url) === path.resolve(arg)
}

if (invokedDirectly()) {
  const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(rootDir, 'data')
  const port = Number(process.env.PORT ?? 8788)
  const host = process.env.HOST ?? '0.0.0.0'
  startServer({ port, host, dataDir })
    .then((running) => {
      console.log(`SyncLab show server listening on ${running.port}`)
      const hosts = lanHosts()
      if (hosts.length === 0) console.log(`  http://127.0.0.1:${running.port}`)
      for (const item of hosts) console.log(`  http://${item}:${running.port}`)
      console.log('During development, open the controller on the Vite port (5178).')
    })
    .catch((err: unknown) => {
      console.error(err)
      process.exit(1)
    })
}
