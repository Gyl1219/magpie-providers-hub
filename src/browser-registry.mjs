// 登录用浏览器的登记表：候选检测 + 路径解析 + 协议分派。
//
// ═══ 背景（2026-12-04）═══
// 原来 magicrew-browser.mjs 的 findBrowser() 按顺序取**第一个存在的** Chromium，
// 没有选择界面 —— 用户装了 Edge 就永远开 Edge（Firefox 装了就装好，无入口）。
// 参考 magpie-community/plugins 的 browser-select-prompt 实现（inkstone/lib/browser.mjs）
// 做法：把本机能用的浏览器列出来给载体页选择，逐个检测存在性。
//
// ═══ FireFox 的特殊性 ═══
// Firefox 161 起 CDP 已删除 → 走 WebDriver BiDi 的专用通路（magicrew-bidi.mjs）。
// 本表只登记「有哪些浏览器」，协议分派在 launchBrowser() 里做。

import { existsSync } from 'node:fs'

/**
 * @typedef {Object} BrowserOption
 * @property {string} path    可执行文件绝对路径
 * @property {string} label   显示名（按钮文案）
 * @property {'chromium'|'bidi'} kind  协议系：chromium=CDP、bidi=Firefox
 */

/** 候选表（顺序即默认优先级；只收本机实际存在的）。 */
const CANDIDATES = process.platform === 'win32'
  ? [
      { path: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', label: 'Edge', kind: 'chromium' },
      { path: 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe', label: 'Edge', kind: 'chromium' },
      { path: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', label: 'Chrome', kind: 'chromium' },
      { path: 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe', label: 'Chrome', kind: 'chromium' },
      { path: 'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe', label: 'Brave', kind: 'chromium' },
      { path: 'C:\\Program Files\\Mozilla Firefox\\firefox.exe', label: 'Firefox', kind: 'bidi' },
      { path: 'C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe', label: 'Firefox', kind: 'bidi' },
    ]
  : process.platform === 'darwin'
    ? [
        { path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', label: 'Edge', kind: 'chromium' },
        { path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', label: 'Chrome', kind: 'chromium' },
        { path: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser', label: 'Brave', kind: 'chromium' },
        { path: '/Applications/Chromium.app/Contents/MacOS/Chromium', label: 'Chromium', kind: 'chromium' },
        { path: '/Applications/Firefox.app/Contents/MacOS/firefox', label: 'Firefox', kind: 'bidi' },
      ]
    : [
        { path: '/usr/bin/microsoft-edge', label: 'Edge', kind: 'chromium' },
        { path: '/usr/bin/google-chrome', label: 'Chrome', kind: 'chromium' },
        { path: '/usr/bin/google-chrome-stable', label: 'Chrome', kind: 'chromium' },
        { path: '/usr/bin/chromium', label: 'Chromium', kind: 'chromium' },
        { path: '/usr/bin/chromium-browser', label: 'Chromium', kind: 'chromium' },
        { path: '/usr/bin/firefox', label: 'Firefox', kind: 'bidi' },
      ]

/** 用户级覆盖：MAGICREW_BROWSER=<exe 路径> 指定登录浏览器（存在才收）。 */
function envOverride() {
  const raw = String(process.env.MAGICREW_BROWSER ?? '').trim()
  if (!raw) return null
  try {
    if (existsSync(raw)) return { path: raw, label: raw.split(/[\\/]/).pop() || raw, kind: kindFromName(raw), __override: true }
  } catch { /* ignore */ }
  return null
}

/** 按文件名猜协议系（Firefox → bidi，其余视为 chromium）。 */
export function kindFromName(name) {
  return /firefox|waterfox/i.test(name) ? 'bidi' : 'chromium'
}

/**
 * 列出本机实际存在的登录浏览器（按候选顺序，去重）。
 * @returns {BrowserOption[]}
 */
export function listBrowserOptions() {
  const out = []
  const seen = new Set()
  const push = (o) => {
    if (!o || !o.path || seen.has(o.path)) return
    if (!existsSync(o.path)) return
    seen.add(o.path)
    out.push({ path: o.path, label: o.label, kind: o.kind })
  }
  const env = envOverride()
  if (env) push(env) // 用户显式指定的排最前
  for (const c of CANDIDATES) push(c)
  return out
}

/**
 * 解析一个浏览器（显式路径优先，否则取第一个存在的候选）。
 * @param {string} [exePath]  用户从卡片面板里选的路径
 * @returns {BrowserOption|null}
 */
export function resolveBrowser(exePath) {
  if (exePath) {
    const p = String(exePath).trim()
    if (p && existsSync(p)) {
      const label = p.split(/[\\/]/).pop() || p
      return { path: p, label, kind: kindFromName(label) }
    }
    return null // 显式指定的路径不存在 → 直接报，不静默回退
  }
  const list = listBrowserOptions()
  return list[0] ?? null
}

/** 载体页用：候选按钮列表（存在的才列出来；一个都不存在时面板显示空态提示）。 */
export function browserSelectOptions() {
  return listBrowserOptions()
}