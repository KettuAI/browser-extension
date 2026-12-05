// Chunking layer for Chrome Native Messaging (which caps host -> extension messages at 1 MiB).
// Large messages (e.g. screenshots or full AXTree snapshots) are base64-encoded UTF-8 and sliced
// into <= 700 KiB ASCII chunks so every wire frame stays comfortably below 768 KiB.

import {
  CHUNK_LIMIT_BYTES,
  CHUNK_SLICE_CHARS,
  CHUNK_TTL_MS,
  MAX_REASSEMBLED_BYTES,
  type ChunkEnvelope,
} from './protocol'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64')
  }
  let binary = ''
  const step = 0x8000
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, Math.min(i + step, bytes.length))
    binary += String.fromCharCode(...slice)
  }
  return btoa(binary)
}

function base64ToBytes(base64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(base64, 'base64'))
  }
  const binary = atob(base64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

export function isChunkEnvelope(value: unknown): value is ChunkEnvelope {
  if (!value || typeof value !== 'object') return false
  const rec = value as Record<string, unknown>
  return (
    rec.type === 'chunk' &&
    typeof rec.id === 'string' &&
    typeof rec.seq === 'number' &&
    typeof rec.total === 'number' &&
    typeof rec.data === 'string'
  )
}

let chunkSeq = 0

/**
 * Splits `message` into one or more wire payloads, each guaranteed to serialize below
 * `CHUNK_LIMIT_BYTES`. Small messages pass through untouched as a 1-element array.
 */
export function encodeFrames<T extends object>(
  message: T,
  options?: { limitBytes?: number; sliceChars?: number },
): Array<T | ChunkEnvelope> {
  const limitBytes = options?.limitBytes ?? CHUNK_LIMIT_BYTES
  const sliceChars = options?.sliceChars ?? CHUNK_SLICE_CHARS
  const raw = JSON.stringify(message)
  const bytes = encoder.encode(raw)
  if (bytes.byteLength <= limitBytes) {
    return [message]
  }
  const b64 = bytesToBase64(bytes)
  const id = `c${++chunkSeq}-${Date.now().toString(36)}`
  const total = Math.ceil(b64.length / sliceChars)
  const frames: ChunkEnvelope[] = []
  for (let seq = 0; seq < total; seq++) {
    frames.push({
      type: 'chunk',
      id,
      seq,
      total,
      data: b64.slice(seq * sliceChars, (seq + 1) * sliceChars),
    })
  }
  return frames
}

interface PendingChunk {
  total: number
  parts: (string | undefined)[]
  received: number
  bytes: number
  updatedAt: number
}

/** Reassembles `ChunkEnvelope` packets back into parsed JSON messages. */
export class ChunkReassembler {
  private readonly pending = new Map<string, PendingChunk>()
  private readonly maxBytes: number
  private readonly ttlMs: number

  constructor(options?: { maxBytes?: number; ttlMs?: number }) {
    this.maxBytes = options?.maxBytes ?? MAX_REASSEMBLED_BYTES
    this.ttlMs = options?.ttlMs ?? CHUNK_TTL_MS
  }

  /**
   * Feeds a raw incoming wire message. Returns the decoded message when complete, or `null` when
   * still waiting for remaining chunks (or if a malformed chunk was dropped).
   */
  push(raw: unknown, now = Date.now()): unknown | null {
    this.prune(now)
    if (!isChunkEnvelope(raw)) return raw

    const { id, seq, total, data } = raw
    if (
      !Number.isInteger(total) ||
      total < 1 ||
      total > 2048 ||
      !Number.isInteger(seq) ||
      seq < 0 ||
      seq >= total
    ) {
      return null
    }

    let entry = this.pending.get(id)
    if (!entry) {
      entry = {
        total,
        parts: new Array<string | undefined>(total),
        received: 0,
        bytes: 0,
        updatedAt: now,
      }
      this.pending.set(id, entry)
    } else if (entry.total !== total) {
      this.pending.delete(id)
      return null
    }

    if (entry.parts[seq] === undefined) {
      entry.bytes += data.length
      if (entry.bytes > this.maxBytes * 1.4) {
        this.pending.delete(id)
        return null
      }
      entry.parts[seq] = data
      entry.received += 1
      entry.updatedAt = now
    }

    if (entry.received < entry.total) {
      return null
    }

    this.pending.delete(id)
    const combined = entry.parts.join('')
    try {
      const bytes = base64ToBytes(combined)
      if (bytes.byteLength > this.maxBytes) return null
      return JSON.parse(decoder.decode(bytes))
    } catch {
      return null
    }
  }

  clear(): void {
    this.pending.clear()
  }

  private prune(now: number): void {
    for (const [id, entry] of this.pending) {
      if (now - entry.updatedAt > this.ttlMs) {
        this.pending.delete(id)
      }
    }
  }
}
