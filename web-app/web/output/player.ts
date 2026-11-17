import { layerFadeMs, layerIncoming, reduceLook, sameLook, sameMedia, type CueAction, type OutputLook } from '@shared/protocol'

interface ClockInfo {
  ready: boolean
  offsetMs: number
  rttMs: number | null
}

interface Sample {
  offset: number
  rtt: number
}

/** Offset from this computer's clock to the show server, using the lowest-latency samples. */
export class ServerClock {
  private samples: Sample[] = []

  note(clientSent: number, serverRecv: number, serverSent: number, clientRecv: number): void {
    const rtt = clientRecv - clientSent - (serverSent - serverRecv)
    if (!Number.isFinite(rtt) || rtt < 0 || rtt > 1000) return
    const offset = (serverRecv - clientSent + (serverSent - clientRecv)) / 2
    this.samples.push({ offset, rtt })
    if (this.samples.length > 8) this.samples.shift()
  }

  now(): number {
    return Date.now() + this.offset
  }

  info(): ClockInfo {
    const best = this.best()
    return {
      ready: !!best,
      offsetMs: best ? Math.round(best.offset) : 0,
      rttMs: best ? Math.round(best.rtt) : null,
    }
  }

  reset(): void {
    this.samples = []
  }

  private get offset(): number {
    return this.best()?.offset ?? 0
  }

  private best(): Sample | null {
    if (this.samples.length === 0) return null
    return this.samples.reduce((left, right) => (left.rtt <= right.rtt ? left : right))
  }
}

type CachedKind = 'image' | 'video' | 'audio' | 'webpage'

interface CachedMedia {
  kind: CachedKind
  src: string
  node: HTMLElement
}

function mediaKey(kind: string, src: string): string {
  return `${kind}:${src}`
}

interface FadeSpan {
  outMs: number
  inMs: number
}

const CUT: FadeSpan = { outMs: 0, inMs: 0 }

function volumeOf(action: CueAction): number {
  const value = action.volume ?? 1
  if (!Number.isFinite(value)) return 1
  return Math.min(1, Math.max(0, value))
}

function whenReady(node: HTMLElement, eventName: string, timeoutMs: number, timeoutOk: boolean): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      resolve(ok)
    }
    node.addEventListener(eventName, () => finish(true), { once: true })
    node.addEventListener('error', () => finish(false), { once: true })
    window.setTimeout(() => finish(timeoutOk), timeoutMs)
  })
}

let silentUrl: string | null = null

function silentWavUrl(): string {
  if (silentUrl) return silentUrl
  const samples = 400
  const buffer = new ArrayBuffer(44 + samples)
  const view = new DataView(buffer)
  const write = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i))
  }
  write(0, 'RIFF')
  view.setUint32(4, 36 + samples, true)
  write(8, 'WAVE')
  write(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, 8000, true)
  view.setUint32(28, 8000, true)
  view.setUint16(32, 1, true)
  view.setUint16(34, 8, true)
  write(36, 'data')
  view.setUint32(40, samples, true)
  for (let i = 0; i < samples; i += 1) view.setUint8(44 + i, 128)
  let binary = ''
  const bytes = new Uint8Array(buffer)
  for (const byte of bytes) binary += String.fromCharCode(byte)
  silentUrl = `data:audio/wav;base64,${btoa(binary)}`
  return silentUrl
}

/**
 * Fullscreen stage for one output.
 * Standby media is preloaded offscreen. A fire message reserves those elements
 * so a following arm cannot drop them before goAt.
 */
export class OutputPlayer {
  readonly clock = new ServerClock()
  private readonly preloadHost: HTMLElement
  private readonly visualLayer: HTMLElement
  private readonly audioLayer: HTMLElement
  private cache: CachedMedia[] = []
  private inflight = new Map<string, Promise<boolean>>()
  private reserved = new Set<string>()
  private timers = new Set<number>()
  private pending = new Set<HTMLMediaElement>()
  private visualNode: HTMLElement | null = null
  private audioNode: HTMLMediaElement | null = null
  private look: OutputLook | null = null
  private readonly retiring = new Set<HTMLElement>()
  private readonly motion = new Set<number>()
  private unlocked = false
  private destroyed = false
  private epoch = 0
  private armToken = 0

