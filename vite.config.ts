import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'
import type { Plugin } from 'vite'
import { WebSocket as WsSocket, WebSocketServer, type RawData } from 'ws'

type CursorPeer = {
  id: string
  room: string
  name: string
  color: string
  x: number
  y: number
  lastSeen: number
  socket: WsSocket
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

type RoomState = {
  peers: Map<string, CursorPeer>
  strokes: BoardStroke[]
}

type CursorMessage =
  | { type: 'hello'; id: string; room: string; name: string; color: string; peers: CursorSnapshot[]; strokes: BoardStroke[] }
  | { type: 'peer-joined'; peer: CursorSnapshot }
  | { type: 'cursor-move'; id: string; x: number; y: number; lastSeen: number }
  | { type: 'peer-left'; id: string }
  | { type: 'board-stroke'; stroke: BoardStroke }
  | { type: 'board-clear' }

type CursorSnapshot = Omit<CursorPeer, 'socket'>

const CURSOR_PATH = '/cursor-ws'
const DEFAULT_ROOM = 'lobby'
const COLORS = ['#2563eb', '#059669', '#dc2626', '#9333ea', '#ea580c', '#0891b2']

const rooms = new Map<string, RoomState>()

function getRoom(roomName: string) {
  const existingRoom = rooms.get(roomName)
  if (existingRoom) {
    return existingRoom
  }

  const nextRoom = {
    peers: new Map<string, CursorPeer>(),
    strokes: [],
  }
  rooms.set(roomName, nextRoom)
  return nextRoom
}

function normalizeRoomName(value: string | null) {
  const roomName = value?.trim().slice(0, 48)
  return roomName || DEFAULT_ROOM
}

function snapshot(peer: CursorPeer): CursorSnapshot {
  return {
    id: peer.id,
    room: peer.room,
    name: peer.name,
    color: peer.color,
    x: peer.x,
    y: peer.y,
    lastSeen: peer.lastSeen,
  }
}

function send(peer: CursorPeer, message: CursorMessage) {
  if (peer.socket.readyState === WsSocket.OPEN) {
    peer.socket.send(JSON.stringify(message))
  }
}

function broadcastToRoom(roomName: string, message: CursorMessage, exceptId?: string) {
  const room = rooms.get(roomName)
  if (!room) {
    return
  }

  for (const peer of room.peers.values()) {
    if (peer.id !== exceptId) {
      send(peer, message)
    }
  }
}

function closePeer(peer: CursorPeer) {
  const room = rooms.get(peer.room)
  if (!room?.peers.delete(peer.id)) {
    return
  }

  broadcastToRoom(peer.room, { type: 'peer-left', id: peer.id })
  if (room.peers.size === 0) {
    rooms.delete(peer.room)
  }
}

function clampPercent(value: number) {
  return Math.min(100, Math.max(0, value))
}

function parseClientMessage(message: RawData) {
  try {
    const parsed = JSON.parse(message.toString()) as {
      type?: string
      x?: number
      y?: number
      stroke?: BoardStroke
    }

    if (parsed.type === 'cursor-move' && typeof parsed.x === 'number' && typeof parsed.y === 'number') {
      return {
        type: 'cursor-move' as const,
        x: clampPercent(parsed.x),
        y: clampPercent(parsed.y),
      }
    }

    if (parsed.type === 'board-clear') {
      return { type: 'board-clear' as const }
    }

    if (parsed.type === 'board-stroke' && parsed.stroke) {
      const stroke = parsed.stroke
      if (!stroke.id || !stroke.color || !Array.isArray(stroke.points) || stroke.points.length < 2) {
        return null
      }

      return {
        type: 'board-stroke' as const,
        stroke: {
          id: stroke.id.slice(0, 80),
          color: stroke.color.slice(0, 32),
          width: Math.min(18, Math.max(1, Number(stroke.width) || 4)),
          points: stroke.points.slice(0, 1000).map((point) => ({
            x: clampPercent(Number(point.x) || 0),
            y: clampPercent(Number(point.y) || 0),
          })),
        },
      }
    }

    return null
  } catch {
    return null
  }
}

function cursorWebSocketPlugin(): Plugin {
  const webSocketServer = new WebSocketServer({ noServer: true })

  return {
    name: 'cursor-websocket-server',
    configureServer(server) {
      webSocketServer.on('connection', (socket: WsSocket, request: IncomingMessage) => {
        const url = new URL(request.url ?? '/', 'http://localhost')
        const roomName = normalizeRoomName(url.searchParams.get('room'))
        const room = getRoom(roomName)
        const id = randomUUID()
        const peer: CursorPeer = {
          id,
          room: roomName,
          name: `Guest ${room.peers.size + 1}`,
          color: COLORS[room.peers.size % COLORS.length],
          x: 50,
          y: 50,
          lastSeen: Date.now(),
          socket,
        }

        room.peers.set(id, peer)
        send(peer, {
          type: 'hello',
          id,
          room: roomName,
          name: peer.name,
          color: peer.color,
          peers: [...room.peers.values()].filter((roomPeer) => roomPeer.id !== id).map(snapshot),
          strokes: room.strokes,
        })
        broadcastToRoom(roomName, { type: 'peer-joined', peer: snapshot(peer) }, id)

        socket.on('message', (message) => {
          const parsed = parseClientMessage(message)
          if (!parsed) {
            return
          }

          if (parsed.type === 'cursor-move') {
            peer.x = parsed.x
            peer.y = parsed.y
            peer.lastSeen = Date.now()
            broadcastToRoom(roomName, {
              type: 'cursor-move',
              id,
              x: peer.x,
              y: peer.y,
              lastSeen: peer.lastSeen,
            }, id)
            return
          }

          if (parsed.type === 'board-stroke') {
            room.strokes = [...room.strokes, parsed.stroke].slice(-500)
            broadcastToRoom(roomName, { type: 'board-stroke', stroke: parsed.stroke }, id)
            return
          }

          room.strokes = []
          broadcastToRoom(roomName, { type: 'board-clear' }, id)
        })

        socket.on('close', () => closePeer(peer))
        socket.on('error', () => closePeer(peer))
      })

      server.httpServer?.on('upgrade', (request, socket, head) => {
        const url = new URL(request.url ?? '/', 'http://localhost')
        if (url.pathname !== CURSOR_PATH) {
          return
        }

        ;(socket as Socket).setNoDelay(true)
        webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
          webSocketServer.emit('connection', webSocket, request)
        })
      })
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), cursorWebSocketPlugin()],
  server: {
    host: '0.0.0.0',
  },
})
