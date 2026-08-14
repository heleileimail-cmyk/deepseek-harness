/**
 * Shared build helpers for self-contained desktop distributions.
 * @module scripts/desktop-runtime
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  chmod,
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { delimiter, dirname, join, resolve, sep } from 'node:path'

export const DESKTOP_ROOT = resolve(import.meta.dirname, '..')
export const DESKTOP_PRODUCT_NAME = 'DeepSeek Harness'
const DESKTOP_RUNTIME_PACKAGE = 'dsh-desktop-app-runtime'
export const DEFAULT_DESKTOP_NODE_VERSION = 'v22.22.3'
const DESKTOP_READY_PATTERN = /dsh web: (http:\/\/127\.0\.0\.1:\d+)/

const SOURCE_NODE_MODULES = resolve(DESKTOP_ROOT, 'native/desktop-app/node_modules')
const WORKSPACE_STATE = resolve(DESKTOP_ROOT, 'node_modules/.pnpm-workspace-state-v1.json')

export interface DesktopRuntimeLayout {
  artifactRoot: string
  deployRoot: string
  prefix: string
}

function printable(command: string, args: readonly string[]): string {
  return [command, ...args].map(part => (part.includes(' ') ? JSON.stringify(part) : part)).join(' ')
}

/** Run one command and reject with its exact failing invocation. */
export async function runDesktopCommand(
  prefix: string,
  label: string,
  command: string,
  args: string[],
  cwd = DESKTOP_ROOT,
): Promise<void> {
  const rendered = printable(command, args)
  console.log(`${prefix}: ${label}: ${rendered}`)
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: 'inherit',
      env: { ...process.env, CI: 'true' },
    })
    child.once('error', (error) => {
      reject(new Error(`${prefix}: ${label} failed to spawn: ${error.message} (${rendered})`))
    })
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolvePromise()
        return
      }
      const cause = code === null ? `signal ${signal ?? 'unknown'}` : `exit code ${String(code)}`
      reject(new Error(`${prefix}: ${label} failed (${cause}): ${rendered}`))
    })
  })
}

/** Run pnpm through its JavaScript entry so Windows never spawns a .cmd shim. */
export async function runDesktopPnpm(prefix: string, label: string, args: string[]): Promise<void> {
  const pnpmEntry = process.env.npm_execpath
  if (pnpmEntry !== undefined && existsSync(pnpmEntry)) {
    await runDesktopCommand(prefix, label, process.execPath, [pnpmEntry, ...args])
    return
  }
  if (process.platform === 'win32') {
    throw new Error(`${prefix}: npm_execpath is required on Windows; launch this build through pnpm run.`)
  }
  await runDesktopCommand(prefix, label, 'pnpm', args)
}

function assertSafeDesktopArtifactPath(path: string): void {
  if (path === DESKTOP_ROOT || DESKTOP_ROOT.startsWith(path + sep)) {
    throw new Error(`desktop-runtime: refusing to clear unsafe artifact path ${path}.`)
  }
}

export async function prepareDesktopRepository(skipBuild: boolean, prefix: string): Promise<void> {
  await runDesktopPnpm(prefix, 'runtime dependency closure', [
    'exec',
    'tsx',
    'scripts/verify-runtime-closure.ts',
    '--manifest',
    'native/desktop-app/package.json',
    '--require-direct-workspace-dependencies',
  ])
  if (skipBuild) {
    const required = [resolve(DESKTOP_ROOT, 'apps/cli/lib/bin.js'), resolve(DESKTOP_ROOT, 'apps/web/dist/index.html')]
    const missing = required.filter(path => !existsSync(path))
    if (missing.length > 0) {
      throw new Error(`${prefix}: --skip-build requires current artifacts; missing ${missing.join(', ')}.`)
    }
    console.log(`${prefix}: reusing current build artifacts (--skip-build)`)
    return
  }
  await runDesktopPnpm(prefix, 'repository build', ['run', 'build'])
}

/** Create a symlink-free, production-only runtime for a desktop package. */
export async function deployDesktopRuntime(layout: DesktopRuntimeLayout): Promise<void> {
  const { artifactRoot, deployRoot, prefix } = layout
  assertSafeDesktopArtifactPath(artifactRoot)
  await rm(artifactRoot, { recursive: true, force: true })
  await mkdir(artifactRoot, { recursive: true })
  const workspaceState = existsSync(WORKSPACE_STATE) ? await readFile(WORKSPACE_STATE, 'utf8') : undefined
  try {
    await runDesktopPnpm(prefix, 'production runtime deploy', [
      '--filter',
      DESKTOP_RUNTIME_PACKAGE,
      'deploy',
      '--legacy',
      '--prod',
      '--config.node-linker=hoisted',
      '--config.auto-install-peers=false',
      '--config.link-workspace-packages=true',
      deployRoot,
    ])
  } finally {
    // Legacy deploy records its production filter in the source workspace and
    // can make the next pnpm command prune developer dependencies.
    if (workspaceState !== undefined) await writeFile(WORKSPACE_STATE, workspaceState)
  }
  await restoreLegacyHoists(deployRoot, prefix)
  await materializeStagedLinks(deployRoot)
  await restorePtyHelperModes(deployRoot)
  const remaining = await findSymlink(deployRoot)
  if (remaining !== undefined) {
    throw new Error(`${prefix}: deployed runtime still contains symbolic link ${remaining}.`)
  }
}