  constructor(
    private readonly root: HTMLElement,
    private readonly onFired: (skewMs: number) => void,
    private readonly onEnded: (cueId: string, actionId: string) => void = () => {},
  ) {
    this.preloadHost = document.createElement('div')
    this.preloadHost.className = 'preload-host'
    this.visualLayer = document.createElement('div')
    this.visualLayer.className = 'visual-layer'
    this.audioLayer = document.createElement('div')
    this.audioLayer.className = 'audio-layer'
    root.replaceChildren(this.preloadHost, this.visualLayer, this.audioLayer)
  }

  unlock(): void {
    const audio = new Audio(silentWavUrl())
    void audio.play().catch(() => {})
    this.unlocked = true
    for (const element of this.pending) void element.play().catch(() => {})
    this.pending.clear()
    const request = document.documentElement.requestFullscreen?.bind(document.documentElement)
    if (request) void request().catch(() => {})
  }

  async arm(actions: CueAction[]): Promise<'ready' | 'incomplete' | 'stale'> {
    const token = ++this.armToken
    const needed = new Set(
      actions.filter((action) => action.src && action.kind !== 'blackout').map((action) => mediaKey(action.kind, action.src!)),
    )
    this.cache = this.cache.filter((entry) => {
      const key = mediaKey(entry.kind, entry.src)
      if (needed.has(key) || this.reserved.has(key)) return true
      this.discard(entry.node)
      return false
    })
    const loaded = await Promise.all(actions.map((action) => this.preload(action)))
    if (this.destroyed || token !== this.armToken) return 'stale'
    return loaded.every(Boolean) ? 'ready' : 'incomplete'
  }

  scheduleFire(cueId: string, goAt: number, actions: CueAction[]): void {
    const keys: string[] = []
    for (const action of actions) {
      if (!action.src || action.kind === 'blackout') continue
      const key = mediaKey(action.kind, action.src)
      this.reserved.add(key)
      keys.push(key)
    }
    const epoch = this.epoch
    const run = () => {
      for (const key of keys) this.reserved.delete(key)
      if (epoch !== this.epoch) return
      const skew = this.clock.now() - goAt
      this.applyActions(cueId, goAt, actions)
      this.onFired(skew)
    }
    const delay = goAt - this.clock.now()
    if (delay <= 0) {
      run()
      return
    }
    const timer = window.setTimeout(() => {
      this.timers.delete(timer)
      run()
    }, delay)
    this.timers.add(timer)
  }

  /** Restore the server's current look. Returns false when the stage already matches. */
  applyLook(next: OutputLook | null): boolean {
    if (sameLook(this.look, next)) return false
    this.stopMotion()
    this.dropRetiring()
    const prev = this.look
    this.look = next
    this.mountVisual(next?.visual ?? null, !sameMedia(prev?.visual ?? null, next?.visual ?? null), CUT)
    this.mountAudio(next?.audio ?? null, !sameMedia(prev?.audio ?? null, next?.audio ?? null), CUT)
    return true
  }

  panic(): void {
    this.epoch += 1
    this.clearTimers()
    this.stopMotion()
    this.dropRetiring()
    this.reserved.clear()
    this.look = null
    this.mountVisual(null, true, CUT)
    this.mountAudio(null, true, CUT)
  }

  /** Esc. Cancel cues that have not reached goAt, then fade what is on stage. */
  fadeOut(doneAt: number): void {
    this.epoch += 1
    this.clearTimers()
    const ms = Math.max(0, doneAt - this.clock.now())
    const nodes: HTMLElement[] = []
    if (this.visualNode) nodes.push(this.visualNode)
    if (this.audioNode && this.audioNode !== this.visualNode) nodes.push(this.audioNode)
    this.visualNode = null
    this.audioNode = null
    this.look = null
    for (const node of nodes) this.retire(node, ms)
  }

  destroy(): void {
    this.destroyed = true
    this.epoch += 1
    this.clearTimers()
    this.stopMotion()
    this.dropRetiring()
    this.mountVisual(null, true, CUT)
    this.mountAudio(null, true, CUT)
    for (const entry of this.cache) this.discard(entry.node)
    this.cache = []
    this.root.replaceChildren()
  }

  private applyActions(cueId: string, goAt: number, actions: CueAction[]): void {
    const prev = this.look
    this.look = reduceLook(prev, cueId, goAt, actions)
    const visualIn = layerIncoming(actions, 'visual')
    const audioIn = layerIncoming(actions, 'audio')
    const visualChanged = !sameMedia(prev?.visual ?? null, this.look?.visual ?? null)
    const audioChanged = !sameMedia(prev?.audio ?? null, this.look?.audio ?? null)
    if (visualIn || visualChanged) {
      const restart = !!visualIn && visualIn.kind !== 'blackout'
      this.mountVisual(this.look?.visual ?? null, restart, layerFadeMs(prev?.visual ?? null, visualIn))
    }
    if (audioIn || audioChanged) {
      const restart = !!audioIn && audioIn.kind !== 'blackout'
      this.mountAudio(this.look?.audio ?? null, restart, layerFadeMs(prev?.audio ?? null, audioIn))
    }
    const duck = [...actions].reverse().find((action) => action.kind === 'fade')
    if (duck) this.duck(duck.durationMs ?? 0, Math.min(1, Math.max(0, duck.volume ?? 0)))
  }

