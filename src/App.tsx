import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import './App.css'

type Peer = {
  id: string
  name: string
  color: string
  x: number
  y: number
  lastSeen: number
}

type BoardPoint = {
  x: number
  y: number
}

type BoardStroke = {
  id: string
  color: string
  width: number
  points: BoardPoint[]
}

type ServerMessage =
  | { type: 'hello'; id: string; room: string; name: string; color: string; peers: Peer[]; strokes: BoardStroke[] }
  | { type: 'peer-joined'; peer: Peer }
  | { type: 'cursor-move'; id: string; x: number; y: number; lastSeen: number }
  | { type: 'peer-left'; id: string }
  | { type: 'board-stroke'; stroke: BoardStroke }
  | { type: 'board-clear' }

type ClientMessage =
  | { type: 'cursor-move'; x: number; y: number }
  | { type: 'board-stroke'; stroke: BoardStroke }
  | { type: 'board-clear' }

type SocketStats = {
  sentPerSecond: number
  receivedPerSecond: number
  totalSent: number
  totalReceived: number
  sentBytes: number
  receivedBytes: number
}

const SEND_INTERVAL_MS = 33
const MIN_CURSOR_DISTANCE = 0.2
const MIN_DRAW_DISTANCE = 0.18
const BOARD_COLORS = ['#111827', '#2563eb', '#dc2626', '#059669', '#9333ea', '#ea580c']
const roomName = new URLSearchParams(window.location.search).get('room')?.trim() || 'lobby'
const wsUrl = `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/cursor-ws?room=${encodeURIComponent(roomName)}`

function cursorStyle(peer: Peer): CSSProperties {
  return {
    left: `${peer.x}%`,
    top: `${peer.y}%`,
    '--cursor-color': peer.color,
  } as CSSProperties
}

function formatTime(timestamp: number) {
  if (!timestamp) {
    return 'just now'
  }

  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000))
  if (seconds < 3) {
    return 'active now'
  }

  return `${seconds}s ago`
}

function formatBytes(bytes: number) {
  if (bytes < 1024) {
    return `${bytes} B`
  }

  return `${(bytes / 1024).toFixed(1)} KB`
}

function strokePath(points: BoardPoint[]) {
  if (points.length === 0) {
    return ''
  }

  return points.map((point, index) => `${index === 0 ? 'M' : 'L'} ${point.x} ${point.y}`).join(' ')
}

