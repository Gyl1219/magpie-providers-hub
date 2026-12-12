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
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { killTree, waitExit } from './proc-cleanup.mjs'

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

  // ⚠ 禁用无障碍（a11y）层：豆包 / TextInputHost 这类 a11y 客户端会挂到默认开启
  //    a11y 的窗口上，登录窗出现/消失时在非主线程释放 XPCOM 引用 → Firefox 断言崩溃
  //    （2026-12-04 真机：用户的 FF 在登录窗开着期间崩了 6 个 content 进程，
  //      .extra 里记着 AccessibilityClient=Doubao.exe/TextInputHost.exe）。
  //    登录窗只需要人点鼠标，不需要 a11y。
  try {
    writeFileSync(join(dir, 'user.js'),
      'user_pref("accessibility.force_disabled", 1);\n' +
      'user_pref("browser.tabs.warnOnClose", false);\n', 'utf8')
  } catch { /* ignore */ }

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
  // ⚠ ws 一关，所有在途请求必须立刻 reject —— 否则 `browser.close` 之后
  //    紧跟的 `session.end` 会永远等不到响应，closeSession 直接挂死
  //    （2026-12-04 真机验证时踩到：脚本跑了 240s 超时被杀）。
  const failPending = (why) => {
    for (const [, p] of pending) { try { p.reject(new Error(why)) } catch { /* ignore */ } }
    pending.clear()
  }
  ws.addEventListener('close', () => failPending('连接已关闭'))
  ws.addEventListener('error', () => failPending('连接错误'))
  const send = (method, params = {}, timeoutMs = 10_000) => {
    const id = nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`BiDi 命令超时：${method}`))
      }, timeoutMs)
      pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
      })
      try {
        ws.send(JSON.stringify({ id, method, params }))
      } catch (e) {
        clearTimeout(timer)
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
    failPending('会话建立失败')
    await killTree(child.pid, dir)
    rmSync(dir, { recursive: true, force: true })
    throw new Error(`BiDi 会话建立失败：${e?.message ?? e}`)
  }

  return { kind: 'bidi', dir, child, ws, send }
}

/**
 * 把本实例的浏览器窗口带到前台（仅 Windows；找不到就静默放弃）。
 * @param {string} profileDir 本实例的一次性 profile（命令行匹配用）
 * @param {string} imageName  映像名
 */
