// magicrew 浏览器登录 · Firefox 通路（WebDriver BiDi）。
//
// ═══ 为什么 Firefox 要单独一条通路 ═══════════════════════════════════
// Chromium 系（Chrome / Edge / Brave / Chromium）走 CDP —— 见 magicrew-browser.mjs，
// 那条链路**一行不改**。
// Firefox 161 **已删除 CDP**（实测：`--remote-debugging-port=0` 起的是 BiDi，
// `/session` 直接 400 "incorrect Upgrade header"），所以 Firefox 走 WebDriver BiDi：
// 同样起一次性 profile 的 FF，用 BiDi 的 script.evaluate 读 localStorage 拿 JWT。
//
// ═══ 实测记录（Firefox 161.0.1，本机 2026-12-04）═══════════════════════
// ① 端点：`--remote-debugging-port=0` 起 BiDi 服务，端口写在
//    **profile 目录下的 WebDriverBiDiServer.json**（{ws_host, ws_port}），
//    stdout 也会打 "WebDriver BiDi listening on ws://127.0.0.1:<port>"。
//    —— 读文件比解析 stdout 稳（stdout 可能被吞）。
// ② WebSocket 路径必须是 **`/session`**：`/` 连不上（101 前就 404），
//    `/session` 才 101 Switching Protocols。
// ③ 协议形状（实测报文，非记忆）：
//    session.new          → { sessionId, capabilities: { browserVersion, 'moz:profile', ... } }
//    browsingContext.getTree → { contexts: [{ context: "<uuid>", url, ... }] }
//    script.evaluate      → { type: 'success', result: { type: 'string', value: '<字符串>' } }
//    session.end          → {}
//    ⚠ evaluate 的返回值在 `result.value`（**不是** CDP 的 result.result.value）。
// ④ 与用户已在跑的 Firefox **互不干扰**（实测）：
//    `--new-instance --no-remote` + 独立 `--profile` 起的新实例，
//    用户原实例仍存活、其 profile 完好。⚠ 少了 --new-instance/--no-remote
//    就可能顶掉用户正在用的实例（这正是本机 2026-12-04 那次误伤的原因）。
//
// ⚠ 每次登录一个**一次性** profile，用完删（同 CDP 通路）：
//   复用目录里的 localStorage 还躺着上一个账号的 jwt，浏览器一开就被读到
//   → 判定「登录完成」→ 关窗 → 拿到的是旧账号。

