// 浏览器进程收尾（Windows 专用加固）：**先优雅关闭，杀之前校验 PID 归属**。
//
// ═══ 为什么单独抽出来（2026-12-04 真机事故）════════════════════════════
// 用户点登录后自己的 Firefox 崩了（6 个 content 进程，断言
// MOZ_RELEASE_ASSERT(NS_IsMainThread())，.extra 记着豆包/TextInputHost 是
// a11y 客户端）。两条怀疑通道都在这里堵死：
//
// ① **PID 复用误杀**：spawn 得到的 launcher 可能早已退出，Windows 会复用 pid；
//    直接 `taskkill /PID <pid> /T /F` 会把复用该 pid 的无辜进程（可能正是用户
//    日常的浏览器）整棵树强杀。
//    ⇒ 杀之前必须查该 pid 的**命令行是否仍带本实例的 profile 路径**；
//      查不到、查询失败、命令行不匹配 → **不按 pid 杀**（fail-safe）。
//
// ② **强杀破坏 a11y 层**：浏览器窗口还开着时被 /F 强杀，Windows a11y 客户端
//    （豆包 / 输入法 TextInputHost）在共享的 XPCOM 通道上释放引用 → 浏览器
//    断言崩溃。⇒ closeSession 一律先发标准关闭命令（CDP Browser.close /
//    BiDi browser.close），等进程自己退，只有超时才落到校验过的强杀。
//
// ⚠ 本模块只在 Windows 上做进程查询；其它平台用 process.kill。

import { spawn } from 'node:child_process'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 该 pid 现在是否仍属于本实例（命令行带本实例 profile 路径）。失败一律 false。 */
export async function pidOwnsProfile(pid, profileDir, imageName = 'firefox.exe') {
  if (!pid || !profileDir || process.platform !== 'win32') return false
  const d = String(profileDir).replace(/'/g, "''")
  const ps = `$p=Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}';` +
    `if ($p -and $p.Name -eq '${String(imageName).replace(/'/g, "''")}' -and $p.CommandLine -like ('*' + '${d}' + '*')) { 'OWNED' } else { 'NOT-OWNED' }`
  return await new Promise((resolve) => {
    let out = ''
    try {
      const k = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
        { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
      k.stdout?.on('data', (b) => { out += b.toString() })
      // ⚠ 必须精确比较：上一版用 /OWNED/.test(out)，而 'NOT-OWNED' 也包含 'OWNED'
      //    → 归属校验恒真 → 等于没防 PID 复用（2026-12-04 验证时它把测试进程自己杀了）。
      k.on('exit', () => resolve(out.trim() === 'OWNED'))
      k.on('error', () => resolve(false))
      setTimeout(() => { try { k.kill() } catch { /* ignore */ } ; resolve(false) }, 8000)
    } catch { resolve(false) }
  })
}

/** 按 profile 路径杀掉该实例的全部进程（含脱树的 contentproc）。 */
export async function killByProfile(profileDir, imageName = 'firefox.exe') {
  if (!profileDir || process.platform !== 'win32') return
  const ps = `$d='${String(profileDir).replace(/'/g, "''")}';` +
    `Get-CimInstance Win32_Process | Where-Object { $_.Name -eq '${String(imageName).replace(/'/g, "''")}' -and $_.CommandLine -like ('*' + $d + '*') } |` +
    ` ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
  await new Promise((resolve) => {
    try {
      const k = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
        { stdio: 'ignore', windowsHide: true })
      k.on('exit', resolve); k.on('error', resolve); setTimeout(resolve, 8000)
    } catch { resolve() }
  })
}

/**
 * 杀整棵树。**先校验 pid 归属**（见文件头①），校验不过就只走 profile 路径匹配。
 * @param {number} pid
 * @param {string} profileDir
 * @param {string} imageName 进程映像名（firefox.exe / chrome.exe / msedge.exe …）
 */
export async function killTree(pid, profileDir, imageName = 'firefox.exe') {
  if (pid && process.platform === 'win32') {
    if (await pidOwnsProfile(pid, profileDir, imageName)) {
      await new Promise((resolve) => {
        const k = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
        k.on('exit', resolve); k.on('error', resolve); setTimeout(resolve, 5000)
      })
    }
  } else if (pid) {
    try { process.kill(pid, 'SIGKILL') } catch { /* ignore */ }
  }
  if (profileDir) await killByProfile(profileDir, imageName)
}

/** 等进程退出（最多 timeoutMs）。 */
export async function waitExit(pid, timeoutMs = 5000) {
  if (!pid) return
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let alive = true
    try { process.kill(pid, 0) } catch { alive = false }
    if (!alive) return
    await sleep(200)
  }
}