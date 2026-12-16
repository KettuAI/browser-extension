// Tracks Chrome tabId -> CDP targetId mappings via chrome.debugger.getTargets()
// and constructs protocol messages with optional targetId fields for backward compatibility.

import type { ExtensionToHostMessage } from '../shared/protocol'

export interface DebuggerTargetLike {
  id?: string
  tabId?: number
  type?: string
}

export type GetDebuggerTargetsFn = () => Promise<readonly DebuggerTargetLike[]>

export function normalizeTargetId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.startsWith('ext:')) return undefined
  return trimmed
}

export function extractPageTargetMap(targets: readonly DebuggerTargetLike[]): Map<number, string> {
  const mapped = new Map<number, string>()
  for (const target of targets) {
    if (typeof target.tabId !== 'number' || !Number.isInteger(target.tabId)) continue
    if (target.type !== 'page') continue
    const targetId = normalizeTargetId(target.id)
    if (!targetId) continue
    mapped.set(target.tabId, targetId)
  }
  return mapped
}

export class TabTargetTracker {
  private readonly cache = new Map<number, string>()
  private readonly getTargets: GetDebuggerTargetsFn

  constructor(getTargets?: GetDebuggerTargetsFn) {
    this.getTargets =
      getTargets ??
      (async () => {
        if (typeof chrome === 'undefined' || typeof chrome.debugger?.getTargets !== 'function') {
          return []
        }
        return await chrome.debugger.getTargets()
      })
  }

  /** Queries chrome.debugger.getTargets() and replaces the local cache with live page mappings. */
  async refreshAll(): Promise<Map<number, string>> {
    try {
      const targets = await this.getTargets()
      const fresh = extractPageTargetMap(Array.isArray(targets) ? targets : [])
      this.cache.clear()
      for (const [tabId, targetId] of fresh) {
        this.cache.set(tabId, targetId)
      }
      return fresh
    } catch {
      return new Map()
    }
  }

  /** Resolves the current CDP targetId for a single tab, gracefully omitting on failure or miss. */
  async resolve(tabId: number): Promise<string | undefined> {
    const fresh = await this.refreshAll()
    return fresh.get(tabId)
  }

  getCached(tabId: number): string | undefined {
    return this.cache.get(tabId)
  }

  remove(tabId: number): void {
    this.cache.delete(tabId)
  }

  async replace(removedTabId: number, addedTabId: number): Promise<string | undefined> {
    this.cache.delete(removedTabId)
    return await this.resolve(addedTabId)
  }

  clear(): void {
    this.cache.clear()
  }
}

export type OverlayConflictMessage = Extract<ExtensionToHostMessage, { type: 'overlayConflict' }>

export function buildOverlayConflictMessage(
  tabId: number,
  conflictingHostId: string,
  targetId?: string,
): OverlayConflictMessage {
  const normalizedTargetId = normalizeTargetId(targetId)
  return {
    type: 'overlayConflict',
    tabId,
    ...(normalizedTargetId ? { targetId: normalizedTargetId } : {}),
    conflictingHostId,
  }
}