import { spawn } from 'node:child_process'
import { existsSync, readFileSync, mkdirSync, rmSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 一次性 profile 的落点（与 CDP 通路同一个父目录，便于统一 sweep）。 */
const BASE = () => join(tmpdir(), 'magpie-providers-hub-login')

/** 找本机 Firefox。 */
export function findFirefox() {
  const plat = process.platform
  const candidates =
    plat === 'win32'
      ? [
          join(process.env.LOCALAPPDATA || '', 'Mozilla\\Firefox\\firefox.exe'),
          'C:\\Program Files\\Mozilla Firefox\\firefox.exe',
          'C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe',
        ]
      : plat === 'darwin'
        ? ['/Applications/Firefox.app/Contents/MacOS/firefox']
        : ['/usr/bin/firefox', '/usr/lib/firefox/firefox', '/snap/bin/firefox']
  for (const p of candidates) {
    try { if (p && existsSync(p)) return p } catch { /* ignore */ }
  }
  return null
}

/** 一次性 profile 目录（名字带 magicrew-login- 前缀，sweep 才认得）。 */
export function newProfileDir() {
  const d = join(BASE(), `magicrew-login-ff-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
  mkdirSync(d, { recursive: true })
  return d
}

/** 清残留：过期的 magicrew-login-* 一次性 profile（只删本插件造的目录名）。 */
export function sweepProfiles({ maxAgeMs = 2 * 3600_000 } = {}) {
  let names = []
  try { names = readdirSync(BASE()) } catch { return 0 }
  let removed = 0
  for (const name of names) {
    if (!/^magicrew-login-/.test(name)) continue
    const p = join(BASE(), name)
    try {
      const st = statSync(p)
      if (!st.isDirectory()) continue
      if (Date.now() - st.mtimeMs < maxAgeMs) continue
      rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
      removed++
    } catch { /* ignore */ }
  }
  return removed
}

/** 等 Firefox 写出 BiDi 端点文件（读文件，不解析 stdout）。 */
async function waitEndpoint(dir, timeoutMs = 15_000) {
  const f = join(dir, 'WebDriverBiDiServer.json')
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const raw = JSON.parse(readFileSync(f, 'utf8'))
      const host = String(raw.ws_host || '127.0.0.1')
      const port = Number(raw.ws_port)
      if (port > 0) return { host, port }
    } catch { /* 还没写出来 */ }
    await new Promise((r) => setTimeout(r, 250))
  }
  return null
}

/**
 * 拉起 Firefox 并连上 BiDi。
 *
 * ⚠⚠️ **`--new-instance --no-remote` 不能省**（2026-12-04 真机事故）：
 *    少了它们，Firefox 会复用/顶掉用户**正在使用的**那个实例 ——
 *    用户正在浏览的窗口当场消失（现象=「火狐崩了」）。
 *    独立 `--profile` + `--new-instance` = 完全隔离的新实例。
 *
 * ⚠ 同 CDP 通路：**必须 `detached: true` + `unref()`** ——
 *    承载它的 node 进程可能被回收/退出，父进程一死窗口就消失。
 *
 * @param {string} url        要打开的登录页
 * @param {string} [exePath]  指定用哪个 Firefox（载体页选择器传进来；不传 = 自动找）
 * @returns {Promise<{dir:string, child:import('node:child_process').ChildProcess, ws:WebSocket, send:Function}>}（与 CDP 通路同形状，只是协议不同）
 */
export async function launchFirefoxBrowser(url, exePath) {
  const exe = exePath || findFirefox()
  if (!exe) throw new Error('本机没找到 Firefox（Firefox 登录通路需要 Firefox）')
  sweepProfiles()
  const dir = newProfileDir()

  let child
  try {
    child = spawn(
      exe,
      [
        `--profile=${dir}`,
        '--remote-debugging-port=0',
        // ⚠ 隔离：另起实例、不复用用户已开的那个
        '--new-instance',
        '--no-remote',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-sync',
        '--disable-extensions',
        url,
      ],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      },
    )
    child.unref?.()
  } catch (e) {
    rmSync(dir, { recursive: true, force: true })
    throw new Error(`Firefox 启动失败：${e?.message ?? e}`)
  }

  const ep = await waitEndpoint(dir)
  if (!ep) {
    await killTree(child.pid, dir)
    rmSync(dir, { recursive: true, force: true })
    throw new Error('Firefox 起来了但 15 秒内没写出 BiDi 端点（可能被安全软件拦了远程调试）')
  }

  // ⚠ 路径必须是 /session：`/` 连不上（实测 101 前就 404）
  const wsUrl = `ws://${ep.host}:${ep.port}/session`
  let ws
  try {
    ws = new WebSocket(wsUrl)
  } catch (e) {
    await killTree(child.pid, dir)
    rmSync(dir, { recursive: true, force: true })
    throw new Error(`BiDi 连接失败：${e?.message ?? e}`)
  }

  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('BiDi 连接超时')), 10_000)
      ws.addEventListener('open', () => { clearTimeout(t); resolve() })
      ws.addEventListener('error', (e) => { clearTimeout(t); reject(new Error(`BiDi 连接失败：${e?.message ?? e}`)) })
    })
  } catch (e) {
    try { ws.close() } catch { /* ignore */ }
    await killTree(child.pid, dir)
    rmSync(dir, { recursive: true, force: true })
    throw e
  }

  // BiDi 的请求/响应配对（id ↔ promise）
  let nextId = 1
  const pending = new Map()
  ws.addEventListener('message', (ev) => {
    let msg
    try { msg = JSON.parse(ev.data) } catch { return }
    if (msg.id == null || !pending.has(msg.id)) return
    const p = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.type === 'error' || msg.error) p.reject(new Error(msg.message || JSON.stringify(msg.error ?? msg)))
    else p.resolve(msg.result)
  })
  const send = (method, params = {}) => {
    const id = nextId++
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      try {
        ws.send(JSON.stringify({ id, method, params }))
      } catch (e) {
        pending.delete(id)
        reject(e)
      }
    })
  }

  // 建会话（BiDi 要求先 session.new，后续命令才认这个 session）
  try {
    await send('session.new', { capabilities: { alwaysMatch: {} } })
  } catch (e) {
    try { ws.close() } catch { /* ignore */ }
    await killTree(child.pid, dir)
    rmSync(dir, { recursive: true, force: true })
    throw new Error(`BiDi 会话建立失败：${e?.message ?? e}`)
  }

  return { kind: 'bidi', dir, child, ws, send }
}

