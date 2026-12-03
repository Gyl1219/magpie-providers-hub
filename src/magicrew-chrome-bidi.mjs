// Chrome-bidi 适配器：把本插件用到的 4 个 WebDriver BiDi 命令映射到 Chrome DevTools Protocol。
//
// 背景：Chromium 系（Chrome / Edge / Brave / Chromium）没有原生 BiDi 端点（实测 Edge 158
// 的 /session 是 404），但用户要在 BiDi 栏也能选 Chrome。参考 GoogleChromeLabs/chromium-bidi
// 的思路：在 CDP 之上包一层最小 BiDi 接口，只实现 waitForCreds 需要的 4 个命令：
//   session.new                 → 空 sessionId（CDP 不需要建会话）
//   browsingContext.getTree     → Target.getTargets + Target.getTargetInfo
//   script.evaluate             → Runtime.evaluate（会话固定在指定 target）
//   session.end                 → 关浏览器（closeSession 自己做）
//
// 与原生 BiDi 的区别（调用方无感）：session 形状一样（{kind:'bidi', send, ...}），
// waitForCreds / closeSession 一行不改就能用。

import { spawn } from 'node:child_process'
import { mkdirSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const BASE = () => join(tmpdir(), 'magpie-providers-hub-login')

/** 等 CDP 写出 DevToolsActivePort（第一行端口）。 */
async function waitPort(dir, timeoutMs = 10_000) {
  const f = join(dir, 'DevToolsActivePort')
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const port = Number(readFileSync(f, 'utf8').split('\n')[0].trim())
      if (port > 0) return port
    } catch { /* 还没写出来 */ }
    await new Promise((r) => setTimeout(r, 250))
  }
  return 0
}

/**
 * 起 Chrome（CDP 端口 + 一次性 profile），返回一个假装是 BiDi session 的对象。
 * @param {string} url       登录页
 * @param {string} exePath   Chrome 可执行文件
 */