function createStrokeId() {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function App() {
  const [status, setStatus] = useState<'connecting' | 'online' | 'offline'>('connecting')
  const [self, setSelf] = useState<Peer | null>(null)
  const [peers, setPeers] = useState<Record<string, Peer>>({})
  const [strokes, setStrokes] = useState<BoardStroke[]>([])
  const [draftStroke, setDraftStroke] = useState<BoardStroke | null>(null)
  const [penColor, setPenColor] = useState(BOARD_COLORS[0])
  const [penWidth, setPenWidth] = useState(4)
  const [stats, setStats] = useState<SocketStats>({
    sentPerSecond: 0,
    receivedPerSecond: 0,
    totalSent: 0,
    totalReceived: 0,
    sentBytes: 0,
    receivedBytes: 0,
  })
  const socketRef = useRef<WebSocket | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const sendTimerRef = useRef<number | null>(null)
  const nextPointRef = useRef<{ x: number; y: number } | null>(null)
  const lastSentAtRef = useRef(0)
  const lastSentPointRef = useRef<{ x: number; y: number } | null>(null)
  const drawingRef = useRef<BoardStroke | null>(null)
  const statsRef = useRef({
    sentThisSecond: 0,
    receivedThisSecond: 0,
    totalSent: 0,
    totalReceived: 0,
    sentBytes: 0,
    receivedBytes: 0,
  })

  const peerList = useMemo(
    () => Object.values(peers).sort((first, second) => second.lastSeen - first.lastSeen),
    [peers],
  )

  useEffect(() => {
    const socket = new WebSocket(wsUrl)
    socketRef.current = socket

    socket.addEventListener('open', () => setStatus('online'))
    socket.addEventListener('close', () => setStatus('offline'))
    socket.addEventListener('error', () => setStatus('offline'))

    socket.addEventListener('message', (event) => {
      const payload = String(event.data)
      statsRef.current.receivedThisSecond += 1
      statsRef.current.totalReceived += 1
      statsRef.current.receivedBytes += payload.length

      const message = JSON.parse(payload) as ServerMessage

      if (message.type === 'hello') {
        setSelf({
          id: message.id,
          name: message.name,
          color: message.color,
          x: 50,
          y: 50,
          lastSeen: Date.now(),
        })
        setPeers(Object.fromEntries(message.peers.map((peer) => [peer.id, peer])))
        setStrokes(message.strokes)
        return
      }

      if (message.type === 'peer-joined') {
        setPeers((current) => ({ ...current, [message.peer.id]: message.peer }))
        return
      }

      if (message.type === 'cursor-move') {
        setPeers((current) => {
          const peer = current[message.id]
          if (!peer) {
            return current
          }

          return {
            ...current,
            [message.id]: {
              ...peer,
              x: message.x,
              y: message.y,
              lastSeen: message.lastSeen,
            },
          }
        })
        return
      }

      if (message.type === 'board-stroke') {
        setStrokes((current) => [...current, message.stroke].slice(-500))
        return
      }

      if (message.type === 'board-clear') {
        setStrokes([])
        setDraftStroke(null)
        drawingRef.current = null
        return
      }

      setPeers((current) => {
        const next = { ...current }
        delete next[message.id]
        return next
      })
    })

    return () => {
      socket.close()
      socketRef.current = null
      if (sendTimerRef.current) {
        window.clearTimeout(sendTimerRef.current)
      }
    }
  }, [])

  useEffect(() => {
    const intervalId = window.setInterval(() => {
      setStats({
        sentPerSecond: statsRef.current.sentThisSecond,
        receivedPerSecond: statsRef.current.receivedThisSecond,
        totalSent: statsRef.current.totalSent,
        totalReceived: statsRef.current.totalReceived,
        sentBytes: statsRef.current.sentBytes,
        receivedBytes: statsRef.current.receivedBytes,
      })
      statsRef.current.sentThisSecond = 0
      statsRef.current.receivedThisSecond = 0
    }, 1000)

    return () => window.clearInterval(intervalId)
  }, [])

  const sendSocketMessage = (message: ClientMessage) => {
    const socket = socketRef.current
    if (socket?.readyState !== WebSocket.OPEN) {
      return
    }

    const payload = JSON.stringify(message)
    statsRef.current.sentThisSecond += 1
    statsRef.current.totalSent += 1
    statsRef.current.sentBytes += payload.length
    socket.send(payload)
  }

  const flushCursor = () => {
    sendTimerRef.current = null
    const nextPoint = nextPointRef.current
    if (!nextPoint || socketRef.current?.readyState !== WebSocket.OPEN) {
      return
    }

    const lastPoint = lastSentPointRef.current
    const distance = lastPoint
      ? Math.hypot(nextPoint.x - lastPoint.x, nextPoint.y - lastPoint.y)
      : Number.POSITIVE_INFINITY

    if (distance < MIN_CURSOR_DISTANCE) {
      return
    }

    lastSentAtRef.current = performance.now()
    lastSentPointRef.current = nextPoint
    sendSocketMessage({ type: 'cursor-move', ...nextPoint })
  }

  const sendCursor = (x: number, y: number) => {
    nextPointRef.current = { x, y }

    const elapsed = performance.now() - lastSentAtRef.current
    if (elapsed >= SEND_INTERVAL_MS) {
      flushCursor()
      return
    }

    if (!sendTimerRef.current) {
      sendTimerRef.current = window.setTimeout(flushCursor, SEND_INTERVAL_MS - elapsed)
    }
  }

  const pointFromEvent = (event: React.PointerEvent<HTMLDivElement>) => {
    const stage = stageRef.current
    if (!stage) {
      return null
    }

    const bounds = stage.getBoundingClientRect()
    return {
      x: Math.min(100, Math.max(0, ((event.clientX - bounds.left) / bounds.width) * 100)),
      y: Math.min(100, Math.max(0, ((event.clientY - bounds.top) / bounds.height) * 100)),
    }
  }

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!self) {
      return
    }

    const point = pointFromEvent(event)
    if (!point) {
      return
    }

    const nextSelf = {
      ...self,
      x: point.x,
      y: point.y,
      lastSeen: Date.now(),
    }

    setSelf(nextSelf)
    sendCursor(nextSelf.x, nextSelf.y)

    const currentStroke = drawingRef.current
    if (!currentStroke) {
      return
    }

    const lastPoint = currentStroke.points[currentStroke.points.length - 1]
    if (lastPoint && Math.hypot(point.x - lastPoint.x, point.y - lastPoint.y) < MIN_DRAW_DISTANCE) {
      return
    }

    const nextStroke = {
      ...currentStroke,
      points: [...currentStroke.points, point],
    }
    drawingRef.current = nextStroke
    setDraftStroke(nextStroke)
  }

  const handleBoardPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) {
      return
    }

    event.preventDefault()
    const point = pointFromEvent(event)
    if (!point) {
      return
    }

    event.currentTarget.setPointerCapture(event.pointerId)
    const nextStroke = {
      id: createStrokeId(),
      color: penColor,
      width: penWidth,
      points: [point],
    }
    drawingRef.current = nextStroke
    setDraftStroke(nextStroke)
    handlePointerMove(event)
  }

  const finishStroke = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }

    const currentStroke = drawingRef.current
    drawingRef.current = null
    setDraftStroke(null)
    if (!currentStroke || currentStroke.points.length < 2) {
      return
    }

    setStrokes((current) => [...current, currentStroke].slice(-500))
    sendSocketMessage({ type: 'board-stroke', stroke: currentStroke })
  }

  const clearBoard = () => {
    setStrokes([])
    setDraftStroke(null)
    drawingRef.current = null
    sendSocketMessage({ type: 'board-clear' })
  }

  return (
    <main className="app-shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">Realtime WebSocket</p>
          <h1>Live Cursor Room</h1>
        </div>
        <div className={`status-pill ${status}`}>
          <span />
          {status}
        </div>
      </header>

      <section
        ref={stageRef}
        className="cursor-stage"
        onPointerDown={handleBoardPointerDown}
        onPointerMove={handlePointerMove}
        onPointerEnter={handlePointerMove}
        onPointerUp={finishStroke}
        onPointerCancel={finishStroke}
      >
        <div className="stage-grid" />
        <div className="board-toolbar" onPointerDown={(event) => event.stopPropagation()}>
          <div className="color-swatches">
            {BOARD_COLORS.map((color) => (
              <button
                key={color}
                type="button"
                className={color === penColor ? 'active' : ''}
                style={{ background: color }}
                aria-label={`Use ${color}`}
                onClick={() => setPenColor(color)}
              />
            ))}
          </div>
          <label>
            <span>Width</span>
            <input
              type="range"
              min="2"
              max="14"
              value={penWidth}
              onChange={(event) => setPenWidth(Number(event.target.value))}
            />
          </label>
          <button type="button" className="clear-button" onClick={clearBoard}>
            Clear
          </button>
        </div>
        <svg className="board-layer" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          {[...strokes, ...(draftStroke ? [draftStroke] : [])].map((stroke) => (
            <path
              key={stroke.id}
              d={strokePath(stroke.points)}
              fill="none"
              stroke={stroke.color}
              strokeWidth={stroke.width}
              strokeLinecap="round"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          ))}
        </svg>
        <div className="stage-copy">
          <p>Draw on the board and move your cursor with everyone in the room.</p>
          <small>Room: {roomName} · 30fps capped</small>
          <strong>{peerList.length + (self ? 1 : 0)} connected</strong>
        </div>

        {self && (
          <div
            className="cursor self"
            style={cursorStyle(self)}
          >
            <span className="cursor-pointer" />
            <span className="cursor-label">You</span>
          </div>
        )}

        {peerList.map((peer) => (
          <div
            key={peer.id}
            className="cursor"
            style={cursorStyle(peer)}
          >
            <span className="cursor-pointer" />
            <span className="cursor-label">{peer.name}</span>
          </div>
        ))}
      </section>

      <aside className="participants">
        <section className="metrics-panel">
          <h2>WebSocket</h2>
          <div className="metric-grid">
            <div className="metric-card">
              <span>Sending</span>
              <strong>{stats.sentPerSecond}/s</strong>
            </div>
            <div className="metric-card">
              <span>Receiving</span>
              <strong>{stats.receivedPerSecond}/s</strong>
            </div>
          </div>
          <div className="metric-list">
            <div>
              <span>Total sent</span>
              <strong>{stats.totalSent}</strong>
            </div>
            <div>
              <span>Total received</span>
              <strong>{stats.totalReceived}</strong>
            </div>
            <div>
              <span>Sent data</span>
              <strong>{formatBytes(stats.sentBytes)}</strong>
            </div>
            <div>
              <span>Received data</span>
              <strong>{formatBytes(stats.receivedBytes)}</strong>
            </div>
          </div>
        </section>

        <section>
          <h2>Participants</h2>
        <div className="participant-list">
          {self && (
            <div className="participant-row">
              <span className="swatch" style={{ background: self.color }} />
              <strong>You</strong>
              <span>{formatTime(self.lastSeen)}</span>
            </div>
          )}
          {peerList.map((peer) => (
            <div className="participant-row" key={peer.id}>
              <span className="swatch" style={{ background: peer.color }} />
              <strong>{peer.name}</strong>
              <span>{formatTime(peer.lastSeen)}</span>
            </div>
          ))}
        </div>
        </section>
      </aside>
    </main>
  )
}

export default App
