import { parseServerMessage, type ClientMessage, type ServerMessage } from '@shared/protocol'

export type SocketStatus = 'connecting' | 'open' | 'closed'

export interface ShowSocket {
  send(msg: ClientMessage): void
  close(): void
}

export function openShowSocket(options: {
  hello: () => ClientMessage
  onMessage: (msg: ServerMessage) => void
  onStatus?: (status: SocketStatus) => void
}): ShowSocket {
  let stopped = false
  let socket: WebSocket | null = null
  let retry = 0
  let timer = 0

  const send = (msg: ClientMessage) => {
    if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg))
  }

  const connect = () => {
    if (stopped) return
    options.onStatus?.('connecting')
    const proto = location.protocol === 'https:' ? 'wss' : 'ws'
    const next = new WebSocket(`${proto}://${location.host}/ws`)
    socket = next
    next.onopen = () => {
      if (stopped) {
        next.close()
        return
      }
      retry = 0
      options.onStatus?.('open')
      send(options.hello())
    }
    next.onmessage = (event) => {
      let raw: unknown
      try {
        raw = JSON.parse(String(event.data))
      } catch {
        return
      }
      const msg = parseServerMessage(raw)
      if (msg) options.onMessage(msg)
    }
    next.onclose = () => {
      if (stopped) return
      if (socket === next) options.onStatus?.('closed')
      const delay = Math.min(1000 * 2 ** retry, 5000)
      retry += 1
      timer = window.setTimeout(connect, delay)
    }
    next.onerror = () => next.close()
  }

  connect()

  return {
    send,
    close() {
      stopped = true
      window.clearTimeout(timer)
      socket?.close()
    },
  }
}
