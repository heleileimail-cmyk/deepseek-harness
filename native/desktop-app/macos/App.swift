import AppKit
import WebKit

private let productName = "DeepSeek Harness"
private let readinessPrefix = "dsh web: "

@main
struct DeepSeekHarnessDesktop {
  static func main() {
    let application = NSApplication.shared
    let delegate = AppDelegate()
    application.delegate = delegate
    application.setActivationPolicy(.regular)
    application.run()
  }
}

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate {
  private var window: NSWindow?
  private var webView: WKWebView?
  private var backend: Process?
  private var stdoutBuffer = ""
  private var ready = false
  private var terminating = false
  private var logHandle: FileHandle?

  func applicationDidFinishLaunching(_ notification: Notification) {
    buildMenu()
    buildWindow()
    startBackend()
    NSApp.activate(ignoringOtherApps: true)
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
    true
  }

  func applicationWillTerminate(_ notification: Notification) {
    terminating = true
    backend?.terminate()
    logHandle?.closeFile()
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    if !flag {
      window?.makeKeyAndOrderFront(nil)
    }
    return true
  }

  private func buildMenu() {
    let mainMenu = NSMenu()
    let applicationItem = NSMenuItem()
    let applicationMenu = NSMenu()
    applicationMenu.addItem(withTitle: "About \(productName)", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
    applicationMenu.addItem(.separator())
    applicationMenu.addItem(withTitle: "Quit \(productName)", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    applicationItem.submenu = applicationMenu
    mainMenu.addItem(applicationItem)

    let editItem = NSMenuItem()
    let editMenu = NSMenu(title: "Edit")
    editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
    editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
    editMenu.addItem(.separator())
    editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    editItem.submenu = editMenu
    mainMenu.addItem(editItem)
    NSApp.mainMenu = mainMenu
  }

  private func buildWindow() {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .default()
    let browser = WKWebView(frame: .zero, configuration: configuration)
    browser.navigationDelegate = self
    browser.setValue(false, forKey: "drawsBackground")
    browser.loadHTMLString(Self.loadingPage, baseURL: nil)

    let frame = NSRect(x: 0, y: 0, width: 1280, height: 820)
    let appWindow = NSWindow(
      contentRect: frame,
      styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
      backing: .buffered,
      defer: false
    )
    appWindow.title = productName
    appWindow.titlebarAppearsTransparent = true
    appWindow.minSize = NSSize(width: 900, height: 620)
    appWindow.center()
    appWindow.contentView = browser
    appWindow.makeKeyAndOrderFront(nil)
    window = appWindow
    webView = browser
  }

  private func startBackend() {
    guard let resources = Bundle.main.resourceURL else {
      showFatalError("The application resources directory is missing.")
      return
    }
    let node = resources.appendingPathComponent("runtime/node/bin/node")
    let cli = resources.appendingPathComponent("runtime/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js")
    guard FileManager.default.isExecutableFile(atPath: node.path) else {
      showFatalError("The bundled Node.js runtime is missing or not executable.")
      return
    }
    guard FileManager.default.fileExists(atPath: cli.path) else {
      showFatalError("The bundled DeepSeek Harness runtime is missing.")
      return
    }

    do {
      let dataRoot = try applicationSupportDirectory()
      let logDirectory = FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("Logs/DeepSeek Harness", isDirectory: true)
      try FileManager.default.createDirectory(at: logDirectory, withIntermediateDirectories: true)
      let logURL = logDirectory.appendingPathComponent("desktop.log")
      if !FileManager.default.fileExists(atPath: logURL.path) {
        FileManager.default.createFile(atPath: logURL.path, contents: nil)
      }
      logHandle = try FileHandle(forWritingTo: logURL)
      logHandle?.seekToEndOfFile()

      let process = Process()
      process.executableURL = node
      process.arguments = [cli.path, "web", "--port", "0"]
      process.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
      var environment = ProcessInfo.processInfo.environment
      let runtimeBin = resources.appendingPathComponent("runtime/bin").path
      let inheritedPath = environment["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
      environment["PATH"] = "\(runtimeBin):/opt/homebrew/bin:/usr/local/bin:\(inheritedPath)"
      environment["DSH_HOME"] = dataRoot.path
      environment["NODE_USE_ENV_PROXY"] = "1"
      process.environment = environment

      let output = Pipe()
      let errors = Pipe()
      process.standardOutput = output
      process.standardError = errors
      output.fileHandleForReading.readabilityHandler = { [weak self] handle in
        self?.consumeStdout(handle.availableData)
      }
      errors.fileHandleForReading.readabilityHandler = { [weak self] handle in
        self?.appendLog(handle.availableData)
      }
      process.terminationHandler = { [weak self] child in
        DispatchQueue.main.async {
          guard let self, !self.terminating else { return }
          self.showFatalError("The DeepSeek Harness service stopped with exit code \(child.terminationStatus). See ~/Library/Logs/DeepSeek Harness/desktop.log.")
        }
      }
      backend = process
      try process.run()

      DispatchQueue.main.asyncAfter(deadline: .now() + 45) { [weak self] in
        guard let self, !self.ready, !self.terminating else { return }
        self.showFatalError("The DeepSeek Harness service did not become ready within 45 seconds. See ~/Library/Logs/DeepSeek Harness/desktop.log.")
      }
    } catch {
      showFatalError("Unable to start DeepSeek Harness: \(error.localizedDescription)")
    }
  }

  private func applicationSupportDirectory() throws -> URL {
    let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    let directory = base.appendingPathComponent(productName, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    return directory
  }

  private func consumeStdout(_ data: Data) {
    appendLog(data)
    guard !data.isEmpty, let chunk = String(data: data, encoding: .utf8) else { return }
    DispatchQueue.main.async { [weak self] in
      guard let self, !self.ready else { return }
      self.stdoutBuffer.append(chunk)
      if self.stdoutBuffer.count > 65_536 {
        self.stdoutBuffer = String(self.stdoutBuffer.suffix(65_536))
      }
      guard let prefixRange = self.stdoutBuffer.range(of: readinessPrefix) else { return }
      let suffix = self.stdoutBuffer[prefixRange.upperBound...]
      guard let token = suffix.split(whereSeparator: { $0.isWhitespace }).first,
            let url = URL(string: String(token)),
            url.host == "127.0.0.1" else { return }
      self.ready = true
      self.webView?.load(URLRequest(url: url))
    }
  }

  private func appendLog(_ data: Data) {
    guard !data.isEmpty else { return }
    logHandle?.write(data)
  }

  private func showFatalError(_ message: String) {
    terminating = true
    backend?.terminate()
    let alert = NSAlert()
    alert.alertStyle = .critical
    alert.messageText = "Unable to open \(productName)"
    alert.informativeText = message
    alert.addButton(withTitle: "Quit")
    alert.runModal()
    NSApp.terminate(nil)
  }

  func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    guard let url = navigationAction.request.url else {
      decisionHandler(.cancel)
      return
    }
    if url.host == "127.0.0.1" || url.scheme == "about" {
      decisionHandler(.allow)
      return
    }
    if navigationAction.navigationType == .linkActivated {
      NSWorkspace.shared.open(url)
      decisionHandler(.cancel)
      return
    }
    decisionHandler(.allow)
  }

  private static let loadingPage = """
  <!doctype html>
  <html><head><meta charset="utf-8"><style>
  :root { color-scheme: light dark; font: 15px -apple-system, BlinkMacSystemFont, sans-serif; }
  body { align-items: center; display: flex; height: 100vh; justify-content: center; margin: 0; }
  main { text-align: center; } .spinner { animation: spin 1s linear infinite; border: 3px solid #8884;
  border-radius: 50%; border-top-color: #4d6bfe; height: 28px; margin: 0 auto 18px; width: 28px; }
  @keyframes spin { to { transform: rotate(360deg); } }
  </style></head><body><main><div class="spinner"></div><div>Starting DeepSeek Harness…</div></main></body></html>
  """
}