/**
 * 在页面上下文里读一次 localStorage（返回字符串）。
 * ⚠ BiDi 的返回形状是 `{ type, result: { type, value } }` —— 值在 **result.value**。
 *
 * ⚠ 选 tab 的口径与 CDP 通路一致：**优先挑 URL 含 hostFragment 的页**，
 *   挑不到就把所有页挨个试一遍（登录可能开新标签：微信/Google 授权页）。
 *   ⚠ 必须挨个试 —— 每个 context 的 localStorage 是各自 origin 独立的，
 *   只读第一个 tab 会永远读不到凭据。
 */
async function evaluate(session, expression, hostFragment) {
  const tree = await session.send('browsingContext.getTree', {})
  const contexts = tree?.contexts ?? []
  if (!contexts.length) throw new Error('没有可用的页面上下文')
  const frag = String(hostFragment ?? '').toLowerCase()
  const matched = frag
    ? contexts.filter((c) => String(c?.url ?? '').toLowerCase().includes(frag))
    : []
  // 匹配到的优先；匹配不到就把全部 context 都试一遍
  const ordered = [...matched, ...contexts.filter((c) => !matched.includes(c))]
  for (const ctx of ordered) {
    if (!ctx?.context) continue
    try {
      const reply = await session.send('script.evaluate', {
        expression,
        target: { context: ctx.context },
        awaitPromise: true,
        resultOwnership: 'none',
      })
      if (reply?.type === 'exception') continue
      const v = reply?.result?.value
      if (typeof v === 'string' && v) return v
    } catch { /* 这个 context 不行（可能正在导航）—— 试下一个 */ }
  }
  return ''
}

/** 从页面 localStorage 取 jwt + 组织码 + 显示名（一次求值）。 */
const READ_CREDS = `(() => {
  const raw = (k) => { try { return localStorage.getItem(k) || "" } catch { return "" } }
  const pick = (k) => {
    const s = raw(k)
    if (!s) return ""
    try { const o = JSON.parse(s); return typeof o === "object" && o ? String(o.value ?? "") : String(s) } catch { return s }
  }
  const obj = (k) => {
    try { const o = JSON.parse(raw(k)); return (o && typeof o === "object" ? (o.value ?? o) : null) || null } catch { return null }
  }
  const jwt = pick("MAGIC:user:authorization")
  const org = pick("MAGIC:user:organizationCode")
  if (!jwt || !jwt.startsWith("eyJ") || !org) return ""
  const ui = obj("MAGIC:user:userInfo") || {}
  const name = String(ui.phone || ui.email || ui.nickname || ui.real_name || "")
  return JSON.stringify({ jwt, org, name })
})()`

/**
 * 轮询读凭据，直到拿到（且与 baseline 不同）或超时。
 * @param {object} session  launchFirefoxBrowser 的返回值
 * @param {string} hostFragment  登录页 URL 里应包含的片段（用于挑 tab，与 CDP 通路同口径）
 */