  private async preload(action: CueAction): Promise<boolean> {
    if (action.kind === 'title') return !!action.titleText?.trim()
    if (action.kind === 'fade') return true
    if (!action.src || action.kind === 'blackout') return true
    if (action.kind !== 'image' && action.kind !== 'video' && action.kind !== 'audio' && action.kind !== 'webpage') return true
    const key = mediaKey(action.kind, action.src)
    if (this.hasCached(action.kind, action.src) || this.isLive(action.kind, action.src)) return true
    const existing = this.inflight.get(key)
    if (existing) return existing
    const job = this.load(action.kind, action.src).finally(() => this.inflight.delete(key))
    this.inflight.set(key, job)
    return job
  }

  private async load(kind: CachedKind, src: string): Promise<boolean> {
    const node = await this.fetchNode(kind, src)
    if (!node) return false
    if (this.destroyed || this.hasCached(kind, src) || this.isLive(kind, src)) {
      this.discard(node)
      return true
    }
    this.cache.push({ kind, src, node })
    if (node.parentElement !== this.preloadHost) this.preloadHost.append(node)
    return true
  }

  private async fetchNode(kind: CachedKind, src: string): Promise<HTMLElement | null> {
    if (kind === 'image') {
      const img = document.createElement('img')
      img.alt = ''
      img.dataset.src = src
      this.preloadHost.append(img)
      img.src = src
      const ok = await whenReady(img, 'load', 8000, false)
      if (!ok) {
        img.remove()
        return null
      }
      return img
    }
    if (kind === 'video') {
      const video = document.createElement('video')
      video.preload = 'auto'
      video.playsInline = true
      video.muted = true
      video.disablePictureInPicture = true
      video.dataset.src = src
      this.preloadHost.append(video)
      video.src = src
      const ok = await whenReady(video, 'canplaythrough', 8000, false)
      if (!ok && video.readyState < 2) {
        video.remove()
        return null
      }
      try {
        await video.play()
        video.pause()
        if (video.readyState >= 1) video.currentTime = 0
      } catch {
        // The file can still be buffered without a user gesture.
      }
      video.muted = false
      return video
    }
    if (kind === 'audio') {
      const audio = document.createElement('audio')
      audio.preload = 'auto'
      audio.dataset.src = src
      this.preloadHost.append(audio)
      audio.src = src
      const ok = await whenReady(audio, 'canplaythrough', 8000, false)
      if (!ok && audio.readyState < 2) {
        audio.remove()
        return null
      }
      return audio
    }
    const frame = this.makeFrame(src)
    this.preloadHost.append(frame)
    await whenReady(frame, 'load', 5000, true)
    return frame
  }

