import type { MapSlice } from '@shared/protocol'
import { ServerClock } from './player'

function loadScript(src: string): Promise<void> {
  const found = document.querySelector<HTMLScriptElement>(`script[data-plab-src="${src}"]`)
  if (found?.dataset.loaded === '1') return Promise.resolve()
  if (found?.dataset.failed === '1') return Promise.reject(new Error(src))
  if (found) {
    return new Promise((resolve, reject) => {
      found.addEventListener('load', () => resolve(), { once: true })
      found.addEventListener('error', () => reject(new Error(src)), { once: true })
    })
  }
  return new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.dataset.plabSrc = src
    script.src = src
    script.async = false
    script.onload = () => {
      script.dataset.loaded = '1'
      resolve()
    }
    script.onerror = () => {
      script.dataset.failed = '1'
      reject(new Error(src))
    }
    document.head.append(script)
  })
}

/**
 * Mapped projector output. The picture comes from /map/renderer.js.
 * Arm only waits for that script. Fire waits for goAt on the server clock.
 */
export class MapOutput {
  readonly clock = new ServerClock()
  private renderer: ReturnType<NonNullable<Window['MapRenderer']>['create']> | null = null
  private readonly ready: Promise<boolean>
  private timers = new Set<number>()
  private epoch = 0
  private armToken = 0
  private destroyed = false

  constructor(
    private readonly root: HTMLElement,
    private readonly onFired: (skewMs: number) => void,
  ) {
    this.ready = this.boot()
  }

  unlock(): void {
    const request = document.documentElement.requestFullscreen?.bind(document.documentElement)
    if (request) void request().catch(() => {})
  }

  /** The renderer has no preload. Ready means the script loaded. */
  async arm(): Promise<'ready' | 'failed' | 'stale'> {
    const token = ++this.armToken
    try {
      const ok = await this.ready
      if (this.destroyed || token !== this.armToken) return 'stale'
      return ok ? 'ready' : 'failed'
    } catch {
      if (this.destroyed || token !== this.armToken) return 'stale'
      return 'failed'
    }
  }

  scheduleFire(goAt: number, slice: MapSlice | null | undefined): void {
    const epoch = this.epoch
    const run = () => {
      if (this.destroyed || epoch !== this.epoch) return
      if (slice) this.renderer?.applySlice(slice)
      else this.renderer?.clear()
      this.onFired(this.clock.now() - goAt)
    }
    void this.ready.then((ok) => {
      if (!ok || this.destroyed || epoch !== this.epoch) return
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
    })
  }

  /** Catch-up or editor preview. A missing slice clears the picture. */
  applyNow(slice: MapSlice | null | undefined): void {
    void this.ready.then((ok) => {
      if (!ok || this.destroyed) return
      if (slice) this.renderer?.applySlice(slice)
      else this.renderer?.clear()
    })
  }

  panic(): void {
    this.epoch += 1
    this.clearTimers()
    this.renderer?.clear()
  }

  destroy(): void {
    this.destroyed = true
    this.epoch += 1
    this.armToken += 1
    this.clearTimers()
    this.renderer?.destroy()
    this.renderer = null
  }

  private async boot(): Promise<boolean> {
    try {
      await loadScript('/map/vendor/three.min.js')
      await loadScript('/map/renderer.js')
      if (this.destroyed) return false
      const created = window.MapRenderer?.create(this.root) ?? null
      if (!created) return false
      if (this.destroyed) {
        created.destroy()
        return false
      }
      this.renderer = created
      return true
    } catch {
      return false
    }
  }

  private clearTimers(): void {
    for (const timer of this.timers) window.clearTimeout(timer)
    this.timers.clear()
  }
}
