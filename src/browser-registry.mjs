// 登录用浏览器的登记表：候选检测 + 路径解析 + 协议分派。
//
// ═══ 背景（2026-12-04）═══
// 原来 magicrew-browser.mjs 的 findBrowser() 按顺序取**第一个存在的** Chromium，
// 没有选择界面 —— 用户装了 Edge 就永远开 Edge（Firefox 装了就装好，无入口）。
//
// ═══ 两层分栏（用户 2026-12-04 定）═══
// 载体页按协议分两栏：
//   · CDP 栏：Chrome / Brave / Edge / Chromium —— 每个浏览器一个按钮
//   · BiDi 栏：Firefox（原生 WebDriver BiDi）/ Chrome-bidi（CDP→BiDi 适配）
// **所有候选都列出来**，本机没装的置灰（installed:false），装了亮起。
//
// ═══ FireFox 的特殊性 ═══
// Firefox 161 起 CDP 已删除 → 走 WebDriver BiDi 的专用通路（magicrew-bidi.mjs）。
// Chrome/Edge/Brave/Chromium 走 CDP 通路（magicrew-browser.mjs）。
// Chrome-bidi 是给 Chrome 套一个 CDP→BiDi 的适配层（参考 chromium-bidi 的思路，
// 只实现本插件用到的 4 个命令），用于验证/对照 BiDi 通路。

import { existsSync } from 'node:fs'

/** 本机是否装了某个候选。 */
function installed(path) {
  try { return Boolean(path) && existsSync(path) } catch { return false }
}

/** Windows 上从环境变量拼常见安装位。 */
function winPaths(rel, env) {
  const pf = env.ProgramFiles || ''
  const pf86 = env['ProgramFiles(x86)'] || ''
  const local = env.LOCALAPPDATA || ''
  const join = (base) => base ? base.replace(/[\\/]+$/, '') + '\\' + rel : ''
  return [join(local), join(pf), join(pf86)].filter(Boolean)
}

/**
 * 全部登录浏览器候选（含未安装的），按协议分栏。
 * @returns {Array<{id:string,label:string,kind:'chromium'|'bidi',path:string,installed:boolean,adapter?:string,note?:string}>}
 */