export async function waitForCreds(session, hostFragment, { timeout = 300_000, interval = 1500, baseline = null } = {}) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    try {
      const raw = await evaluate(session, READ_CREDS, hostFragment)
      if (raw) {
        const o = JSON.parse(raw)
        if (o?.jwt?.startsWith('eyJ') && o?.org) {
          const same = baseline && o.jwt === baseline.jwt && o.org === baseline.org
          if (!same) return o
        }
      }
    } catch { /* 页面还在加载 / context 换了 —— 下一轮再试 */ }
    await new Promise((r) => setTimeout(r, interval))
  }
  return null
}

/**
 * 杀整棵进程树（Windows 上 process.kill 只杀 launcher，子进程会变孤儿）。
 *
 * ⚠⚠️ **`taskkill /T` 不够**（2026-12-04 实测）：Firefox 用 `-no-remote` 起的实例，
 *    其子进程（contentproc / socket process）会**脱离 launcher 的进程树**，
 *    `/T` 杀不到 → 它们变成孤儿，继续占着 profile 里的 sqlite 文件锁，
 *    于是 `rmSync(profile)` 报 "Device or resource busy"，登录目录删不掉、
 *    且孤儿进程一直跑着（实测残留 4 个 firefox.exe 活了十几分钟）。
 *    ⇒ 兜底：**按 profile 路径**把该实例的所有进程找出来再杀
 *      （命令行里带 `--profile=<dir>` 的就是它，包括它的 contentproc）。
 */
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
  if (profileDir) await killByProfile(profileDir)
}

/**
 * 按 profile 路径找并杀掉该 Firefox 实例的全部进程（含脱树的 contentproc）。
 * Windows 上用 wmic/CIM 太慢且会弹黑窗 —— 这里走 tasklist 的等价物不可靠，
 * 改用 PowerShell 的 CIM 查询（只在 Windows 上、只在 closeSession 收尾时调一次）。
 */
async function killByProfile(profileDir) {
  if (process.platform !== 'win32') return
  const ps = `$d='${String(profileDir).replace(/'/g, "''")}';` +
    `Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'firefox.exe' -and $_.CommandLine -like ('*' + $d + '*') } |` +
    ` ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
  try {
    await new Promise((resolve) => {
      const k = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
        { stdio: 'ignore', windowsHide: true })
      k.on('exit', resolve); k.on('error', resolve); setTimeout(resolve, 8000)
    })
  } catch { /* ignore */ }
}

/** 关 Firefox（先 session.end，再 taskkill 整棵树兜底），然后删 profile。 */
export async function closeSession(session) {
  if (!session) return
  try { await session.send('session.end', {}) } catch { /* ignore */ }
  try { session.ws?.close() } catch { /* ignore */ }
  await killTree(session.child?.pid, session.dir)
  // ⚠ 等进程真正退出再删：Firefox 的子进程被杀后，profile 里的文件锁要过一会儿才松，
  //    立刻 rm 会 EBUSY/EPERM 失败 → 留下垃圾目录（实测踩到：一次残留）。
  await waitExit(session.child?.pid, 5000)
  const dir = session.dir
  if (!dir) return
  // ⚠ rmSync 的 maxRetries/retryDelay 才是对付 Windows 文件锁的正确参数（手写 sleep 重试不覆盖 EPERM）
  for (let i = 0; i < 3; i++) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
      return
    } catch { await new Promise((r) => setTimeout(r, 500)) }
  }
}

/** 等进程退出（最多 timeoutMs）。 */
async function waitExit(pid, timeoutMs = 5000) {
  if (!pid) return
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let alive = true
    try {
      process.kill(pid, 0) // 0 号信号只探活，不真杀
    } catch {
      alive = false
    }
    if (!alive) return
    await new Promise((r) => setTimeout(r, 200))
  }
}
