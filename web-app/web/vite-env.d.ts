/// <reference types="vite/client" />

interface MapRendererHandle {
  applySlice(slice: unknown): void
  clear(): void
  identify(label: string): void
  destroy(): void
}

interface Window {
  MapRenderer?: {
    create(container: HTMLElement): MapRendererHandle
  }
}
