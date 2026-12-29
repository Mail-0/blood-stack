export type PresencePeer = {
  client_id: string
  user: string
  user_id: string
  data: string
  updated_at: number
}

export type PresenceRoomSnapshot = {
  room: string
  peers: PresencePeer[]
}

export type PresenceSocketIdentity = {
  socketId: string
  user: string
  userId: string
}

type StoredPeer = {
  peer: PresencePeer
  lastSeen: number
}

export class PresenceHub {
  private readonly ttlMs: number
  private readonly rooms = new Map<string, Map<string, StoredPeer>>()
  private readonly subscribers = new Map<string, Set<string>>()
  private readonly socketSubs = new Map<string, Set<string>>()
  private readonly socketPeers = new Map<string, Set<string>>()

  constructor(ttlMs = 30_000) {
    this.ttlMs = Math.max(50, ttlMs)
  }

  getTtlMs(): number {
    return this.ttlMs
  }

  private ensureRoomMap(room: string): Map<string, StoredPeer> {
    let map = this.rooms.get(room)
    if (!map) {
      map = new Map()
      this.rooms.set(room, map)
    }
    return map
  }

  private ensureSubscribers(room: string): Set<string> {
    let set = this.subscribers.get(room)
    if (!set) {
      set = new Set()
      this.subscribers.set(room, set)
    }
    return set
  }

  private ensureSocketSet(store: Map<string, Set<string>>, socketId: string): Set<string> {
    let set = store.get(socketId)
    if (!set) {
      set = new Set()
      store.set(socketId, set)
    }
    return set
  }

  private cleanupRoom(room: string) {
    const peerMap = this.rooms.get(room)
    if (peerMap && peerMap.size === 0) this.rooms.delete(room)
    const subs = this.subscribers.get(room)
    if (subs && subs.size === 0) this.subscribers.delete(room)
  }

  syncRooms(
    identity: PresenceSocketIdentity,
    wantedRooms: string[],
    now = Date.now(),
  ): { changedRooms: string[]; snapshotsForSelf: PresenceRoomSnapshot[] } {
    const normalized = new Set(wantedRooms.map((r) => r.trim()).filter((r) => r.length > 0))
    const current = this.socketSubs.get(identity.socketId) ?? new Set<string>()
    const changed = new Set<string>()
    const joined: string[] = []

    for (const room of [...current]) {
      if (!normalized.has(room)) {
        current.delete(room)
        this.subscribers.get(room)?.delete(identity.socketId)
        const peerMap = this.rooms.get(room)
        if (peerMap?.delete(identity.socketId)) {
          changed.add(room)
        }
        this.socketPeers.get(identity.socketId)?.delete(room)
        this.cleanupRoom(room)
      }
    }

    for (const room of normalized) {
      if (!current.has(room)) {
        this.ensureSocketSet(this.socketSubs, identity.socketId).add(room)
        this.ensureSubscribers(room).add(identity.socketId)
        const peerMap = this.ensureRoomMap(room)
        if (!peerMap.has(identity.socketId)) {
          peerMap.set(identity.socketId, {
            peer: {
              client_id: identity.socketId,
              user: identity.user,
              user_id: identity.userId,
              data: '{}',
              updated_at: now,
            },
            lastSeen: now,
          })
          this.ensureSocketSet(this.socketPeers, identity.socketId).add(room)
          changed.add(room)
        }
        joined.push(room)
      }
    }

    if (current.size === 0 && normalized.size === 0) {
      this.socketSubs.delete(identity.socketId)
    }

    const snapshotsForSelf = joined.map((room) => ({
      room,
      peers: this.getPeers(room),
    }))

    return {
      changedRooms: [...changed],
      snapshotsForSelf,
    }
  }

  update(
    identity: PresenceSocketIdentity,
    room: string,
    data: string,
    now = Date.now(),
  ): PresenceRoomSnapshot | null {
    const trimmed = room.trim()
    if (!trimmed) return null
    this.ensureSocketSet(this.socketSubs, identity.socketId).add(trimmed)
    this.ensureSubscribers(trimmed).add(identity.socketId)
    this.ensureSocketSet(this.socketPeers, identity.socketId).add(trimmed)
    const peerMap = this.ensureRoomMap(trimmed)
    peerMap.set(identity.socketId, {
      peer: {
        client_id: identity.socketId,
        user: identity.user,
        user_id: identity.userId,
        data: data || '{}',
        updated_at: now,
      },
      lastSeen: now,
    })
    return {
      room: trimmed,
      peers: this.getPeers(trimmed),
    }
  }

  leave(socketId: string, room: string): boolean {
    const trimmed = room.trim()
    if (!trimmed) return false
    this.socketSubs.get(socketId)?.delete(trimmed)
    this.subscribers.get(trimmed)?.delete(socketId)
    const removed = this.rooms.get(trimmed)?.delete(socketId) ?? false
    this.socketPeers.get(socketId)?.delete(trimmed)
    this.cleanupRoom(trimmed)
    return removed
  }

  heartbeat(socketId: string, rooms?: string[], now = Date.now()): number {
    const targetRooms =
      Array.isArray(rooms) && rooms.length > 0
        ? rooms
        : [...(this.socketPeers.get(socketId) ?? [])]
    let refreshed = 0
    for (const room of targetRooms) {
      const entry = this.rooms.get(room)?.get(socketId)
      if (entry) {
        entry.lastSeen = now
        refreshed++
      }
    }
    return refreshed
  }

  disconnect(socketId: string): string[] {
    const changed = new Set<string>()
    const subs = this.socketSubs.get(socketId)
    if (subs) {
      for (const room of subs) {
        this.subscribers.get(room)?.delete(socketId)
        this.cleanupRoom(room)
      }
      this.socketSubs.delete(socketId)
    }
    const peers = this.socketPeers.get(socketId)
    if (peers) {
      for (const room of peers) {
        if (this.rooms.get(room)?.delete(socketId)) {
          changed.add(room)
        }
        this.cleanupRoom(room)
      }
      this.socketPeers.delete(socketId)
    }
    return [...changed]
  }

  sweepExpired(now = Date.now()): string[] {
    const changed: string[] = []
    for (const [room, peerMap] of [...this.rooms.entries()]) {
      let roomChanged = false
      for (const [socketId, entry] of [...peerMap.entries()]) {
        if (now - entry.lastSeen > this.ttlMs) {
          peerMap.delete(socketId)
          this.socketPeers.get(socketId)?.delete(room)
          roomChanged = true
        }
      }
      if (roomChanged) {
        changed.push(room)
        this.cleanupRoom(room)
      }
    }
    return changed
  }

  getPeers(room: string): PresencePeer[] {
    const peerMap = this.rooms.get(room)
    if (!peerMap) return []
    return [...peerMap.values()]
      .map((entry) => entry.peer)
      .sort((a, b) => a.client_id.localeCompare(b.client_id))
  }

  getSubscribers(room: string): string[] {
    return [...(this.subscribers.get(room) ?? [])]
  }

  listRooms(): PresenceRoomSnapshot[] {
    const out: PresenceRoomSnapshot[] = []
    for (const room of [...this.rooms.keys()].sort()) {
      const peers = this.getPeers(room)
      if (peers.length > 0) out.push({ room, peers })
    }
    return out
  }

  stats(): { rooms: number; peers: number } {
    let rooms = 0
    let peers = 0
    for (const peerMap of this.rooms.values()) {
      if (peerMap.size > 0) {
        rooms++
        peers += peerMap.size
      }
    }
    return { rooms, peers }
  }
}
