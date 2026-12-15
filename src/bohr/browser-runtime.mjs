import { execFileSync, spawn } from "node:child_process"
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

const WINDOWS_BROWSER_NAMES = [
  "chrome.exe",
  "msedge.exe",
  "brave.exe",
  "vivaldi.exe",
  "opera.exe",
  "chromium.exe",
  "360ChromeX.exe",
  "360chrome.exe",
  "360se.exe",
  "QQBrowser.exe",
  "SogouExplorer.exe",
  "2345Explorer.exe",
  "liebao.exe",
  "Maxthon.exe",
  "UCBrowser.exe",
  "Quark.exe",
  "browser.exe",
  "whale.exe",
  "Arc.exe",
]

const WINDOWS_APP_PATHS = [
  "Google\\Chrome\\Application\\chrome.exe",
  "Google\\Chrome SxS\\Application\\chrome.exe",
  "Google\\Chrome Beta\\Application\\chrome.exe",
  "Google\\Chrome Dev\\Application\\chrome.exe",
  "Microsoft\\Edge\\Application\\msedge.exe",
  "Microsoft\\Edge Beta\\Application\\msedge.exe",
  "Microsoft\\Edge Dev\\Application\\msedge.exe",
  "BraveSoftware\\Brave-Browser\\Application\\brave.exe",
  "Vivaldi\\Application\\vivaldi.exe",
  "Chromium\\Application\\chrome.exe",
  "360ChromeX\\Chrome\\Application\\360ChromeX.exe",
  "360Chrome\\Chrome\\Application\\360chrome.exe",
  "360se6\\Application\\360se.exe",
  "Tencent\\QQBrowser\\QQBrowser.exe",
  "SogouExplorer\\SogouExplorer.exe",
  "2345Explorer\\2345Explorer.exe",
  "liebao\\liebao.exe",
  "Maxthon3\\Bin\\Maxthon.exe",
  "UCBrowser\\Application\\UCBrowser.exe",
  "Quark\\Quark.exe",
  "Yandex\\YandexBrowser\\Application\\browser.exe",
  "Naver\\Naver Whale\\Application\\whale.exe",
  "Arc\\Arc.exe",
]

const WINDOWS_REGISTRY_KEYS = [
  "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths",
  "SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths",
]

const DARWIN_BUNDLES = [
  ["Google Chrome", "Google Chrome"],
  ["Google Chrome Canary", "Google Chrome Canary"],
  ["Microsoft Edge", "Microsoft Edge"],
  ["Chromium", "Chromium"],
  ["Brave Browser", "Brave Browser"],
  ["Vivaldi", "Vivaldi"],
  ["Opera", "Opera"],
  ["Yandex", "Yandex"],
  ["Whale", "Whale"],
  ["Arc", "Arc"],
]

const UNIX_EXECUTABLES = [
  "google-chrome-stable",
  "google-chrome",
  "google-chrome-beta",
  "google-chrome-unstable",
  "chromium",
  "chromium-browser",
  "microsoft-edge-stable",
  "microsoft-edge",
  "microsoft-edge-beta",
  "microsoft-edge-dev",
  "brave-browser",
  "brave-browser-stable",
  "brave",
  "vivaldi",
  "vivaldi-stable",
  "opera",
  "yandex-browser",
  "yandex-browser-stable",
]

const UNIX_ABSOLUTE_PATHS = [
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-beta",
  "/usr/bin/google-chrome-unstable",
  "/opt/google/chrome/chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
  "/usr/bin/microsoft-edge-stable",
  "/usr/bin/microsoft-edge",
  "/usr/bin/microsoft-edge-beta",
  "/usr/bin/microsoft-edge-dev",
  "/usr/bin/brave-browser",
  "/usr/bin/brave-browser-stable",
  "/usr/bin/brave",
  "/usr/bin/vivaldi",
  "/usr/bin/vivaldi-stable",
  "/usr/bin/opera",
  "/usr/bin/yandex-browser",
  "/usr/bin/yandex-browser-stable",
  "/var/lib/flatpak/exports/bin/com.google.Chrome",
  "/var/lib/flatpak/exports/bin/com.microsoft.Edge",
  "/var/lib/flatpak/exports/bin/org.chromium.Chromium",
  "/var/lib/flatpak/exports/bin/com.brave.Browser",
  "/var/lib/flatpak/exports/bin/com.vivaldi.Vivaldi",
  "/var/lib/flatpak/exports/bin/com.opera.Opera",
  "/var/lib/flatpak/exports/bin/ru.yandex.Browser",
]