  private mountVisual(action: CueAction | null, restart: boolean, fade: FadeSpan): void {
    if (action?.kind === 'title') {
      const text = action.titleText ?? ''
      const same =
        this.visualNode instanceof HTMLDivElement && this.visualNode.dataset.kind === 'title' && this.visualNode.textContent === text
      if (same && !restart) return
      this.clearVisual(fade.outMs)
      const node = document.createElement('div')
      node.className = 'stage-media stage-title'
      node.dataset.kind = 'title'
      node.textContent = text
      this.visualLayer.append(node)
      this.visualNode = node
      this.arrive(node, restart ? fade.inMs : 0, 1, 'opacity')
      return
    }
    if (!action?.src || (action.kind !== 'image' && action.kind !== 'video' && action.kind !== 'webpage')) {
      this.clearVisual(fade.outMs)
      return
    }
    if (action.kind === 'image') {
      const cached = this.take('image', action.src)
      if (cached) {
        this.clearVisual(fade.outMs)
        cached.className = 'stage-media'
        this.visualLayer.append(cached)
        this.visualNode = cached
        this.arrive(cached, restart ? fade.inMs : 0, 1, 'opacity')
        return
      }
      if (this.visualNode instanceof HTMLImageElement && this.visualNode.dataset.src === action.src) return
      this.clearVisual(fade.outMs)
      const img = document.createElement('img')
      img.className = 'stage-media'
      img.alt = ''
      img.dataset.src = action.src
      img.src = action.src
      this.visualLayer.append(img)
      this.visualNode = img
      this.arrive(img, restart ? fade.inMs : 0, 1, 'opacity')
      return
    }
    if (action.kind === 'video') {
      const cached = this.take('video', action.src)
      const video =
        cached instanceof HTMLVideoElement
          ? cached
          : this.visualNode instanceof HTMLVideoElement && this.visualNode.dataset.src === action.src
            ? this.visualNode
            : null
      const level = this.look?.visualLevel ?? volumeOf(action)
      if (video) {
        if (video !== this.visualNode) {
          this.clearVisual(fade.outMs)
          video.className = 'stage-media'
          this.visualLayer.append(video)
          this.visualNode = video
        }
        this.startMedia(video, action, restart, restart ? 0 : level)
        this.arrive(video, restart ? fade.inMs : 0, level, 'both')
        return
      }
      this.clearVisual(fade.outMs)
      const created = document.createElement('video')
      created.className = 'stage-media'
      created.preload = 'auto'
      created.playsInline = true
      created.disablePictureInPicture = true
      created.dataset.src = action.src
      created.src = action.src
      this.visualLayer.append(created)
      this.visualNode = created
      this.startMedia(created, action, restart, 0)
      this.arrive(created, restart ? fade.inMs : 0, level, 'both')
      return
    }
    const cachedFrame = this.take('webpage', action.src)
    if (cachedFrame) {
      this.clearVisual(fade.outMs)
      cachedFrame.className = 'stage-media'
      this.visualLayer.append(cachedFrame)
      this.visualNode = cachedFrame
      this.arrive(cachedFrame, restart ? fade.inMs : 0, 1, 'opacity')
      return
    }
    if (this.visualNode instanceof HTMLIFrameElement && this.visualNode.dataset.src === action.src) {
      if (restart) this.visualNode.src = action.src
      return
    }
    this.clearVisual(fade.outMs)
    const frame = this.makeFrame(action.src)
    this.visualLayer.append(frame)
    this.visualNode = frame
    this.arrive(frame, restart ? fade.inMs : 0, 1, 'opacity')
  }

  private mountAudio(action: CueAction | null, restart: boolean, fade: FadeSpan): void {
    if (!action?.src || action.kind !== 'audio') {
      this.clearAudio(fade.outMs)
      return
    }
    const level = this.look?.audioLevel ?? volumeOf(action)
    const cached = this.take('audio', action.src)
    const audio =
      cached instanceof HTMLAudioElement
        ? cached
        : this.audioNode instanceof HTMLAudioElement && this.audioNode.dataset.src === action.src
          ? this.audioNode
          : null
    if (audio) {
      if (audio !== this.audioNode) {
        this.clearAudio(fade.outMs)
        this.audioLayer.append(audio)
        this.audioNode = audio
      }
      this.startMedia(audio, action, restart, restart ? 0 : level)
      this.arrive(audio, restart ? fade.inMs : 0, level, 'volume')
      return
    }
    this.clearAudio(fade.outMs)
    const created = document.createElement('audio')
    created.preload = 'auto'
    created.dataset.src = action.src
    created.src = action.src
    this.audioLayer.append(created)
    this.audioNode = created
    this.startMedia(created, action, restart, 0)
    this.arrive(created, restart ? fade.inMs : 0, level, 'volume')
  }

  private startMedia(element: HTMLMediaElement, action: CueAction, restart: boolean, volume: number): void {
    element.loop = !!action.loop
    if (element instanceof HTMLVideoElement) {
      element.muted = false
      element.playsInline = true
    }
    element.volume = volume
    const cueId = this.look?.cueId ?? ''
    const epoch = this.epoch
    element.dataset.cueId = cueId
    element.dataset.actionId = action.id
    element.onended = () => {
      if (this.destroyed || epoch !== this.epoch || element.loop) return
      if (element !== this.audioNode && element !== this.visualNode) return
      if (cueId) this.onEnded(cueId, action.id)
    }
    if (restart && element.readyState >= 1) {
      try {
        element.currentTime = 0
      } catch {
        // Seek fails until metadata arrives. play() still starts at the beginning.
      }
    }
    this.play(element)
  }

  private play(element: HTMLMediaElement): void {
    if (!this.unlocked) {
      this.pending.add(element)
      return
    }
    const result = element.play()
    if (result) void result.catch(() => {})
  }