export function listBrowserOptions({ env = process.env } = {}) {
  const plat = process.platform
  let list
  if (plat === 'win32') {
    const chrome = winPaths('Google\\Chrome\\Application\\chrome.exe', env)
    const brave = winPaths('BraveSoftware\\Brave-Browser\\Application\\brave.exe', env)
    const edge = winPaths('Microsoft\\Edge\\Application\\msedge.exe', env)
    // ⚠ Firefox 装在 `C:\Program Files\Mozilla Firefox\`（带空格的独立目录），不是 `Mozilla\Firefox\`
    const ff = winPaths('Mozilla Firefox\\firefox.exe', env)
    list = [
      { id: 'chrome', label: 'Chrome', kind: 'chromium', candidates: chrome },
      { id: 'brave', label: 'Brave', kind: 'chromium', candidates: brave },
      { id: 'edge', label: 'Edge', kind: 'chromium', candidates: edge },
      { id: 'chromium', label: 'Chromium', kind: 'chromium', candidates: [] },
      { id: 'firefox', label: 'Firefox', kind: 'bidi', candidates: ff },
      { id: 'chrome-bidi', label: 'Chrome-bidi', kind: 'bidi', adapter: 'cdp-bidi', candidates: chrome, note: 'Chrome 内核 · CDP→BiDi 适配' },
    ]
  } else if (plat === 'darwin') {
    list = [
      { id: 'chrome', label: 'Chrome', kind: 'chromium', candidates: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'] },
      { id: 'brave', label: 'Brave', kind: 'chromium', candidates: ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'] },
      { id: 'edge', label: 'Edge', kind: 'chromium', candidates: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'] },
      { id: 'chromium', label: 'Chromium', kind: 'chromium', candidates: ['/Applications/Chromium.app/Contents/MacOS/Chromium'] },
      { id: 'firefox', label: 'Firefox', kind: 'bidi', candidates: ['/Applications/Firefox.app/Contents/MacOS/firefox'] },
      { id: 'chrome-bidi', label: 'Chrome-bidi', kind: 'bidi', adapter: 'cdp-bidi', candidates: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'], note: 'Chrome 内核 · CDP→BiDi 适配' },
    ]
  } else {
    list = [
      { id: 'chrome', label: 'Chrome', kind: 'chromium', candidates: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'] },
      { id: 'brave', label: 'Brave', kind: 'chromium', candidates: ['/usr/bin/brave-browser'] },
      { id: 'edge', label: 'Edge', kind: 'chromium', candidates: ['/usr/bin/microsoft-edge'] },
      { id: 'chromium', label: 'Chromium', kind: 'chromium', candidates: ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'] },
      { id: 'firefox', label: 'Firefox', kind: 'bidi', candidates: ['/usr/bin/firefox', '/usr/lib/firefox/firefox', '/snap/bin/firefox'] },
      { id: 'chrome-bidi', label: 'Chrome-bidi', kind: 'bidi', adapter: 'cdp-bidi', candidates: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'], note: 'Chrome 内核 · CDP→BiDi 适配' },
    ]
  }

  // 每个候选：找第一个存在的安装位；全都不存在 → 保留条目（installed:false）
  for (const item of list) {
    const hit = item.candidates.find((p) => installed(p)) || ''
    // ⚠ 未安装时 path 必须是空串：调用方（baizhi 等）会拿它直接 spawn，
    //   填一个不存在的候选路径会 ENOENT。UI 仍靠 id/label 显示整行并置灰。
    item.path = hit
    item.installed = Boolean(hit)
  }
  return list
}

/** 载体页按钮：全量列表（包含未安装的，由页面置灰）。 */
export function browserSelectOptions() {
  return listBrowserOptions()
}

/** 按可执行文件名猜协议系（Firefox → bidi，其余视为 chromium）。 */
export function kindFromName(name) {
  return /firefox|waterfox/i.test(String(name)) ? 'bidi' : 'chromium'
}

/**
 * 解析一个浏览器（显式 id/路径/选项对象优先，否则取第一个已安装的候选）。
 * @param {string|object} [exePath]
 * @param {string} [mode]  'cdp' | 'bidi' | 'auto'（默认）
 * @returns {{path:string,label:string,kind:'chromium'|'bidi',adapter?:string}|null}
 */
export function resolveBrowser(exePath, mode = 'auto') {
  const all = browserSelectOptions()

  if (exePath && typeof exePath === 'object') {
    const hit = all.find((b) => b.id === exePath.id)
    if (hit) return { path: hit.path, label: hit.label, kind: hit.kind, adapter: hit.adapter }
    return null
  }

  const raw = String(exePath ?? '').trim()
  if (raw) {
    const byId = all.find((b) => b.id === raw)
    if (byId) {
      if (!byId.installed) return null
      return { path: byId.path, label: byId.label, kind: byId.kind, adapter: byId.adapter }
    }
    if (installed(raw)) {
      const kind = mode === 'bidi' ? 'bidi' : mode === 'cdp' ? 'chromium' : kindFromName(raw)
      return { path: raw, label: raw.split(/[\\/]/).pop() || raw, kind }
    }
    return null // 显式指定的路径不存在 → 直接报，不静默回退
  }

  const pool = mode === 'bidi'
    ? all.filter((b) => b.kind === 'bidi')
    : mode === 'cdp'
      ? all.filter((b) => b.kind === 'chromium')
      : all
  const hit = pool.find((b) => b.installed)
  return hit ? { path: hit.path, label: hit.label, kind: hit.kind, adapter: hit.adapter } : null
}