function isExecutableFile(candidatePath) {
  try {
    if (!statSync(candidatePath).isFile()) return false
    accessSync(candidatePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

let windowsRegistryCache = null

function windowsRegistryPaths() {
  if (windowsRegistryCache) return windowsRegistryCache
  const pathsByName = new Map()
  if (process.platform === "win32") {
    for (const root of ["HKCU", "HKLM"]) {
      for (const key of WINDOWS_REGISTRY_KEYS) {
        try {
          const output = execFileSync("reg", ["query", `${root}\\${key}`, "/s"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
          for (const match of output.matchAll(/([A-Za-z0-9._ -]+\.exe)\r?\n\s+\(Default\)\s+REG_SZ\s+(.+)/g)) {
            const executableName = match[1].trim().toLowerCase()
            if (!pathsByName.has(executableName)) pathsByName.set(executableName, match[2].trim())
          }
        } catch {}
      }
    }
  }
  windowsRegistryCache = pathsByName
  return pathsByName
}

function firstAccepted(candidates, accept) {
  for (const candidatePath of candidates) {
    if (candidatePath && accept(candidatePath)) return candidatePath
  }
  return ""
}

function windowsApplicationPaths({ env, homeDirectory }) {
  const roots = [env.LOCALAPPDATA, env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.ProgramW6432].filter(Boolean)
  const candidates = []
  for (const relativePath of WINDOWS_APP_PATHS) {
    for (const root of roots) candidates.push(join(root, relativePath))
    candidates.push(join(homeDirectory, "AppData", "Local", relativePath))
    candidates.push(join(homeDirectory, "AppData", "Roaming", relativePath))
  }
  return candidates
}

function windowsPathDirectories({ env }) {
  const candidates = []
  for (const directory of String(env.Path || env.PATH || "").split(";").filter(Boolean)) {
    for (const executableName of WINDOWS_BROWSER_NAMES) candidates.push(join(directory, executableName))
  }
  return candidates
}

function darwinApplicationPaths({ homeDirectory }) {
  const candidates = []
  for (const [bundleName, executableName] of DARWIN_BUNDLES) {
    candidates.push(`/Applications/${bundleName}.app/Contents/MacOS/${executableName}`)
    candidates.push(join(homeDirectory, "Applications", `${bundleName}.app`, "Contents", "MacOS", executableName))
  }
  return candidates
}

function linuxApplicationPaths({ env, homeDirectory }) {
  const candidates = [...UNIX_ABSOLUTE_PATHS]
  for (const directory of String(env.PATH || "").split(":").filter(Boolean)) {
    for (const executableName of UNIX_EXECUTABLES) candidates.push(join(directory, executableName))
  }
  candidates.push(join(homeDirectory, ".local", "bin", "google-chrome"))
  return candidates
}

export function findChromiumBrowser({ platform = process.platform, env = process.env, homeDirectory = homedir(), overridePath = "" } = {}) {
  const configuredPath = String(overridePath || "").trim()
  if (configuredPath) return isExecutableFile(configuredPath) ? configuredPath : ""
  if (platform === "win32") {
    const fromApplications = firstAccepted(windowsApplicationPaths({ env, homeDirectory }), isExecutableFile)
    if (fromApplications) return fromApplications
    const registryPaths = windowsRegistryPaths()
    for (const executableName of WINDOWS_BROWSER_NAMES) {
      const registryPath = registryPaths.get(executableName.toLowerCase())
      if (registryPath && isExecutableFile(registryPath)) return registryPath
    }
    return firstAccepted(windowsPathDirectories({ env }), isExecutableFile)
  }
  const candidates = platform === "darwin" ? darwinApplicationPaths({ homeDirectory }) : linuxApplicationPaths({ env, homeDirectory })
  return firstAccepted(candidates, isExecutableFile)
}

export function chromiumLaunchArguments({ port, profile, url, extraArguments = [] }) {
  return [
    `--remote-debugging-port=${port}`,
    "--remote-allow-origins=*",
    `--user-data-dir=${profile}`,
    "--exclude-switches=enable-automation",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate",
    "--disable-background-networking",
    "--disable-sync",
    "--disable-extensions",
    ...extraArguments,
    "--new-window",
    url,
  ]
}

export const BROWSER_STEALTH_SCRIPT = `(() => {
  const webdriverGetter = Object.getOwnPropertyDescriptor({ get webdriver() { return false } }, "webdriver").get
  try {
    Object.defineProperty(Navigator.prototype, "webdriver", { configurable: true, enumerable: true, get: webdriverGetter })
  } catch (error) {}
  try {
    if (!window.chrome) {
      Object.defineProperty(window, "chrome", { configurable: true, enumerable: true, writable: true, value: { runtime: {}, loadTimes() {}, csi() {}, app: { isInstalled: false } } })
    } else if (!window.chrome.runtime) {
      Object.defineProperty(window.chrome, "runtime", { configurable: true, enumerable: true, writable: true, value: {} })
    }
  } catch (error) {}
  try {
    if (!navigator.languages || navigator.languages.length === 0) {
      Object.defineProperty(Navigator.prototype, "languages", { configurable: true, enumerable: true, get: () => ["zh-CN", "zh"] })
    }
  } catch (error) {}
  try {
    const nativeToString = Function.prototype.toString
    const stealthToString = function toString() {
      if (this === webdriverGetter) return "function get webdriver() { [native code] }"
      return nativeToString.call(this)
    }
    Object.defineProperty(Function.prototype, "toString", { configurable: true, enumerable: false, writable: true, value: stealthToString })
  } catch (error) {}
})()`

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

async function debuggerWebSocketUrl(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) })
  if (!response.ok) throw new Error(`调试端口返回 ${response.status}`)
  const payload = await response.json()
  const socketUrl = String(payload?.webSocketDebuggerUrl || "")
  if (!socketUrl) throw new Error("调试端口没有返回 websocket 地址")
  return socketUrl
}

async function waitForDebugPort(profile, { timeoutMs, signal } = {}) {
  const portFile = join(profile, "DevToolsActivePort")
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("登录已取消")
    if (existsSync(portFile)) {
      try {
        const [portLine = "", socketPath = ""] = readFileSync(portFile, "utf8").split(/\r?\n/)
        const port = Number(portLine)
        if (Number.isInteger(port) && port > 0 && socketPath.trim()) return port
      } catch {}
    }
    await sleep(120)
  }
  throw new Error(`浏览器调试端口 ${Math.round(timeoutMs / 1000)} 秒内没有就绪`)
}

async function closeThroughDevTools(port) {
  let socket
  try {
    socket = new WebSocket(await debuggerWebSocketUrl(port))
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP 连接超时")), 3000)
      timer.unref?.()
      socket.addEventListener("open", () => {
        clearTimeout(timer)
        resolve()
      }, { once: true })
      socket.addEventListener("error", () => {
        clearTimeout(timer)
        reject(new Error("CDP 连接失败"))
      }, { once: true })
    })
    socket.send(JSON.stringify({ id: 1, method: "Browser.close" }))
    await sleep(300)
  } catch {
    return false
  } finally {
    try {
      socket?.close()
    } catch {}
  }
  return true
}