export async function bringToFront(profileDir, imageName = 'firefox.exe', timeoutMs = 15_000) {
  if (process.platform !== 'win32' || !profileDir) return false
  const ps = `$d='${String(profileDir).replace(/'/g, "''")}';` +
    `Add-Type -Namespace Win -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);' -ErrorAction SilentlyContinue;` +
    `$found=$false;` +
    `foreach ($pr in (Get-CimInstance Win32_Process | Where-Object { $_.Name -eq '${imageName.replace(/'/g, "''")}' -and $_.CommandLine -like ('*' + $d + '*') })) {` +
    `  $p = Get-Process -Id $pr.ProcessId -ErrorAction SilentlyContinue;` +
    `  if ($p -and $p.MainWindowHandle -ne 0) { [Win.U]::ShowWindow($p.MainWindowHandle, 9) | Out-Null; [Win.U]::SetForegroundWindow($p.MainWindowHandle) | Out-Null; $found=$true; break }` +
    `}; if ($found) { 'FRONTED' } else { 'NO-WINDOW' }`
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const out = await new Promise((resolve) => {
      let buf = ''
      try {
        const k = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
          { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
        k.stdout?.on('data', (b) => { buf += b.toString() })
        k.on('exit', () => resolve(buf))
        k.on('error', () => resolve(''))
        setTimeout(() => { try { k.kill() } catch { /* ignore */ } ; resolve(buf) }, 10_000)
      } catch { resolve('') }
    })
    if (/FRONTED/.test(out)) return true
    await new Promise((r) => setTimeout(r, 800))
  }
  return false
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

/** 从页面 localStorage 取 jwt + 组织码 + 显示名（一次求值）。
 *
 * ⚠ 2026-12-07：letsmagic 前端换成 "Lighthouse Engine" 新架构后，登录态从
 *    `MAGIC:user:authorization` 改存 **`user:authorization`**（值仍是 `{key,value}`
 *    对象；同套还有 `user:organizationCode` / `user:userInfo`）。两套 key 都认，
 *    兼容旧版页面（magicrew.ai 国际站可能还是旧前端）。
 */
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
  const pickAny = (...keys) => { for (const k of keys) { const v = pick(k); if (v) return v } return "" }
  const objAny = (...keys) => { for (const k of keys) { const v = obj(k); if (v) return v } return null }
  const jwt = pickAny("MAGIC:user:authorization", "user:authorization")
  const org = pickAny("MAGIC:user:organizationCode", "user:organizationCode")
  if (!jwt || !jwt.startsWith("eyJ") || !org) return ""
  const ui = objAny("MAGIC:user:userInfo", "user:userInfo") || {}
  const name = String(ui.phone || ui.email || ui.nickname || ui.real_name || "")
  return JSON.stringify({ jwt, org, name })
})()`

/**
 * 轮询读凭据，直到拿到（且与 baseline 不同）或超时。
 * @param {object} session  launchFirefoxBrowser 的返回值
 * @param {string} hostFragment  登录页 URL 里应包含的片段（用于挑 tab，与 CDP 通路同口径）
 */
export async function waitForCreds(session, hostFragment, { timeout = 300_000, interval = 1500, baseline = null, pollExtra = null, shouldStop = null } = {}) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    // ①″ 已从日常浏览器读到凭据并 settle → 立即收工
    if (typeof shouldStop === 'function' && shouldStop()) return null
    // 额外的凭据来源（可选）
    if (typeof pollExtra === 'function') {
      try { const extra = await pollExtra(); if (extra) return extra } catch { /* 下一轮 */ }
    }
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
 *
 * ⚠⚠️ **绝不能只凭 pid 就 taskkill**（2026-12-04 真机事故：用户的 Firefox 崩了）：
 *    launcher 可能早已退出，Windows 会**复用 pid**；此时 `taskkill /PID <复用后的pid> /T /F`
 *    会把无辜进程（可能正是用户日常的 Firefox）整棵树强杀。
 *    ⇒ 杀之前必须**校验该 pid 的命令行仍带本实例的 profile 路径**；
 *      校验不通过（或查询失败）就**不按 pid 杀**，只走 killByProfile 的路径匹配。
 *
 * （实现在 proc-cleanup.mjs —— 三条通路 CDP / Firefox BiDi / Chrome-bidi 共用一份，
 *   避免三处各写一遍又漂移。）
 */

/**
 * 关 Firefox：**优雅优先**，绝不先强杀。
 *
 * ⚠️ 2026-12-04 真机事故的修法：上一版直接 `session.end` + taskkill /T /F。
 *    Firefox 的登录窗和用户日常窗共享 Windows 的 a11y（无障碍）层
 *    （豆包 / TextInputHost 这类客户端），强杀会在非主线程释放 XPCOM 引用，
 *    触发 `MOZ_RELEASE_ASSERT(NS_IsMainThread())` —— 用户看到的「火狐崩了」。
 *    现在：① `browser.close`（BiDi 标准关窗命令，实测 1.25s 自退）
 *         ② 等进程**自己退出**（最多 8s）
 *         ③ 只有赖着不走才落到校验过的强杀。
 */
export async function closeSession(session) {
  if (!session) return
  // 只发 browser.close（BiDi 标准关窗；实测 1.25s 自退）。
  // ⚠ 不要紧跟 session.end：浏览器一开始退，ws 就断，session.end 的响应永远等不到
  //   ——上一版就挂死在这（2026-12-04 验证脚本 240s 超时）。
  try { await session.send('browser.close', {}, 5000) } catch { /* ignore */ }
  try { session.ws?.close() } catch { /* ignore */ }
  await waitExit(session.child?.pid, 8000)
  await killTree(session.child?.pid, session.dir)
  // ⚠ 等进程真正退出再删：Firefox 的子进程被杀后，profile 里的文件锁要过一会儿才松，
  //    立刻 rm 会 EBUSY/EPERM 失败 → 留下垃圾目录（实测踩到：一次残留）。
  await waitExit(session.child?.pid, 3000)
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
