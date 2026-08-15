/**
 * Build the self-contained macOS desktop distribution. The product combines a
 * native Swift/WebKit shell, an official Node.js runtime, and a symlink-free
 * production deployment of the browser application.
 * @module scripts/build-macos-app
 */

import { existsSync, statSync } from 'node:fs'
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  DEFAULT_DESKTOP_NODE_VERSION,
  DESKTOP_PRODUCT_NAME,
  DESKTOP_ROOT,
  deployDesktopRuntime,
  fetchDesktopBuffer,
  prepareDesktopRepository,
  runDesktopCommand,
  sha256File,
  verifyDesktopRuntime,
} from './desktop-runtime.js'

const PREFIX = 'build-macos-app'
const MAC_ARCH = process.arch === 'x64' ? 'x64' : 'arm64'
const SWIFT_ARCH = MAC_ARCH === 'x64' ? 'x86_64' : 'arm64'
const ROOT = DESKTOP_ROOT
const PRODUCT_NAME = DESKTOP_PRODUCT_NAME
const DEFAULT_NODE_VERSION = DEFAULT_DESKTOP_NODE_VERSION
const ARTIFACT_ROOT = resolve(ROOT, '.artifacts/desktop')
const DEPLOY_ROOT = join(ARTIFACT_ROOT, 'runtime-deploy')
const APP_BUNDLE = join(ARTIFACT_ROOT, `${PRODUCT_NAME}.app`)
const CONTENTS = join(APP_BUNDLE, 'Contents')
const RESOURCES = join(CONTENTS, 'Resources')
const RUNTIME = join(RESOURCES, 'runtime')
const APP_SOURCE = resolve(ROOT, 'native/desktop-app/macos/App.swift')
const INFO_PLIST_SOURCE = resolve(ROOT, 'native/desktop-app/macos/Info.plist')
const ICON_SOURCE = resolve(ROOT, 'native/desktop-app/icon.svg')

interface BuildOptions {
  skipBuild: boolean
  nodeVersion: string
}

function usage(): string {
  return [
    'Usage: pnpm run package:macos -- [options]',
    '',
    '  --skip-build              reuse current lib/ and apps/web/dist artifacts',
    `  --node-version=<version>  official Node.js version to bundle (default ${DEFAULT_NODE_VERSION})`,
    '  --help                    print this help',
  ].join('\n')
}

function parseOptions(): BuildOptions {
  const forwardedArgs = process.argv.slice(2)
  if (forwardedArgs[0] === '--') forwardedArgs.shift()
  const { values } = parseArgs({
    args: forwardedArgs,
    options: {
      'skip-build': { type: 'boolean', default: false },
      'node-version': { type: 'string', default: DEFAULT_NODE_VERSION },
      'help': { type: 'boolean', default: false },
    },
  })
  if (values.help) {
    console.log(usage())
    process.exit(0)
  }
  if (!/^v22\.\d+\.\d+$/.test(values['node-version'])) {
    throw new Error(`build-macos-app: --node-version must be an exact Node.js 22 release, got ${JSON.stringify(values['node-version'])}.`)
  }
  return { skipBuild: values['skip-build'], nodeVersion: values['node-version'] }
}

function assertHost(): void {
  if (process.platform !== 'darwin' || (process.arch !== 'arm64' && process.arch !== 'x64')) {
    throw new Error(`build-macos-app: macOS arm64 or x64 host required, got ${process.platform}-${process.arch}.`)
  }
}

/** Download the official Node.js archive, verify its published SHA-256, and extract it. */
async function prepareNode(nodeVersion: string): Promise<string> {
  const platformName = `node-${nodeVersion}-darwin-${MAC_ARCH}`
  const archiveName = `${platformName}.tar.gz`
  const cache = resolve(ROOT, '.cache/dsh-desktop')
  const archive = join(cache, archiveName)
  const extracted = join(cache, platformName)
  await mkdir(cache, { recursive: true })
  const releaseBase = `https://nodejs.org/dist/${nodeVersion}`
  const checksums = (await fetchDesktopBuffer(PREFIX, `${releaseBase}/SHASUMS256.txt`)).toString('utf8')
  const checksumLine = checksums.split('\n').find(line => line.endsWith(`  ${archiveName}`))
  if (checksumLine === undefined) throw new Error(`build-macos-app: ${archiveName} is absent from Node.js SHASUMS256.txt.`)
  const expected = checksumLine.split(/\s+/)[0]
  if (expected === undefined) throw new Error(`build-macos-app: malformed checksum line for ${archiveName}.`)
  if (!existsSync(archive) || await sha256File(archive) !== expected) {
    console.log(`build-macos-app: downloading ${releaseBase}/${archiveName}`)
    await writeFile(archive, await fetchDesktopBuffer(PREFIX, `${releaseBase}/${archiveName}`))
  }
  const actual = await sha256File(archive)
  if (actual !== expected) throw new Error(`build-macos-app: checksum mismatch for ${archiveName}: expected ${expected}, got ${actual}.`)
  await rm(extracted, { recursive: true, force: true })
  await mkdir(extracted, { recursive: true })
  await runDesktopCommand(PREFIX, 'extract Node.js', 'tar', ['-xzf', archive, '--strip-components=1', '-C', extracted])
  return extracted
}

