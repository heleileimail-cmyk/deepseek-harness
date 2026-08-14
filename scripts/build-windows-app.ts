/**
 * Build the self-contained Windows x64 portable desktop distribution.
 * @module scripts/build-windows-app
 */

import { existsSync, statSync } from 'node:fs'
import { copyFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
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
  runDesktopPnpm,
  sha256File,
  verifyDesktopRuntime,
} from './desktop-runtime.js'

const PREFIX = 'build-windows-app'
const DEFAULT_ELECTRON_VERSION = '43.4.0'
const ROOT = DESKTOP_ROOT
const ARTIFACT_ROOT = resolve(ROOT, '.artifacts/desktop')
const DEPLOY_ROOT = join(ARTIFACT_ROOT, 'runtime-deploy')
const RUNTIME = join(ARTIFACT_ROOT, 'windows-runtime')
const SHELL_ROOT = join(ARTIFACT_ROOT, 'windows-shell')
const BUILDER_OUTPUT = join(ARTIFACT_ROOT, 'electron-builder-output')
const APP_SOURCE = resolve(ROOT, 'native/desktop-app/windows/main.cjs')
const ICON_SOURCE = resolve(ROOT, 'native/desktop-app/windows/icon.png')
const PRODUCT_FILE = 'DeepSeek-Harness-Windows-x64.exe'

interface BuildOptions {
  electronVersion: string
  nodeVersion: string
  skipBuild: boolean
}

function usage(): string {
  return [
    'Usage: pnpm run package:windows -- [options]',
    '',
    '  --skip-build                  reuse current lib/ and apps/web/dist artifacts',
    `  --node-version=<version>      official Node.js version to bundle (default ${DEFAULT_DESKTOP_NODE_VERSION})`,
    `  --electron-version=<version>  Electron shell version (default ${DEFAULT_ELECTRON_VERSION})`,
    '  --help                        print this help',
  ].join('\n')
}

function parseOptions(): BuildOptions {
  const forwardedArgs = process.argv.slice(2)
  if (forwardedArgs[0] === '--') forwardedArgs.shift()
  const { values } = parseArgs({
    args: forwardedArgs,
    options: {
      'skip-build': { type: 'boolean', default: false },
      'node-version': { type: 'string', default: DEFAULT_DESKTOP_NODE_VERSION },
      'electron-version': { type: 'string', default: DEFAULT_ELECTRON_VERSION },
      'help': { type: 'boolean', default: false },
    },
  })
  if (values.help) {
    console.log(usage())
    process.exit(0)
  }
  if (!/^v22\.\d+\.\d+$/.test(values['node-version'])) {
    throw new Error(`build-windows-app: --node-version must be an exact Node.js 22 release, got ${JSON.stringify(values['node-version'])}.`)
  }
  if (!/^\d+\.\d+\.\d+$/.test(values['electron-version'])) {
    throw new Error(`build-windows-app: --electron-version must be exact, got ${JSON.stringify(values['electron-version'])}.`)
  }
  return {
    skipBuild: values['skip-build'],
    nodeVersion: values['node-version'],
    electronVersion: values['electron-version'],
  }
}

function assertHost(): void {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    throw new Error(`build-windows-app: Windows x64 host required, got ${process.platform}-${process.arch}.`)
  }
}

/** Download and verify the official Windows Node.js archive. */
async function prepareNode(nodeVersion: string): Promise<string> {
  const platformName = `node-${nodeVersion}-win-x64`
  const archiveName = `${platformName}.zip`
  const cache = resolve(ROOT, '.cache/dsh-desktop')
  const archive = join(cache, archiveName)
  const extracted = join(cache, platformName)
  await mkdir(cache, { recursive: true })
  const releaseBase = `https://nodejs.org/dist/${nodeVersion}`
  const checksums = (await fetchDesktopBuffer(PREFIX, `${releaseBase}/SHASUMS256.txt`)).toString('utf8')
  const checksumLine = checksums.split('\n').find(line => line.endsWith(`  ${archiveName}`))
  if (checksumLine === undefined) throw new Error(`build-windows-app: ${archiveName} is absent from Node.js SHASUMS256.txt.`)
  const expected = checksumLine.split(/\s+/)[0]
  if (expected === undefined) throw new Error(`build-windows-app: malformed checksum line for ${archiveName}.`)
  if (!existsSync(archive) || await sha256File(archive) !== expected) {
    console.log(`build-windows-app: downloading ${releaseBase}/${archiveName}`)
    await writeFile(archive, await fetchDesktopBuffer(PREFIX, `${releaseBase}/${archiveName}`))
  }
  const actual = await sha256File(archive)
  if (actual !== expected) throw new Error(`build-windows-app: checksum mismatch for ${archiveName}: expected ${expected}, got ${actual}.`)
  await rm(extracted, { recursive: true, force: true })
  await mkdir(extracted, { recursive: true })
  await runDesktopCommand(PREFIX, 'extract Node.js', 'tar', ['-xf', archive, '--strip-components=1', '-C', extracted])
  return extracted
}