function killProcessTree(child, platform) {
  try {
    if (platform === "win32" && child.pid) {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" })
      return
    }
    child.kill("SIGKILL")
  } catch {}
}

async function removeProfile(profile) {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      rmSync(profile, { recursive: true, force: true })
      return
    } catch {
      await sleep(250)
    }
  }
}

export async function launchChromiumLoginWindow({
  url,
  executable,
  profilePrefix = "magpie-login-",
  startupTimeoutMs = 20000,
  platform = process.platform,
  spawnProcess = spawn,
  extraArguments = [],
  preparePage = prepareBrowserPage,
  signal,
} = {}) {
  const profile = mkdtempSync(join(tmpdir(), profilePrefix))
  const child = spawnProcess(executable, chromiumLaunchArguments({ port: 0, profile, url: "about:blank", extraArguments }), {
    stdio: "ignore",
    windowsHide: false,
  })
  let port = 0
  let stealth = null
  try {
    port = await waitForDebugPort(profile, { timeoutMs: startupTimeoutMs, signal })
    stealth = await preparePage({ port, url, timeoutMs: startupTimeoutMs, signal })
  } catch (error) {
    killProcessTree(child, platform)
    await removeProfile(profile)
    throw error
  }
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    stealth?.close()
    const closed = await closeThroughDevTools(port)
    if (!closed) killProcessTree(child, platform)
    await sleep(200)
    await removeProfile(profile)
  }
  return { port, profile, executable, stop }
}