function versionFields(version: string): { short: string; build: string } {
  const match = /^(\d+\.\d+\.\d+)(?:-rc\.(\d+))?$/.exec(version)
  if (match === null || match[1] === undefined) {
    throw new Error(`build-macos-app: root version ${JSON.stringify(version)} cannot be represented in Info.plist.`)
  }
  return { short: match[1], build: match[2] ?? '1' }
}

async function assembleApp(nodeRoot: string): Promise<void> {
  const macOS = join(CONTENTS, 'MacOS')
  const bundledNode = join(RUNTIME, 'node')
  const bundledDsh = join(RUNTIME, 'dsh')
  const runtimeBin = join(RUNTIME, 'bin')
  await Promise.all([mkdir(macOS, { recursive: true }), mkdir(bundledNode, { recursive: true }), mkdir(runtimeBin, { recursive: true })])
  await cp(DEPLOY_ROOT, bundledDsh, { recursive: true })
  await Promise.all([
    copyFile(resolve(ROOT, 'LICENSE'), join(RESOURCES, 'LICENSE.txt')),
    copyFile(resolve(ROOT, 'THIRD_PARTY_NOTICES.md'), join(RESOURCES, 'THIRD_PARTY_NOTICES.md')),
  ])
  await mkdir(join(bundledNode, 'bin'), { recursive: true })
  await copyFile(join(nodeRoot, 'bin/node'), join(bundledNode, 'bin/node'))
  await copyFile(join(nodeRoot, 'LICENSE'), join(bundledNode, 'LICENSE'))
  await chmod(join(bundledNode, 'bin/node'), 0o755)
  await writeRuntimeLaunchers(runtimeBin)

  const rootManifest = JSON.parse(await readFile(resolve(ROOT, 'package.json'), 'utf8')) as { version?: string }
  if (rootManifest.version === undefined) throw new Error('build-macos-app: root package version is missing.')
  const versions = versionFields(rootManifest.version)
  const plist = (await readFile(INFO_PLIST_SOURCE, 'utf8'))
    .replace('__SHORT_VERSION__', versions.short)
    .replace('__BUILD_VERSION__', versions.build)
  await writeFile(join(CONTENTS, 'Info.plist'), plist)

  await runDesktopCommand(PREFIX, 'compile native shell', 'xcrun', [
    'swiftc',
    '-parse-as-library',
    '-O',
    '-target',
    `${SWIFT_ARCH}-apple-macos13.0`,
    '-framework',
    'AppKit',
    '-framework',
    'WebKit',
    APP_SOURCE,
    '-o',
    join(macOS, 'DeepSeekHarness'),
  ])
  await buildIcon()
}

async function writeRuntimeLaunchers(runtimeBin: string): Promise<void> {
  const preamble = '#!/bin/sh\nset -eu\nBIN_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"\nRUNTIME_DIR="$(dirname "$BIN_DIR")"\n'
  const dsh = `${preamble}exec "$RUNTIME_DIR/node/bin/node" "$RUNTIME_DIR/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js" "$@"\n`
  const pnpm = `${preamble}exec "$RUNTIME_DIR/node/bin/node" "$RUNTIME_DIR/dsh/node_modules/pnpm/bin/pnpm.cjs" "$@"\n`
  await Promise.all([
    writeFile(join(runtimeBin, 'dsh'), dsh),
    writeFile(join(runtimeBin, 'pnpm'), pnpm),
  ])
  await Promise.all([chmod(join(runtimeBin, 'dsh'), 0o755), chmod(join(runtimeBin, 'pnpm'), 0o755)])
}

