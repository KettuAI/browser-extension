// Builds the Kettu MV3 browser extension for Chrome and Edge.
// Modes:
//   --dev     (default) includes the deterministic public key with sourcemaps for local dev.
//   --release builds minified unpacked-install zips WITH the deterministic public key so direct
//             downloads loaded via "Load unpacked" keep the trusted Native Messaging ID.
//   --store   strips the "key" field and packages a zip for Chrome Web Store / Edge Add-ons upload.

import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const args = new Set(process.argv.slice(2))
const isStore = args.has('--store')
const isRelease = args.has('--release')
const isProductionBundle = isStore || isRelease

// Public SPKI key for unpacked local development only (no private key is stored anywhere).
// Derived extension ID: icabonnjfbldjdjdlidaagfclkhgakhe
const DEV_PUBLIC_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAtFrh2hCX6N/Fo8BIgZaV0dNtwboWJCUQi4GPQspjOFEOeZJ5NBLWR9oP51fK/igudi73ZafSzU2txMEz5WuQjcBXhvFbtFQIAoDmBdshncgAHlAcGvn3jb02i8+8UMCKlqLJca4wuex2NFqGAgq9+VkH83wBbhr0L3kFgpp98oEdDhcBcsBdZH0kJzobYcXAaGKgc7ITUSPvs1ZbzTJTrZ1TSFXc4oZxXwdWvmz+cjZ/2yR+edy+p/xKvF6HMK5UFChZM1Yp6UbjXxwMqol9LtGuxC2qOAqqOiKd/ZbCSEQ7SWt5/p+5SmxC3mPp94iyhZyyKgkPdY7WQ7h2T7qwYwIDAQAB'

function buildManifest(includeDevKey) {
  const manifest = {
    manifest_version: 3,
    name: '__MSG_extName__',
    description: '__MSG_extDescription__',
    version: pkg.version,
    default_locale: 'en',
    minimum_chrome_version: '116',
    icons: {
      16: 'icons/16.png',
      32: 'icons/32.png',
      48: 'icons/48.png',
      128: 'icons/128.png',
    },
    action: {
      default_title: '__MSG_actionTitle__',
      default_popup: 'popup.html',
      default_icon: {
        16: 'icons/16.png',
        32: 'icons/32.png',
        48: 'icons/48.png',
        128: 'icons/128.png',
      },
    },
    background: {
      service_worker: 'background.js',
      type: 'module',
    },
    permissions: ['debugger', 'tabs', 'tabGroups', 'nativeMessaging', 'storage', 'alarms'],
  }
  if (includeDevKey) {
    manifest.key = DEV_PUBLIC_KEY
  }
  return manifest
}

async function bundleTo(outDir, includeDevKey) {
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })
  cpSync(path.join(root, 'public'), outDir, { recursive: true })

  await build({
    entryPoints: {
      background: path.join(root, 'src', 'background', 'service-worker.ts'),
      popup: path.join(root, 'src', 'popup', 'popup.ts'),
    },
    outdir: outDir,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'chrome116',
    sourcemap: !isProductionBundle,
    minify: isProductionBundle,
    define: {
      __KETTU_EXT_VERSION__: JSON.stringify(pkg.version),
    },
  })

  cpSync(path.join(root, 'src', 'popup', 'popup.html'), path.join(outDir, 'popup.html'))
  cpSync(path.join(root, 'src', 'popup', 'popup.css'), path.join(outDir, 'popup.css'))
  writeFileSync(
    path.join(outDir, 'manifest.json'),
    `${JSON.stringify(buildManifest(includeDevKey), null, 2)}\n`,
    'utf8',
  )
}

const distDir = path.join(root, 'dist')
await bundleTo(distDir, !isStore)
console.log(`Built ${isStore ? 'store' : isRelease ? 'release' : 'dev'} extension -> ${distDir}`)

if (isRelease) {
  const releaseDir = path.join(root, 'dist-release')
  mkdirSync(releaseDir, { recursive: true })
  for (const target of ['chrome', 'edge']) {
    const zipPath = path.join(releaseDir, `kettu-browser-connector-${pkg.version}-${target}.zip`)
    rmSync(zipPath, { force: true })
    execFileSync('zip', ['-qr', zipPath, '.'], { cwd: distDir, stdio: 'inherit' })
    console.log(`Packaged direct-install ${target} archive -> ${zipPath}`)
  }
}

if (isStore) {
  const storeDir = path.join(root, 'dist-store')
  mkdirSync(storeDir, { recursive: true })
  const zipPath = path.join(storeDir, `kettu-browser-connector-${pkg.version}-store.zip`)
  rmSync(zipPath, { force: true })
  execFileSync('zip', ['-qr', zipPath, '.'], { cwd: distDir, stdio: 'inherit' })
  console.log(`Packaged store upload archive -> ${zipPath}`)
}