/** Restore direct dependencies that pnpm's legacy hoister leaves beside the deploy source. */
async function restoreLegacyHoists(deployRoot: string, prefix: string): Promise<void> {
  const manifest = JSON.parse(await readFile(join(deployRoot, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>
  }
  const restored: string[] = []
  for (const dependency of Object.keys(manifest.dependencies ?? {}).sort()) {
    const destination = join(deployRoot, 'node_modules', dependency)
    if (existsSync(destination)) continue
    const source = join(SOURCE_NODE_MODULES, dependency)
    if (!existsSync(source)) {
      throw new Error(`${prefix}: deployed dependency ${dependency} is absent from ${destination} and ${source}.`)
    }
    await mkdir(dirname(destination), { recursive: true })
    const nestedNodeModules = join(source, 'node_modules')
    await cp(source, destination, {
      recursive: true,
      dereference: true,
      filter: path => path !== nestedNodeModules && !path.startsWith(nestedNodeModules + sep),
    })
    restored.push(dependency)
  }
  if (restored.length > 0) console.log(`${prefix}: restored legacy deploy hoists: ${restored.join(', ')}`)
}

/** Replace package links with files and remove generated command-link directories. */
async function materializeStagedLinks(deployRoot: string): Promise<void> {
  const nodeModules = join(deployRoot, 'node_modules')
  let link = await findSymlink(nodeModules)
  while (link !== undefined) {
    const segments = link.slice(nodeModules.length + 1).split(sep)
    const binIndex = segments.lastIndexOf('.bin')
    if (binIndex >= 0) {
      await rm(join(nodeModules, ...segments.slice(0, binIndex + 1)), { recursive: true, force: true })
      link = await findSymlink(nodeModules)
      continue
    }
    const source = await realpath(link)
    const nestedNodeModules = join(source, 'node_modules')
    await rm(link, { recursive: true, force: true })
    await cp(source, link, {
      recursive: true,
      dereference: true,
      filter: path => path !== nestedNodeModules && !path.startsWith(nestedNodeModules + sep),
    })
    link = await findSymlink(nodeModules)
  }
}

/** Return the first symbolic link below a directory. */
async function findSymlink(directory: string): Promise<string | undefined> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    const metadata = await lstat(path)
    if (metadata.isSymbolicLink()) return path
    if (metadata.isDirectory()) {
      const nested = await findSymlink(path)
      if (nested !== undefined) return nested
    }
  }
  return undefined
}

async function restorePtyHelperModes(directory: string): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      await restorePtyHelperModes(path)
      continue
    }
    if (process.platform !== 'win32' && entry.name === 'spawn-helper' && path.includes(`${sep}node-pty${sep}`)) {
      await chmod(path, 0o755)
    }
  }
}

export async function fetchDesktopBuffer(prefix: string, url: string): Promise<Buffer> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${prefix}: ${url} returned HTTP ${String(response.status)}.`)
  return Buffer.from(await response.arrayBuffer())
}

export async function sha256File(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

export interface RuntimeSmokeOptions {
  cli: string
  home: string
  node: string
  prefix: string
  runtimeBin: string
  workspace: string
}

/** Boot the exact copied runtime and require a valid Web application response. */
export async function verifyDesktopRuntime(options: RuntimeSmokeOptions): Promise<void> {
  const { cli, home, node, prefix, runtimeBin, workspace } = options
  await Promise.all([mkdir(home, { recursive: true }), mkdir(workspace, { recursive: true })])
  const child = spawn(node, [cli, 'web', '--port', '0'], {
    cwd: workspace,
    env: {
      ...process.env,
      DSH_HOME: home,
      NODE_USE_ENV_PROXY: '1',
      PATH: `${runtimeBin}${delimiter}${process.env.PATH ?? ''}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => { output += chunk })
  child.stderr.on('data', (chunk: string) => { output += chunk })
  try {
    const url = await new Promise<string>((resolvePromise, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error(`${prefix}: bundled runtime readiness timed out.\n${output}`))
      }, 45_000)
      const inspect = (): void => {
        const match = DESKTOP_READY_PATTERN.exec(output)
        if (match?.[1] === undefined) return
        clearTimeout(timeout)
        resolvePromise(match[1])
      }
      child.stdout.on('data', inspect)
      child.stderr.on('data', inspect)
      child.once('exit', (code, signal) => {
        clearTimeout(timeout)
        reject(new Error(`${prefix}: bundled runtime exited before readiness (${code === null ? `signal ${signal ?? 'unknown'}` : `code ${String(code)}`}).\n${output}`))
      })
    })
    const response = await fetch(url)
    const body = await response.text()
    if (!response.ok || !body.includes('window.__DSH_BOOT__')) {
      throw new Error(`${prefix}: bundled runtime returned HTTP ${String(response.status)} without the injected Web boot manifest.`)
    }
    console.log(`${prefix}: bundled runtime verified at ${url}`)
  } finally {
    child.kill('SIGTERM')
    await new Promise<void>((resolvePromise) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolvePromise()
        return
      }
      const timeout = setTimeout(() => {
        child.kill('SIGKILL')
        resolvePromise()
      }, 5_000)
      child.once('exit', () => {
        clearTimeout(timeout)
        resolvePromise()
      })
    })
  }
}