async function writeRuntimeLaunchers(runtimeBin: string): Promise<void> {
  const node = '@"%~dp0..\\node\\node.exe" %*\r\n'
  const dsh = '@"%~dp0..\\node\\node.exe" "%~dp0..\\dsh\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" %*\r\n'
  const pnpm = '@"%~dp0..\\node\\node.exe" "%~dp0..\\dsh\\node_modules\\pnpm\\bin\\pnpm.cjs" %*\r\n'
  await Promise.all([
    writeFile(join(runtimeBin, 'node.cmd'), node),
    writeFile(join(runtimeBin, 'dsh.cmd'), dsh),
    writeFile(join(runtimeBin, 'pnpm.cmd'), pnpm),
  ])
}

async function assembleRuntime(nodeRoot: string): Promise<void> {
  const bundledNode = join(RUNTIME, 'node')
  const bundledDsh = join(RUNTIME, 'dsh')
  const runtimeBin = join(RUNTIME, 'bin')
  await Promise.all([mkdir(bundledNode, { recursive: true }), mkdir(runtimeBin, { recursive: true })])
  await cp(DEPLOY_ROOT, bundledDsh, { recursive: true })
  await Promise.all([
    copyFile(join(nodeRoot, 'node.exe'), join(bundledNode, 'node.exe')),
    copyFile(join(nodeRoot, 'LICENSE'), join(bundledNode, 'LICENSE')),
    copyFile(resolve(ROOT, 'LICENSE'), join(RUNTIME, 'LICENSE.txt')),
    copyFile(resolve(ROOT, 'THIRD_PARTY_NOTICES.md'), join(RUNTIME, 'THIRD_PARTY_NOTICES.md')),
  ])
  await writeRuntimeLaunchers(runtimeBin)
}

async function writeBuilderProject(electronVersion: string): Promise<void> {
  const rootManifest = JSON.parse(await readFile(resolve(ROOT, 'package.json'), 'utf8')) as { version?: string }
  if (rootManifest.version === undefined) throw new Error('build-windows-app: root package version is missing.')
  await mkdir(SHELL_ROOT, { recursive: true })
  await Promise.all([
    copyFile(APP_SOURCE, join(SHELL_ROOT, 'main.cjs')),
    copyFile(ICON_SOURCE, join(SHELL_ROOT, 'icon.png')),
  ])
  const manifest = {
    name: 'deepseek-harness-desktop',
    version: rootManifest.version,
    private: true,
    main: 'main.cjs',
    license: 'MIT',
  }
  await writeFile(join(SHELL_ROOT, 'package.json'), `${JSON.stringify(manifest, undefined, 2)}\n`)
  const config = {
    appId: 'ai.deepseek.harness.desktop',
    productName: DESKTOP_PRODUCT_NAME,
    electronVersion,
    asar: true,
    compression: 'maximum',
    npmRebuild: false,
    directories: { output: BUILDER_OUTPUT },
    files: ['main.cjs', 'package.json'],
    extraResources: [{ from: RUNTIME, to: 'runtime' }],
    win: {
      target: [{ target: 'portable', arch: ['x64'] }],
      artifactName: PRODUCT_FILE,
      icon: join(SHELL_ROOT, 'icon.png'),
      requestedExecutionLevel: 'asInvoker',
    },
  }
  await writeFile(join(SHELL_ROOT, 'electron-builder.json'), `${JSON.stringify(config, undefined, 2)}\n`)
}

async function packageApp(): Promise<string> {
  await runDesktopPnpm(PREFIX, 'package portable executable', [
    'exec',
    'electron-builder',
    '--projectDir',
    SHELL_ROOT,
    '--config',
    join(SHELL_ROOT, 'electron-builder.json'),
    '--win',
    'portable',
    '--x64',
  ])
  const built = join(BUILDER_OUTPUT, PRODUCT_FILE)
  if (!existsSync(built)) throw new Error(`build-windows-app: electron-builder did not create ${built}.`)
  const product = join(ARTIFACT_ROOT, PRODUCT_FILE)
  await copyFile(built, product)
  await writeFile(
    join(ARTIFACT_ROOT, 'SHA256SUMS-windows-x64.txt'),
    `${await sha256File(product)}  ${basename(product)}\n`,
  )
  return product
}

async function main(): Promise<void> {
  const options = parseOptions()
  assertHost()
  await prepareDesktopRepository(options.skipBuild, PREFIX)
  await deployDesktopRuntime({ artifactRoot: ARTIFACT_ROOT, deployRoot: DEPLOY_ROOT, prefix: PREFIX })
  const nodeRoot = await prepareNode(options.nodeVersion)
  await assembleRuntime(nodeRoot)
  await verifyDesktopRuntime({
    node: join(RUNTIME, 'node/node.exe'),
    cli: join(RUNTIME, 'dsh/node_modules/@deepseek-ai/dsh/lib/bin.js'),
    home: join(ARTIFACT_ROOT, 'verification-home'),
    workspace: join(ARTIFACT_ROOT, 'verification-workspace'),
    runtimeBin: join(RUNTIME, 'bin'),
    prefix: PREFIX,
  })
  await writeBuilderProject(options.electronVersion)
  const product = await packageApp()
  console.log(`build-windows-app: product: ${product} (${(statSync(product).size / (1024 * 1024)).toFixed(1)} MB)`)
  console.log(`  ${join(ARTIFACT_ROOT, 'SHA256SUMS-windows-x64.txt')}`)
}

await main()