async function buildIcon(): Promise<void> {
  const work = join(ARTIFACT_ROOT, 'icon-work')
  const preview = join(work, 'preview')
  const iconset = join(work, 'AppIcon.iconset')
  await rm(work, { recursive: true, force: true })
  await Promise.all([mkdir(preview, { recursive: true }), mkdir(iconset, { recursive: true })])
  await runDesktopCommand(PREFIX, 'render app icon', 'qlmanage', ['-t', '-s', '1024', '-o', preview, ICON_SOURCE])
  const sourcePng = join(preview, `${basename(ICON_SOURCE)}.png`)
  const entries: Array<[string, number]> = [
    ['icon_16x16.png', 16],
    ['icon_16x16@2x.png', 32],
    ['icon_32x32.png', 32],
    ['icon_32x32@2x.png', 64],
    ['icon_128x128.png', 128],
    ['icon_128x128@2x.png', 256],
    ['icon_256x256.png', 256],
    ['icon_256x256@2x.png', 512],
    ['icon_512x512.png', 512],
    ['icon_512x512@2x.png', 1024],
  ]
  for (const [name, size] of entries) {
    await runDesktopCommand(PREFIX, `render ${name}`, 'sips', ['-z', String(size), String(size), sourcePng, '--out', join(iconset, name)])
  }
  await runDesktopCommand(PREFIX, 'compile app icon', 'iconutil', ['-c', 'icns', iconset, '-o', join(RESOURCES, 'AppIcon.icns')])
}

async function verifyBundledRuntime(): Promise<void> {
  await verifyDesktopRuntime({
    node: join(RUNTIME, 'node/bin/node'),
    cli: join(RUNTIME, 'dsh/node_modules/@deepseek-ai/dsh/lib/bin.js'),
    home: join(ARTIFACT_ROOT, 'verification-home'),
    workspace: join(ARTIFACT_ROOT, 'verification-workspace'),
    runtimeBin: join(RUNTIME, 'bin'),
    prefix: PREFIX,
  })
}

async function signAndPackage(): Promise<string[]> {
  await runDesktopCommand(PREFIX, 'ad-hoc sign app', 'codesign', ['--force', '--deep', '--sign', '-', '--timestamp=none', APP_BUNDLE])
  await runDesktopCommand(PREFIX, 'verify app signature', 'codesign', ['--verify', '--deep', '--strict', APP_BUNDLE])
  const zip = join(ARTIFACT_ROOT, `DeepSeek-Harness-macos-${MAC_ARCH}.zip`)
  const dmg = join(ARTIFACT_ROOT, `DeepSeek-Harness-macos-${MAC_ARCH}.dmg`)
  await runDesktopCommand(PREFIX, 'create ZIP', 'ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', APP_BUNDLE, zip])
  await createDiskImage(dmg)
  const products = [dmg, zip]
  const checksums = await Promise.all(products.map(async path => `${await sha256File(path)}  ${basename(path)}`))
  await writeFile(join(ARTIFACT_ROOT, `SHA256SUMS-macos-${MAC_ARCH}.txt`), `${checksums.join('\n')}\n`)
  return products
}

async function createDiskImage(dmg: string): Promise<void> {
  const attempts = 3
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await runDesktopCommand(PREFIX, `create DMG (attempt ${attempt}/${attempts})`, 'hdiutil', [
        'create',
        '-volname',
        PRODUCT_NAME,
        '-srcfolder',
        APP_BUNDLE,
        '-ov',
        '-format',
        'UDZO',
        dmg,
      ])
      return
    } catch (error) {
      if (attempt === attempts) throw error
      await rm(dmg, { force: true })
      const delayMs = attempt * 5_000
      console.warn(`build-macos-app: DMG creation failed; retrying in ${delayMs / 1_000}s.`)
      await new Promise(resolveDelay => setTimeout(resolveDelay, delayMs))
    }
  }
}

async function main(): Promise<void> {
  const options = parseOptions()
  assertHost()
  await prepareDesktopRepository(options.skipBuild, PREFIX)
  await deployDesktopRuntime({ artifactRoot: ARTIFACT_ROOT, deployRoot: DEPLOY_ROOT, prefix: PREFIX })
  const nodeRoot = await prepareNode(options.nodeVersion)
  await assembleApp(nodeRoot)
  await verifyBundledRuntime()
  const products = await signAndPackage()
  console.log('build-macos-app: products:')
  for (const product of products) {
    console.log(`  ${product} (${(statSync(product).size / (1024 * 1024)).toFixed(1)} MB)`)
  }
  console.log(`  ${join(ARTIFACT_ROOT, `SHA256SUMS-macos-${MAC_ARCH}.txt`)}`)
}

await main()
