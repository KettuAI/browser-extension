// Pure semver comparison and visibility helpers for the popup extension update notice.

import type { ExtExtensionUpdateInfo } from './protocol'

const STRICT_SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/i

export type SemverTriplet = readonly [major: number, minor: number, patch: number]

/**
 * Parses a strict 3-segment numeric semver string (optional leading "v"),
 * rejecting pre-release tags, build metadata, leading zeroes, and non-triplet versions.
 */
export function parseSemverTriplet(raw: string | null | undefined): SemverTriplet | null {
  if (typeof raw !== 'string') return null
  const match = STRICT_SEMVER_RE.exec(raw.trim())
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null
  }
  return [major, minor, patch]
}

/**
 * Formats a version string without a leading "v" for consistent "vX.Y.Z" display.
 */
export function normalizeVersionLabel(raw: string): string {
  const parsed = parseSemverTriplet(raw)
  if (parsed) return `${parsed[0]}.${parsed[1]}.${parsed[2]}`
  return raw.trim().replace(/^v/i, '')
}

/**
 * Compares two strict 3-segment semver strings.
 * Returns 1 if a > b, -1 if a < b, 0 if equal, or null if either version is invalid.
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
  const pa = parseSemverTriplet(a)
  const pb = parseSemverTriplet(b)
  if (!pa || !pb) return null
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1
  }
  return 0
}

/**
 * Determines whether the popup should display the quiet extension update notice.
 * Store-installed extensions (manifest.update_url present) auto-update via the browser store
 * and never show the unpacked update bar.
 */
export function shouldShowExtensionUpdate(
  currentVersion: string,
  updateInfo: ExtExtensionUpdateInfo | null | undefined,
  hasStoreUpdateUrl: boolean,
): boolean {
  if (hasStoreUpdateUrl) return false
  if (!updateInfo || typeof updateInfo.latestVersion !== 'string') return false
  const cmp = compareSemver(updateInfo.latestVersion, currentVersion)
  return cmp !== null && cmp > 0
}
