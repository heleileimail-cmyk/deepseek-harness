/**
 * Electron shell for the self-contained Windows desktop distribution.
 * @module native/desktop-app/windows/main
 */

const { spawn } = require('node:child_process')
const { createWriteStream, mkdirSync } = require('node:fs')
const path = require('node:path')
const { app, BrowserWindow, dialog, shell } = require('electron')

const productName = 'DeepSeek Harness'
const readinessPattern = /dsh web: (http:\/\/127\.0\.0\.1:\d+)/
const startupTimeoutMs = 45_000

let backend
let backendOrigin
let mainWindow
let outputBuffer = ''
let ready = false
let terminating = false
let logStream

const ownsInstance = app.requestSingleInstanceLock()
if (!ownsInstance) app.quit()

function writeLog(chunk) {
  if (chunk.length > 0) logStream?.write(chunk)
}

function fatal(message) {
  if (terminating) return
  terminating = true
  backend?.kill()
  const detail = logStream?.path === undefined ? message : `${message}\n\nLog: ${String(logStream.path)}`
  dialog.showErrorBox(`Unable to open ${productName}`, detail)
  app.quit()
}

function externalProtocolAllowed(url) {
  try {
    return ['https:', 'http:', 'mailto:'].includes(new URL(url).protocol)
  } catch {
    return false
  }
}

function localNavigationAllowed(url) {
  if (backendOrigin === undefined) return url.startsWith('data:')
  try {
    return new URL(url).origin === backendOrigin
  } catch {
    return false
  }
}

function openExternal(url) {
  if (!externalProtocolAllowed(url)) return
  void shell.openExternal(url).catch((error) => writeLog(Buffer.from(`open external URL failed: ${error.message}\n`)))
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 620,
    title: productName,
    show: false,
    autoHideMenuBar: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url)
    return { action: 'deny' }
  })
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (localNavigationAllowed(url)) return
    event.preventDefault()
    openExternal(url)
  })
  mainWindow.on('closed', () => {
    mainWindow = undefined
  })

  const loading = `<!doctype html><html><head><meta charset="utf-8"><style>
    :root{color-scheme:light dark;font:15px "Segoe UI",sans-serif}body{align-items:center;display:flex;height:100vh;justify-content:center;margin:0}
    main{text-align:center}.spinner{animation:spin 1s linear infinite;border:3px solid #8884;border-radius:50%;border-top-color:#4d6bfe;height:28px;margin:0 auto 18px;width:28px}
    @keyframes spin{to{transform:rotate(360deg)}}
  </style></head><body><main><div class="spinner"></div><div>Starting ${productName}…</div></main></body></html>`
  void mainWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(loading)}`)
  mainWindow.once('ready-to-show', () => mainWindow?.show())
}

function consumeStdout(chunk) {
  writeLog(chunk)
  if (ready) return
  outputBuffer += chunk.toString('utf8')
  if (outputBuffer.length > 65_536) outputBuffer = outputBuffer.slice(-65_536)
  const match = readinessPattern.exec(outputBuffer)
  if (match?.[1] === undefined) return
  const url = new URL(match[1])
  if (url.hostname !== '127.0.0.1') return
  ready = true
  backendOrigin = url.origin
  void mainWindow?.loadURL(url.href)
}

function startBackend() {
  const runtime = path.join(process.resourcesPath, 'runtime')
  const node = path.join(runtime, 'node', 'node.exe')
  const cli = path.join(runtime, 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const runtimeBin = path.join(runtime, 'bin')
  const dataRoot = path.join(app.getPath('userData'), 'runtime')
  const logDirectory = app.getPath('logs')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(logDirectory, { recursive: true })
  logStream = createWriteStream(path.join(logDirectory, 'desktop.log'), { flags: 'a' })

  backend = spawn(node, [cli, 'web', '--port', '0'], {
    cwd: app.getPath('home'),
    env: {
      ...process.env,
      DSH_HOME: dataRoot,
      NODE_USE_ENV_PROXY: '1',
      PATH: `${runtimeBin}${path.delimiter}${process.env.PATH ?? ''}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  backend.stdout.on('data', consumeStdout)
  backend.stderr.on('data', writeLog)
  backend.once('error', (error) => fatal(`The bundled service could not start: ${error.message}`))
  backend.once('exit', (code, signal) => {
    if (terminating) return
    fatal(`The bundled service stopped before the application closed (${code === null ? `signal ${signal ?? 'unknown'}` : `exit code ${String(code)}`}).`)
  })

  setTimeout(() => {
    if (!ready) fatal(`The bundled service did not become ready within ${String(startupTimeoutMs / 1000)} seconds.`)
  }, startupTimeoutMs).unref()
}

if (ownsInstance) {
  app.setAppUserModelId('ai.deepseek.harness.desktop')
  app.on('second-instance', () => {
    if (mainWindow?.isMinimized()) mainWindow.restore()
    mainWindow?.show()
    mainWindow?.focus()
  })
  app.on('window-all-closed', () => app.quit())
  app.on('before-quit', () => {
    terminating = true
    backend?.kill()
    logStream?.end()
  })
  app.whenReady().then(() => {
    createWindow()
    startBackend()
  }).catch((error) => fatal(error instanceof Error ? error.message : String(error)))
}
