import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

const rootDir = path.dirname(fileURLToPath(import.meta.url))

const MAP_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.wasm': 'application/wasm',
  '.map': 'application/json',
}

function copyDir(src: string, dest: string): void {
  if (!fs.existsSync(src)) return
  fs.mkdirSync(dest, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name)
    const to = path.join(dest, entry.name)
    if (entry.isDirectory()) copyDir(from, to)
    else if (entry.isFile()) fs.copyFileSync(from, to)
  }
}

/** Serves web-app/public/map in dev and copies it into dist. Vite's own public dir stays web/public. */
function mapEditorStatic(): Plugin {
  const mapDir = path.join(rootDir, 'public', 'map')
  return {
    name: 'plab-map-editor',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const raw = req.url?.split('?')[0] ?? ''
        if (raw === '/map' || raw === '/map/') {
          res.statusCode = 302
          res.setHeader('Location', '/map/index.html')
          res.end()
          return
        }
        if (!raw.startsWith('/map/')) {
          next()
          return
        }
        let rel = raw.slice('/map/'.length)
        try {
          rel = decodeURIComponent(rel)
        } catch {
          res.statusCode = 400
          res.end('Bad path')
          return
        }
        if (!rel || rel.split('/').some((part) => part === '..' || part === '.')) {
          res.statusCode = 404
          res.end('Not found')
          return
        }
        const root = path.resolve(mapDir)
        const file = path.resolve(root, rel)
        if (file !== root && !file.startsWith(root + path.sep)) {
          res.statusCode = 404
          res.end('Not found')
          return
        }
        if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
          res.statusCode = 404
          res.end('Not found')
          return
        }
        res.setHeader('Content-Type', MAP_MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream')
        fs.createReadStream(file).pipe(res)
      })
    },
    closeBundle() {
      copyDir(path.join(rootDir, 'public'), path.join(rootDir, 'dist'))
    },
  }
}

export default defineConfig({
  root: path.join(rootDir, 'web'),
  plugins: [react(), mapEditorStatic()],
  resolve: {
    alias: {
      '@shared': path.join(rootDir, 'shared'),
    },
  },
  server: {
    host: '0.0.0.0',
    port: 5178,
    proxy: {
      '/api': 'http://127.0.0.1:8788',
      '/media': 'http://127.0.0.1:8788',
      '/ws': {
        target: 'ws://127.0.0.1:8788',
        ws: true,
      },
    },
  },
  build: {
    outDir: path.join(rootDir, 'dist'),
    emptyOutDir: true,
  },
})
