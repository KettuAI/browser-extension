// 结合 User-Agent Client Hints（navigator.userAgentData.brands）、浏览器特征属性与 UA，
// 为扩展握手与弹窗提供正向浏览器品牌辅助线索（不作为唯一身份依据，最终以桌面宿主进程识别为准）。

export interface UserAgentBrandHint {
  brand: string
  version?: string
}

export interface BrowserNavigatorHints {
  userAgent: string
  userAgentData?: {
    brands?: readonly UserAgentBrandHint[]
  }
  brave?: unknown
}

export type ReportedBrowserId = 'chrome' | 'edge' | 'brave' | 'vivaldi' | 'opera'

export interface DetectedBrowserInfo {
  /** 仅在命中明确正向品牌信号时提供规范化标识，泛化回落时省略。 */
  browserId?: ReportedBrowserId
  name: string
  version: string
}

function findBrand(
  brands: readonly UserAgentBrandHint[],
  matcher: (lowerBrand: string) => boolean,
): UserAgentBrandHint | undefined {
  return brands.find((entry) => {
    if (!entry || typeof entry.brand !== 'string') return false
    const lower = entry.brand.trim().toLowerCase()
    if (!lower || (lower.includes('not') && lower.includes('brand'))) return false
    return matcher(lower)
  })
}

export function detectBrowserInfoFromNavigator(hints: BrowserNavigatorHints): DetectedBrowserInfo {
  const ua = hints.userAgent ?? ''
  const brands = Array.isArray(hints.userAgentData?.brands) ? hints.userAgentData.brands : []
  const chromeMatch = ua.match(/Chrome\/([\d.]+)/)
  const chromeVersion = chromeMatch?.[1] ?? '0'

  const edgeUa = ua.match(/Edg\/([\d.]+)/)
  const edgeBrand = findBrand(brands, (b) => b.includes('microsoft edge') || b === 'edge')
  if (edgeUa || edgeBrand) {
    return {
      browserId: 'edge',
      name: 'Microsoft Edge',
      version: edgeUa?.[1] ?? (edgeBrand?.version || chromeVersion),
    }
  }

  const operaUa = ua.match(/OPR\/([\d.]+)/)
  const operaBrand = findBrand(brands, (b) => b === 'opera' || b.startsWith('opera '))
  if (operaUa || operaBrand) {
    return {
      browserId: 'opera',
      name: 'Opera',
      version: operaUa?.[1] ?? (operaBrand?.version || chromeVersion),
    }
  }

  const vivaldiUa = ua.match(/Vivaldi\/([\d.]+)/)
  const vivaldiBrand = findBrand(brands, (b) => b === 'vivaldi' || b.startsWith('vivaldi '))
  if (vivaldiUa || vivaldiBrand) {
    return {
      browserId: 'vivaldi',
      name: 'Vivaldi',
      version: vivaldiUa?.[1] ?? (vivaldiBrand?.version || chromeVersion),
    }
  }

  const braveBrand = findBrand(brands, (b) => b === 'brave' || b.startsWith('brave '))
  if (hints.brave || braveBrand) {
    return {
      browserId: 'brave',
      name: 'Brave',
      version: chromeVersion !== '0' ? chromeVersion : (braveBrand?.version ?? '0'),
    }
  }

  const googleChromeBrand = findBrand(brands, (b) => b === 'google chrome')
  if (googleChromeBrand) {
    return {
      browserId: 'chrome',
      name: 'Google Chrome',
      version: chromeVersion !== '0' ? chromeVersion : (googleChromeBrand.version ?? '0'),
    }
  }

  // 若运行环境提供了 userAgentData.brands 且仅含 Chromium 而无 Google Chrome，
  // 说明当前极可能是隐藏品牌的 Chromium 衍生浏览器（如 Vivaldi/Arc）或纯 Chromium，避免误报 Google Chrome。
  const chromiumBrand = findBrand(brands, (b) => b === 'chromium')
  if (chromiumBrand) {
    return {
      name: 'Chromium',
      version: chromeVersion !== '0' ? chromeVersion : (chromiumBrand.version ?? '0'),
    }
  }

  if (chromeMatch) {
    return { name: 'Google Chrome', version: chromeMatch[1] }
  }
  return { name: 'Chromium', version: '0' }
}
