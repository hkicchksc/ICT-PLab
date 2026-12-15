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
import {
  clearUnlockCookieHeader,
  normalizePassword,
  readUnlockCookie,
  unlockCookieHeader,
} from './auth'
import { Hub } from './hub'
import { showLog } from './log'
import { MEDIA_EXT } from './media-files'
import { ProjectLibrary } from './projects'
import { extractProjectZip, writeZip } from './zip'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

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

function clientIdOf(req: express.Request): string | null {
  const raw = req.get('x-synclab-client')
  if (!raw || !/^[A-Za-z0-9_-]{1,80}$/.test(raw.trim())) return null
  return raw.trim()
}

function unlockTokenOf(req: express.Request, projectId?: string | null): string | null {
  const header = req.get('x-synclab-unlock')
  if (header && /^[A-Za-z0-9_-]{1,200}$/.test(header.trim())) return header.trim()
  if (projectId) return readUnlockCookie(req.get('cookie') ?? undefined, projectId)
  return null
}

function authDenied(res: express.Response, projectId: string): void {
  res.status(401).json({ error: 'Password required', protected: true, projectId })
}

export async function startServer(options: { port: number; host: string; dataDir: string; oscListen?: number }): Promise<RunningServer> {
  const dataDir = options.dataDir
  const projects = new ProjectLibrary(dataDir)
  const hub = new Hub(projects)
  const oscListen = await hub.openOsc(oscListenPort(options.oscListen))

  const upload = multer({
    storage: multer.diskStorage({
      destination: (req, _file, cb) => {
        const dir = hub.mediaDirFor(clientIdOf(req), unlockTokenOf(req))
        if (!dir) {
          cb(new Error('Open your project on this client first'), '')
          return
        }
        cb(null, dir)
      },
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

  const incoming = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => cb(null, os.tmpdir()),
      filename: (_req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase().slice(0, 8)
        cb(null, `${randomUUID()}${ext}`)
      },
    }),
    limits: { fileSize: 4 * 1024 * 1024 * 1024 },
  })

  const app = express()
  const server = http.createServer(app)
  const wss = new WebSocketServer({ server, path: '/ws' })

  app.use(express.json({ limit: '2mb' }))

  app.get('/api/info', (_req, res) => {
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : options.port
    res.json({ hosts: lanHosts(), port })
  })

  app.get('/api/logs', (req, res) => {
    const after = Number(req.query.after ?? 0)
    const limit = Number(req.query.limit ?? 200)
    res.json({
      entries: showLog.recent(Number.isFinite(limit) ? limit : 200, Number.isFinite(after) ? after : 0),
    })
  })

  app.get('/api/logs/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream')
    res.setHeader('Cache-Control', 'no-cache')
    res.setHeader('Connection', 'keep-alive')
    res.flushHeaders?.()
    for (const entry of showLog.recent(50)) {
      res.write(`data: ${JSON.stringify(entry)}\n\n`)
    }
    const unsubscribe = showLog.subscribe((entry) => {
      res.write(`data: ${JSON.stringify(entry)}\n\n`)
    })
    const heartbeat = setInterval(() => {
      res.write(': ping\n\n')
    }, 15000)
    req.on('close', () => {
      clearInterval(heartbeat)
      unsubscribe()
    })
  })

  app.post('/api/projects', (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name : undefined
    const info = hub.createProject(name, clientIdOf(req))
    res.json(info)
  })

  app.post('/api/projects/import', (req, res, next) => {
    incoming.single('file')(req, res, (err: unknown) => {
      if (err) {
        next(err)
        return
      }
      void importUpload(hub, req, res, next)
    })
  })

  app.get('/api/projects/:id/lock', (req, res) => {
    if (!projects.has(req.params.id)) {
      res.status(404).json({ error: 'Project not found' })
      return
    }
    res.json({ id: req.params.id, protected: hub.isPasswordProtected(req.params.id) })
  })

  app.post('/api/projects/:id/unlock', (req, res, next) => {
    void (async () => {
      const password = normalizePassword(req.body?.password)
      if (!password) {
        res.status(400).json({ error: 'Password is required' })
        return
      }
      const result = await hub.unlockProject(req.params.id, password)
      if ('error' in result) {
        res.status(result.error === 'Project not found' ? 404 : 401).json({ error: result.error })
        return
      }
      res.setHeader('Set-Cookie', unlockCookieHeader(req.params.id, result.token, result.expiresAt))
      res.json({ token: result.token, expiresAt: result.expiresAt })
    })().catch(next)
  })

  app.put('/api/projects/:id/password', (req, res, next) => {
    void (async () => {
      const password = normalizePassword(req.body?.password)
      if (!password) {
        res.status(400).json({ error: 'Password is required' })
        return
      }
      const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : null
      const result = await hub.setProjectPassword(req.params.id, password, {
        clientId: clientIdOf(req),
        unlockToken: unlockTokenOf(req, req.params.id),
        currentPassword,
      })
      if ('error' in result) {
        const status =
          result.error === 'Project not found'
            ? 404
            : result.error === 'Password required'
              ? 401
              : result.error === 'Open the project from your own client'
                ? 409
                : 400
        res.status(status).json({ error: result.error })
        return
      }
      res.setHeader('Set-Cookie', unlockCookieHeader(req.params.id, result.token, result.expiresAt))
      res.json({ ok: true, token: result.token, expiresAt: result.expiresAt, protected: true })
    })().catch(next)
  })

  app.delete('/api/projects/:id/password', (req, res, next) => {
    void (async () => {
      const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : null
      const result = await hub.clearProjectPassword(req.params.id, {
        clientId: clientIdOf(req),
        unlockToken: unlockTokenOf(req, req.params.id),
        currentPassword,
      })
      if ('error' in result) {
        const status =
          result.error === 'Project not found'
            ? 404
            : result.error === 'Password required'
              ? 401
              : result.error === 'Open the project from your own client'
                ? 409
                : 400
        res.status(status).json({ error: result.error })
        return
      }
      res.setHeader('Set-Cookie', clearUnlockCookieHeader(req.params.id))
      res.json({ ok: true, protected: false })
    })().catch(next)
  })

  app.post('/api/projects/:id/open', (req, res) => {
    const result = hub.openProject(req.params.id, clientIdOf(req), unlockTokenOf(req, req.params.id))
    if (result === 'missing') {
      res.status(404).json({ error: 'Project not found' })
      return
    }
    if (result === 'auth') {
      authDenied(res, req.params.id)
      return
    }
    if (result === 'busy') {
      res.status(409).json({ error: 'That would change another client\'s project' })
      return
    }
    res.json({ id: req.params.id })
  })

  app.get('/api/projects/:id/export', (req, res, next) => {
    const bundle = hub.exportBundle(req.params.id, unlockTokenOf(req, req.params.id))
    if (bundle === 'auth') {
      authDenied(res, req.params.id)
      return
    }
    if (!bundle) {
      res.status(404).json({ error: 'Project not found' })
      return
    }
    res.setHeader('Content-Type', 'application/zip')
    res.setHeader('Content-Disposition', `attachment; filename="${bundle.downloadName}"`)
    writeZip(res, bundle.entries)
      .then(() => res.end())
      .catch((err: unknown) => {
        if (res.headersSent) res.destroy()
        else next(err)
      })
  })

  app.delete('/api/projects/:id', (req, res) => {
    const error = hub.deleteProject(req.params.id, clientIdOf(req), unlockTokenOf(req, req.params.id))
    if (error === 'Password required') {
      authDenied(res, req.params.id)
      return
    }
    if (error) {
      res.status(400).json({ error })
      return
    }
    res.json({ ok: true })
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
      const noted = hub.noteUpload(file.filename, fileName, file.size, clientIdOf(req), unlockTokenOf(req))
      if ('error' in noted) {
        fs.rmSync(file.path, { force: true })
        if (noted.error === 'Password required') {
          res.status(401).json({ error: noted.error })
          return
        }
        res.status(400).json({ error: noted.error })
        return
      }
      res.json({ url: noted.asset.src, fileName: noted.asset.fileName, id: noted.asset.id })
    })
  })

  app.delete('/api/media/:id', (req, res) => {
    const error = hub.removeMedia(req.params.id, clientIdOf(req), unlockTokenOf(req))
    if (error === 'Password required') {
      res.status(401).json({ error })
      return
    }
    if (error) {
      res.status(400).json({ error })
      return
    }
    res.json({ ok: true })
  })

  app.patch('/api/media/:id', (req, res) => {
    const fileName = typeof req.body?.fileName === 'string' ? req.body.fileName : ''
    const renamed = hub.renameMedia(req.params.id, fileName, clientIdOf(req), unlockTokenOf(req))
    if ('error' in renamed) {
      if (renamed.error === 'Password required') {
        res.status(401).json({ error: renamed.error })
        return
      }
      res.status(400).json({ error: renamed.error })
      return
    }
    res.json({ ok: true, id: renamed.asset.id, fileName: renamed.asset.fileName, url: renamed.asset.src })
  })

  app.get('/media/:projectId/:file', (req, res, next) => {
    const token = unlockTokenOf(req, req.params.projectId)
    if (hub.isPasswordProtected(req.params.projectId) && !hub.mayAccess(req.params.projectId, token)) {
      authDenied(res, req.params.projectId)
      return
    }
    const dir = hub.mediaDirOf(req.params.projectId, token)
    const name = path.basename(req.params.file)
    if (!dir || name !== req.params.file || !MEDIA_EXT.has(path.extname(name).toLowerCase())) {
      next()
      return
    }
    res.sendFile(path.join(dir, name), (err) => {
      if (err) next()
    })
  })

  let mediaRoot = ''
  let mediaStatic: express.RequestHandler = (_req, _res, next) => next()
  app.use('/media', (req, res, next) => {
    const houseId = projects.activeId
    const token = unlockTokenOf(req, houseId)
    if (hub.isPasswordProtected(houseId) && !hub.mayAccess(houseId, token)) {
      authDenied(res, houseId)
      return
    }
    const root = hub.houseMediaDir(token)
    if (!root) {
      authDenied(res, houseId)
      return
    }
    if (root !== mediaRoot) {
      mediaRoot = root
      mediaStatic = express.static(root, { maxAge: 0, etag: true })
    }
    mediaStatic(req, res, next)
  })

  app.get(['/map', '/map/'], (_req, res) => {
    res.redirect(302, '/map/index.html')
  })

  const distDir = path.join(rootDir, 'dist')
  const indexHtml = path.join(distDir, 'index.html')
  if (fs.existsSync(indexHtml)) {
    app.use(express.static(distDir))
    app.get(/^(?!\/api|\/media|\/ws|\/map(?:\/|$)).*/, (_req, res) => {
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
        showLog.error(err instanceof Error ? err.message : 'WebSocket handler failed')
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

async function importUpload(hub: Hub, req: express.Request, res: express.Response, next: express.NextFunction): Promise<void> {
  const file = req.file
  if (!file) {
    res.status(400).json({ error: 'File is required' })
    return
  }
  const prepared = hub.prepareImport()
  try {
    const raw = await readImport(file.path, file.originalname, prepared.mediaDir)
    const info = hub.finishImport(prepared.id, raw.show, clientIdOf(req), raw.map)
    res.json(info)
  } catch (err) {
    hub.abortImport(prepared.id)
    const message = err instanceof Error && !(err instanceof SyntaxError) ? err.message : 'This file is not a PLab project'
    if (!res.headersSent) res.status(400).json({ error: message })
    else next(err)
  } finally {
    fs.rmSync(file.path, { force: true })
  }
}

async function readImport(filePath: string, originalName: string, mediaDir: string): Promise<{ show: unknown; map: unknown | null }> {
  const header = Buffer.alloc(4)
  const handle = await fs.promises.open(filePath, 'r')
  try {
    await handle.read(header, 0, 4, 0)
  } finally {
    await handle.close()
  }
  const zip = header[0] === 0x50 && header[1] === 0x4b
  if (zip) {
    const extracted = await extractProjectZip(filePath, mediaDir)
    const show = JSON.parse(extracted.project.toString('utf8').replace(/^\uFEFF/, '')) as unknown
    const map = extracted.map ? (JSON.parse(extracted.map.toString('utf8').replace(/^\uFEFF/, '')) as unknown) : null
    return { show, map }
  }
  const ext = path.extname(originalName).toLowerCase()
  if (ext === '.json' || header[0] === 0x7b || (header[0] === 0xef && header[1] === 0xbb)) {
    const text = await fs.promises.readFile(filePath, 'utf8')
    return { show: JSON.parse(text.replace(/^\uFEFF/, '')) as unknown, map: null }
  }
  throw new Error('This file is not a PLab project')
}

function invokedDirectly(): boolean {
  const arg = process.argv[1]
  if (!arg) return false
  return fileURLToPath(import.meta.url) === path.resolve(arg)
}

if (invokedDirectly()) {
  process.title = 'PLab'
  const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(rootDir, 'data')
  const port = Number(process.env.PORT ?? 8788)
  const host = process.env.HOST ?? '0.0.0.0'
  startServer({ port, host, dataDir })
    .then((running) => {
      showLog.info(`Show server listening on ${running.port}`)
      const hosts = lanHosts()
      if (hosts.length === 0) showLog.info(`  http://127.0.0.1:${running.port}`)
      for (const item of hosts) showLog.info(`  http://${item}:${running.port}`)
      showLog.info('Logs page: /logs · During development, open the controller on Vite port 5178')
    })
    .catch((err: unknown) => {
      showLog.error(err instanceof Error ? err.stack || err.message : String(err))
      process.exit(1)
    })
}