export async function launchChromeBidi(url, exePath) {
  if (!exePath || !existsSync(exePath)) throw new Error(`Chrome-bidi 找不到 Chrome：${exePath}`)
  const dir = join(BASE(), `magicrew-login-cdpbidi-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
  mkdirSync(dir, { recursive: true })
  for (const f of ['DevToolsActivePort', 'SingletonLock', 'SingletonCookie', 'SingletonSocket', 'lockfile']) {
    try { rmSync(join(dir, f), { force: true }) } catch { /* ignore */ }
  }

  let child
  try {
    child = spawn(exePath, [
      `--user-data-dir=${dir}`,
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate,MediaRouter',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-extensions',
      url,
    ], { detached: true, stdio: 'ignore', windowsHide: false })
    child.unref?.()
  } catch (e) {
    rmSync(dir, { recursive: true, force: true })
    throw new Error(`Chrome-bidi 启动失败：${e?.message ?? e}`)
  }

  const port = await waitPort(dir)
  if (!port) {
    await killTree(child.pid, dir)
    throw new Error('Chrome 起来了但 8 秒内没写出调试端口')
  }

  // 建一个 CDP 根连接（/json/version 的 webSocketDebuggerUrl），
  // 用它做 Target.getTargets / Target.attachToTarget / Runtime.evaluate。
  let root
  try {
    const v = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(4000) }).then((r) => r.json())
    root = new WebSocket(v.webSocketDebuggerUrl)
  } catch (e) {
    await killTree(child.pid, dir)
    throw new Error(`CDP 连接失败：${e?.message ?? e}`)
  }

  let nextId = 1
  const pending = new Map()
  const attached = new Map() // sessionId → targetId
  let activeSessionId = ''

  const sendRaw = (ws, method, params, sessionId) => {
    const id = nextId++
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, ws })
      const msg = { id, method, params }
      if (sessionId) msg.sessionId = sessionId
      try { ws.send(JSON.stringify(msg)) } catch (e) { pending.delete(id); reject(e) }
    })
  }
  const onMessage = (ev) => {
    let msg
    try { msg = JSON.parse(ev.data) } catch { return }
    if (msg.id == null || !pending.has(msg.id)) return
    const p = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
    else p.resolve(msg.result)
  }
  root.addEventListener('message', onMessage)
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('CDP 握手超时')), 8000)
      root.addEventListener('open', () => { clearTimeout(t); resolve() })
      root.addEventListener('error', (e) => { clearTimeout(t); reject(e) })
    })
  } catch (e) {
    try { root.close() } catch { /* ignore */ }
    await killTree(child.pid, dir)
    throw e
  }

  /**
   * BiDi 命令分派（形状与原生 BiDi 一致，waitForCreds 可直接用）。
   */
  const send = async (method, params = {}) => {
    if (method === 'session.new') {
      return { sessionId: 'chrome-bidi', capabilities: { browserName: 'chrome', webSocketUrl: `ws://127.0.0.1:${port}/cdp-bidi` } }
    }

    if (method === 'browsingContext.getTree') {
      const { targetInfos } = await sendRaw(root, 'Target.getTargets', {}, activeSessionId || undefined)
      const contexts = (targetInfos || [])
        .filter((t) => t.type === 'page')
        .map((t) => ({ context: t.targetId, url: t.url || '', title: t.title || '' }))
      return { contexts }
    }

    if (method === 'script.evaluate') {
      const context = params?.target?.context
      if (!context) return { type: 'exception', result: { type: 'string', value: '' } }
      // attachToTarget 是每个 target 一条独立 WS；这里用 flat session（root WS + sessionId）
      let sid = attached.get(context)
      if (!sid) {
        const r = await sendRaw(root, 'Target.attachToTarget', { targetId: context, flatten: true }, activeSessionId || undefined)
        sid = r.sessionId
        if (!sid) return { type: 'exception', result: { type: 'string', value: '' } }
        attached.set(context, sid)
      }
      const expr = String(params.expression ?? '')
      const r = await sendRaw(root, 'Runtime.evaluate', {
        expression: expr,
        awaitPromise: Boolean(params.awaitPromise),
        returnByValue: true,
      }, sid)
      if (r?.exceptionDetails) return { type: 'exception', result: { type: 'string', value: '' } }
      const value = r?.result?.value
      return { type: 'success', result: { type: typeof value, value: value ?? '' }, realm: '' }
    }

    if (method === 'session.end') {
      return {}
    }

    throw new Error(`Chrome-bidi 不支持的命令：${method}`)
  }

  return { kind: 'bidi', adapter: 'cdp-bidi', dir, child, ws: root, send, port }
}

/** Chrome-bidi 的收尾（CLOSE root WS + 按 profile 路径杀进程 + 删目录）。 */
export async function closeChromeBidi(session) {
  if (!session) return
  try { session.ws?.close() } catch { /* ignore */ }
  await killTree(session.child?.pid, session.dir)
  const dir = session.dir
  if (!dir) return
  for (let i = 0; i < 3; i++) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); return } catch { await new Promise((r) => setTimeout(r, 500)) }
  }
}

/** 杀整棵树 + 按 profile 路径兜底（FF 的孤儿教训同样适用于 Chrome）。 */
async function killTree(pid, profileDir) {
  if (pid) {
    try {
      if (process.platform === 'win32') {
        await new Promise((resolve) => {
          const k = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
          k.on('exit', resolve); k.on('error', resolve); setTimeout(resolve, 5000)
        })
      } else {
        try { process.kill(pid, 'SIGKILL') } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }
  if (profileDir && process.platform === 'win32') {
    const ps = `$d='${String(profileDir).replace(/'/g, "''")}';` +
      `Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'chrome.exe' -and $_.CommandLine -like ('*' + $d + '*') } |` +
      ` ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
    try {
      await new Promise((resolve) => {
        const k = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore', windowsHide: true })
        k.on('exit', resolve); k.on('error', resolve); setTimeout(resolve, 8000)
      })
    } catch { /* ignore */ }
  }
}
