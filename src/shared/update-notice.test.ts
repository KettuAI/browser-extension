import { describe, expect, it } from 'vitest'
import {
  compareSemver,
  normalizeVersionLabel,
  parseSemverTriplet,
  shouldShowExtensionUpdate,
} from './update-notice'

describe('parseSemverTriplet', () => {
  it('parses valid 3-segment numeric versions with optional leading v', () => {
    expect(parseSemverTriplet('0.1.3')).toEqual([0, 1, 3])
    expect(parseSemverTriplet('v0.1.3')).toEqual([0, 1, 3])
    expect(parseSemverTriplet('  V1.20.300  ')).toEqual([1, 20, 300])
    expect(parseSemverTriplet('0.0.0')).toEqual([0, 0, 0])
  })

  it('rejects malformed, pre-release, non-triplet, or leading-zero versions', () => {
    expect(parseSemverTriplet('')).toBeNull()
    expect(parseSemverTriplet('   ')).toBeNull()
    expect(parseSemverTriplet(null)).toBeNull()
    expect(parseSemverTriplet(undefined)).toBeNull()
    expect(parseSemverTriplet('0.1')).toBeNull()
    expect(parseSemverTriplet('0.1.3.4')).toBeNull()
    expect(parseSemverTriplet('0.1.4-beta.1')).toBeNull()
    expect(parseSemverTriplet('0.1.4+build.2')).toBeNull()
    expect(parseSemverTriplet('01.2.3')).toBeNull()
    expect(parseSemverTriplet('1.02.3')).toBeNull()
    expect(parseSemverTriplet('1.2.03')).toBeNull()
    expect(parseSemverTriplet('-1.0.0')).toBeNull()
    expect(parseSemverTriplet('latest')).toBeNull()
    expect(parseSemverTriplet('vv0.1.3')).toBeNull()
  })
})

describe('compareSemver', () => {
  it('compares major, minor, and patch segments numerically', () => {
    expect(compareSemver('0.1.3', '0.1.1')).toBe(1)
    expect(compareSemver('0.1.10', '0.1.2')).toBe(1)
    expect(compareSemver('0.2.0', '0.1.99')).toBe(1)
    expect(compareSemver('1.0.0', '0.99.99')).toBe(1)
    expect(compareSemver('v0.1.3', '0.1.3')).toBe(0)
    expect(compareSemver('0.1.1', '0.1.3')).toBe(-1)
    expect(compareSemver('0.1.9', '0.2.0')).toBe(-1)
  })

  it('returns null if either side is not a valid 3-segment semver', () => {
    expect(compareSemver('0.1.4-rc.1', '0.1.3')).toBeNull()
    expect(compareSemver('0.1.4', '0.1')).toBeNull()
    expect(compareSemver('invalid', '0.1.3')).toBeNull()
  })
})

describe('normalizeVersionLabel', () => {
  it('strips an optional leading v and preserves clean semver output', () => {
    expect(normalizeVersionLabel('v0.1.3')).toBe('0.1.3')
    expect(normalizeVersionLabel(' 0.1.3 ')).toBe('0.1.3')
  })
})

describe('shouldShowExtensionUpdate', () => {
  const releaseUrl = 'https://github.com/KettuAI/browser-extension/releases/tag/v0.1.3'

  it('returns true only when latestVersion is strictly newer and no store update_url exists', () => {
    expect(
      shouldShowExtensionUpdate('0.1.1', { latestVersion: '0.1.3', releaseUrl }, false),
    ).toBe(true)
    expect(
      shouldShowExtensionUpdate('0.1.2', { latestVersion: '0.1.10', releaseUrl }, false),
    ).toBe(true)
    expect(
      shouldShowExtensionUpdate('0.1.1', { latestVersion: 'v0.1.3', releaseUrl }, false),
    ).toBe(true)
  })

  it('returns false when manifest.update_url is present (store-managed install)', () => {
    expect(
      shouldShowExtensionUpdate('0.1.1', { latestVersion: '0.1.3', releaseUrl }, true),
    ).toBe(false)
  })

  it('returns false when updateInfo is absent or latestVersion is equal, older, or invalid', () => {
    expect(shouldShowExtensionUpdate('0.1.1', null, false)).toBe(false)
    expect(shouldShowExtensionUpdate('0.1.1', undefined, false)).toBe(false)
    expect(
      shouldShowExtensionUpdate('0.1.3', { latestVersion: '0.1.3', releaseUrl }, false),
    ).toBe(false)
    expect(
      shouldShowExtensionUpdate('0.1.4', { latestVersion: '0.1.3', releaseUrl }, false),
    ).toBe(false)
    expect(
      shouldShowExtensionUpdate('0.1.1', { latestVersion: '0.1.3-beta.1', releaseUrl }, false),
    ).toBe(false)
    expect(
      shouldShowExtensionUpdate('0.1.1', { latestVersion: '0.2', releaseUrl }, false),
    ).toBe(false)
    expect(
      shouldShowExtensionUpdate('0.1.1', { latestVersion: '', releaseUrl }, false),
    ).toBe(false)
    expect(
      shouldShowExtensionUpdate('bad-ver', { latestVersion: '0.1.3', releaseUrl }, false),
    ).toBe(false)
  })
})
