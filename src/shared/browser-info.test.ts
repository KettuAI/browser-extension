import { describe, expect, it } from 'vitest'
import { detectBrowserInfoFromNavigator } from './browser-info'

describe('detectBrowserInfoFromNavigator', () => {
  it('识别 Edge、Opera、Vivaldi、Brave 等明确正向品牌信号', () => {
    expect(
      detectBrowserInfoFromNavigator({
        userAgent: 'Mozilla/5.0 Chrome/136.0.0.0 Safari/537.36 Edg/136.0.1.2',
      }),
    ).toEqual({
      browserId: 'edge',
      name: 'Microsoft Edge',
      version: '136.0.1.2',
    })

    expect(
      detectBrowserInfoFromNavigator({
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36 OPR/119.0.0.0',
      }),
    ).toEqual({
      browserId: 'opera',
      name: 'Opera',
      version: '119.0.0.0',
    })

    expect(
      detectBrowserInfoFromNavigator({
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
        userAgentData: {
          brands: [
            { brand: 'Not-A.Brand', version: '99' },
            { brand: 'Chromium', version: '134' },
            { brand: 'Vivaldi', version: '7.1' },
          ],
        },
      }),
    ).toEqual({
      browserId: 'vivaldi',
      name: 'Vivaldi',
      version: '7.1',
    })

    expect(
      detectBrowserInfoFromNavigator({
        userAgent: 'Mozilla/5.0 Chrome/135.0.0.0 Safari/537.36',
        brave: {},
      }),
    ).toEqual({
      browserId: 'brave',
      name: 'Brave',
      version: '135.0.0.0',
    })
  })

  it('区分真实 Google Chrome 与仅暴露 Chromium 品牌的衍生浏览器', () => {
    expect(
      detectBrowserInfoFromNavigator({
        userAgent: 'Mozilla/5.0 Chrome/136.0.7103.49 Safari/537.36',
        userAgentData: {
          brands: [
            { brand: 'Chromium', version: '136' },
            { brand: 'Google Chrome', version: '136' },
            { brand: 'Not.A/Brand', version: '99' },
          ],
        },
      }),
    ).toEqual({
      browserId: 'chrome',
      name: 'Google Chrome',
      version: '136.0.7103.49',
    })

    // Vivaldi / Arc / Chromium 隐藏品牌时 userAgentData.brands 仅含 Chromium，不再误报 Google Chrome。
    expect(
      detectBrowserInfoFromNavigator({
        userAgent: 'Mozilla/5.0 Chrome/134.0.6998.178 Safari/537.36',
        userAgentData: {
          brands: [
            { brand: 'Chromium', version: '134' },
            { brand: 'Not:A-Brand', version: '24' },
          ],
        },
      }),
    ).toEqual({
      name: 'Chromium',
      version: '134.0.6998.178',
    })
  })

  it('无 userAgentData 时回退原有 UA 逻辑', () => {
    expect(
      detectBrowserInfoFromNavigator({
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
      }),
    ).toEqual({
      name: 'Google Chrome',
      version: '134.0.0.0',
    })

    expect(
      detectBrowserInfoFromNavigator({
        userAgent: 'Mozilla/5.0 Safari/537.36',
      }),
    ).toEqual({
      name: 'Chromium',
      version: '0',
    })
  })
})
