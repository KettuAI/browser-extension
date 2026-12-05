import { describe, expect, it } from 'vitest'
import { ChunkReassembler, encodeFrames, isChunkEnvelope } from './framing'

describe('Native Messaging 768 KiB chunk framing', () => {
  it('passes small messages through without chunking', () => {
    const msg = { type: 'ping', ts: 123456 }
    const frames = encodeFrames(msg)
    expect(frames).toHaveLength(1)
    expect(frames[0]).toEqual(msg)
    expect(isChunkEnvelope(frames[0])).toBe(false)
  })

  it('splits large UTF-8 / CJK / binary-base64 payloads and reassembles out of order', () => {
    const large = {
      type: 'reply',
      id: 9,
      ok: true,
      result: {
        title: '账单管理 · 日本語 🚀',
        screenshot: 'A'.repeat(1_600_000),
      },
    }
    const frames = encodeFrames(large)
    expect(frames.length).toBeGreaterThan(2)
    for (const frame of frames) {
      expect(isChunkEnvelope(frame)).toBe(true)
      expect(Buffer.byteLength(JSON.stringify(frame), 'utf8')).toBeLessThan(768 * 1024)
    }

    const reassembler = new ChunkReassembler()
    const reversed = [...frames].reverse()
    let decoded: unknown = null
    for (let i = 0; i < reversed.length; i++) {
      decoded = reassembler.push(reversed[i])
      if (i < reversed.length - 1) expect(decoded).toBeNull()
    }
    expect(decoded).toEqual(large)
  })

  it('drops expired incomplete chunks and rejects oversized streams', () => {
    const reassembler = new ChunkReassembler({ maxBytes: 1024, ttlMs: 1000 })
    const frames = encodeFrames(
      { type: 'reply', id: 1, ok: true, result: 'x'.repeat(2048) },
      { limitBytes: 128, sliceChars: 200 },
    )
    expect(frames.length).toBeGreaterThan(2)

    // Oversized stream rejected cleanly once exceeding maxBytes.
    let result: unknown = null
    for (const frame of frames) {
      result = reassembler.push(frame, 100)
    }
    expect(result).toBeNull()

    // TTL pruning drops stale partial chunk.
    const smallFrames = encodeFrames(
      { type: 'reply', id: 2, ok: true, result: 'hello world '.repeat(20) },
      { limitBytes: 64, sliceChars: 80 },
    )
    expect(reassembler.push(smallFrames[0], 1000)).toBeNull()
    // Advance time beyond ttlMs before sending the rest.
    for (let i = 1; i < smallFrames.length; i++) {
      expect(reassembler.push(smallFrames[i], 3000)).toBeNull()
    }
  })
})