  private makeFrame(src: string): HTMLIFrameElement {
    const frame = document.createElement('iframe')
    frame.className = 'stage-media'
    frame.dataset.src = src
    frame.title = 'Cued web page'
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups')
    frame.setAttribute('referrerpolicy', 'no-referrer')
    frame.src = src
    return frame
  }

  private take(kind: CachedKind, src: string): HTMLElement | null {
    const index = this.cache.findIndex((entry) => entry.kind === kind && entry.src === src)
    if (index < 0) return null
    return this.cache.splice(index, 1)[0].node
  }

  private hasCached(kind: CachedKind, src: string): boolean {
    return this.cache.some((entry) => entry.kind === kind && entry.src === src)
  }

  private isLive(kind: CachedKind, src: string): boolean {
    if (kind === 'audio') return this.audioNode?.dataset.src === src
    if (kind === 'video') return this.visualNode instanceof HTMLVideoElement && this.visualNode.dataset.src === src
    if (kind === 'image') return this.visualNode instanceof HTMLImageElement && this.visualNode.dataset.src === src
    return this.visualNode instanceof HTMLIFrameElement && this.visualNode.dataset.src === src
  }

  private clearVisual(outMs = 0): void {
    const node = this.visualNode
    this.visualNode = null
    if (node) this.retire(node, outMs)
  }

  private clearAudio(outMs = 0): void {
    const node = this.audioNode
    this.audioNode = null
    if (node) this.retire(node, outMs)
  }

  private retire(node: HTMLElement, ms: number): void {
    if (node instanceof HTMLMediaElement) this.pending.delete(node)
    if (ms <= 0 || this.destroyed) {
      this.discard(node)
      return
    }
    this.retiring.add(node)
    const opacity = Number(node.style.opacity === '' ? '1' : node.style.opacity)
    const fromOpacity = Number.isFinite(opacity) ? opacity : 1
    const fromVolume = node instanceof HTMLMediaElement ? node.volume : 0
    this.animate(
      ms,
      (t) => {
        node.style.opacity = String(fromOpacity * (1 - t))
        if (node instanceof HTMLMediaElement) node.volume = fromVolume * (1 - t)
      },
      () => {
        this.retiring.delete(node)
        this.discard(node)
      },
    )
  }

  private arrive(node: HTMLElement, ms: number, level: number, mode: 'opacity' | 'volume' | 'both'): void {
    const media = mode !== 'opacity' && node instanceof HTMLMediaElement ? node : null
    const fadeOpacity = mode !== 'volume'
    if (ms <= 0) {
      if (fadeOpacity) node.style.opacity = '1'
      if (media) media.volume = level
      return
    }
    if (fadeOpacity) node.style.opacity = '0'
    if (media) media.volume = 0
    this.animate(ms, (t) => {
      if (!node.isConnected) return
      if (fadeOpacity) node.style.opacity = String(t)
      if (media) media.volume = level * t
    })
  }

  private duck(ms: number, target: number): void {
    const audio = this.audioNode
    const video = this.visualNode instanceof HTMLVideoElement ? this.visualNode : null
    const audioFrom = audio?.volume ?? target
    const videoFrom = video?.volume ?? target
    this.animate(ms, (t) => {
      if (audio && this.audioNode === audio) audio.volume = audioFrom + (target - audioFrom) * t
      if (video && this.visualNode === video) video.volume = videoFrom + (target - videoFrom) * t
    })
  }

  private animate(ms: number, step: (t: number) => void, done?: () => void): void {
    if (ms <= 0) {
      step(1)
      done?.()
      return
    }
    const start = performance.now()
    const frame = (now: number) => {
      this.motion.delete(id)
      if (this.destroyed) return
      const t = Math.min(1, (now - start) / ms)
      step(t)
      if (t >= 1) {
        done?.()
        return
      }
      id = window.requestAnimationFrame(frame)
      this.motion.add(id)
    }
    let id = window.requestAnimationFrame(frame)
    this.motion.add(id)
  }

  private stopMotion(): void {
    for (const id of this.motion) window.cancelAnimationFrame(id)
    this.motion.clear()
  }

  private dropRetiring(): void {
    for (const node of this.retiring) this.discard(node)
    this.retiring.clear()
  }

  private discard(node: HTMLElement): void {
    if (node instanceof HTMLMediaElement) node.pause()
    node.remove()
  }

  private clearTimers(): void {
    for (const timer of this.timers) window.clearTimeout(timer)
    this.timers.clear()
  }
}