export function openBrowserWindow(url, { platform = process.platform, spawnProcess = spawn } = {}) {
  const launch = (command, argumentsList) => {
    const childProcess = spawnProcess(command, argumentsList, { detached: true, stdio: "ignore" })
    childProcess.on("error", () => {})
    childProcess.unref()
  }
  if (platform === "win32") {
    launch("cmd", ["/c", "start", "", url])
    return true
  }
  if (platform === "darwin") {
    launch("open", [url])
    return true
  }
  launch("xdg-open", [url])
  return true
}

export function desktopApplicationRoots({ platform = process.platform, env = process.env, homeDirectory = homedir() } = {}) {
  if (platform === "win32") {
    return [
      env.APPDATA,
      env.LOCALAPPDATA,
    ].filter(Boolean)
  }
  if (platform === "darwin") {
    return [
      join(homeDirectory, "Library", "Application Support"),
      join(homeDirectory, "Library", "Preferences"),
    ]
  }
  return [
    join(homeDirectory, ".config"),
    join(homeDirectory, ".local", "share"),
  ]
}

export async function waitForCondition(check, { timeoutMs = 300000, intervalMs = 1500, signal } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastReason = ""
  while (Date.now() < deadline) {
    if (signal?.aborted) return { ok: false, reason: "登录已取消" }
    try {
      const outcome = await check()
      if (outcome?.done) return outcome
      lastReason = outcome?.reason || lastReason
    } catch (error) {
      lastReason = String(error?.message || error)
    }
    await sleep(intervalMs)
  }
  return { ok: false, reason: lastReason || "等待登录超时" }
}

export async function debuggerPages(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) })
  if (!response.ok) throw new Error(`调试端口返回 ${response.status}`)
  const payload = await response.json()
  return Array.isArray(payload) ? payload : []
}

export async function openDevToolsConnection(webSocketUrl, { timeoutMs = 5000, signal } = {}) {
  const socket = new WebSocket(webSocketUrl)
  const pending = new Map()
  const listeners = new Set()
  let sequence = 0
  let closed = false
  await new Promise((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener?.("abort", onAbort)
      socket.removeEventListener("open", onOpen)
      socket.removeEventListener("error", onError)
    }
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      cleanup()
      fn(value)
    }
    const onOpen = () => finish(resolve)
    const onError = () => finish(reject, new Error("CDP WebSocket 连不上"))
    const onAbort = () => finish(reject, signal?.reason ?? new Error("CDP 调用已取消"))
    const timer = setTimeout(() => {
      finish(reject, new Error("CDP WebSocket 连接超时"))
      try {
        socket.close()
      } catch {}
    }, timeoutMs)
    socket.addEventListener("open", onOpen, { once: true })
    socket.addEventListener("error", onError, { once: true })
    signal?.addEventListener?.("abort", onAbort, { once: true })
    if (signal?.aborted) onAbort()
  })
  const failPending = (error) => {
    for (const entry of pending.values()) entry.reject(error)
    pending.clear()
  }
  socket.addEventListener("message", (event) => {
    let message
    try {
      message = JSON.parse(String(event.data))
    } catch {
      return
    }
    if (message.id && pending.has(message.id)) {
      const entry = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) entry.reject(new Error(String(message.error.message || "CDP error")))
      else entry.resolve(message.result)
      return
    }
    if (message.method) for (const listener of listeners) listener(message)
  })
  socket.addEventListener("close", () => {
    closed = true
    failPending(new Error("CDP 连接已关闭"))
  })
  socket.addEventListener("error", () => failPending(new Error("CDP 连接出错")))
  return {
    send(method, params = {}, { sessionId = "", timeoutMs: sendTimeoutMs = 15000 } = {}) {
      return new Promise((resolve, reject) => {
        if (closed) {
          reject(new Error("CDP 连接已关闭"))
          return
        }
        const requestId = ++sequence
        const timer = sendTimeoutMs > 0
          ? setTimeout(() => {
              if (!pending.delete(requestId)) return
              reject(new Error("CDP 调用超时"))
            }, sendTimeoutMs)
          : null
        pending.set(requestId, {
          resolve: (value) => {
            if (timer) clearTimeout(timer)
            resolve(value)
          },
          reject: (error) => {
            if (timer) clearTimeout(timer)
            reject(error)
          },
        })
        const message = { id: requestId, method, params }
        if (sessionId) message.sessionId = sessionId
        try {
          socket.send(JSON.stringify(message))
        } catch (error) {
          pending.delete(requestId)
          if (timer) clearTimeout(timer)
          reject(error)
        }
      })
    },
    onEvent(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    close() {
      closed = true
      failPending(new Error("CDP 连接已关闭"))
      try {
        socket.close()
      } catch {}
    },
  }
}

export async function evaluateInPage(webSocketUrl, expression, { timeoutMs = 5000, signal } = {}) {
  const connection = await openDevToolsConnection(webSocketUrl, { timeoutMs, signal })
  try {
    if (signal?.aborted) throw signal.reason ?? new Error("CDP 调用已取消")
    const result = await connection.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, { timeoutMs })
    return result?.result?.value ?? null
  } finally {
    connection.close()
  }
}

const STEALTH_ATTACH_OPTIONS = Object.freeze({ autoAttach: true, waitForDebuggerOnStart: true, flatten: true })

function stealthHandlerFor(connection) {
  return (message) => {
    if (message.method !== "Target.attachedToTarget") return
    const sessionId = String(message.params?.sessionId ?? "")
    if (!sessionId) return
    const targetType = String(message.params?.targetInfo?.type ?? "")
    const injectable = targetType === "page" || targetType === "iframe"
    Promise.resolve()
      .then(() => (injectable ? connection.send("Page.enable", {}, { sessionId }).catch(() => {}) : null))
      .then(() => (injectable ? connection.send("Page.addScriptToEvaluateOnNewDocument", { source: BROWSER_STEALTH_SCRIPT }, { sessionId }) : null))
      .catch(() => {})
      .then(() => (injectable ? connection.send("Target.setAutoAttach", STEALTH_ATTACH_OPTIONS, { sessionId }).catch(() => {}) : null))
      .then(() => connection.send("Runtime.runIfWaitingForDebugger", {}, { sessionId }).catch(() => {}))
  }
}

async function watchTargetTree(port, { signal, resolveBrowserSocket = debuggerWebSocketUrl } = {}) {
  const browserSocketUrl = await resolveBrowserSocket(port).catch(() => "")
  if (!browserSocketUrl) return null
  const connection = await openDevToolsConnection(browserSocketUrl, { signal }).catch(() => null)
  if (!connection) return null
  connection.onEvent(stealthHandlerFor(connection))
  await connection.send("Target.setAutoAttach", STEALTH_ATTACH_OPTIONS).catch(() => {})
  return connection
}

export async function prepareBrowserPage({
  port,
  url,
  timeoutMs = 15000,
  signal,
  listPages = debuggerPages,
  connect = openDevToolsConnection,
  resolveBrowserSocket = debuggerWebSocketUrl,
} = {}) {
  const tree = await watchTargetTree(port, { signal, resolveBrowserSocket })
  const deadline = Date.now() + timeoutMs
  let target = null
  while (!target) {
    if (signal?.aborted) {
      tree?.close()
      throw new Error("登录已取消")
    }
    const pages = await listPages(port).catch(() => [])
    target = pages.find((page) => page?.type === "page" && page.webSocketDebuggerUrl) ?? null
    if (target) break
    if (Date.now() >= deadline) {
      tree?.close()
      throw new Error("浏览器没有打开页面")
    }
    await sleep(100)
  }
  const page = await connect(target.webSocketDebuggerUrl, { timeoutMs, signal }).catch((error) => {
    tree?.close()
    throw error
  })
  try {
    page.onEvent(stealthHandlerFor(page))
    await page.send("Page.enable").catch(() => {})
    await page.send("Page.addScriptToEvaluateOnNewDocument", { source: BROWSER_STEALTH_SCRIPT })
    await page.send("Target.setAutoAttach", STEALTH_ATTACH_OPTIONS).catch(() => {})
    if (url) await page.send("Page.navigate", { url })
  } catch (error) {
    page.close()
    tree?.close()
    throw error
  }
  return {
    close() {
      page.close()
      tree?.close()
    },
  }
}
