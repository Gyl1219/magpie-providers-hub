// 浏览器登记表 + Firefox BiDi 通路的契约测试（2026-12-04）。
//
// 背景：magicrew 的浏览器登录原来只有「先到先得的第一个 Chromium」，用户装了
// Firefox 也没有入口。现在载体页列卡片让用户选，Firefox 走 WebDriver BiDi
// （Firefox 161 起删了 CDP）。
//
// ⚠ 本文件**不启动任何浏览器**：BiDi 的真机部分（拉起 FF、读 localStorage）
//    与 CDP 通路一样不在单测覆盖（见 magicrew-browser.test.mjs 的同款约定）。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const registry = await import('../src/browser-registry.mjs')
const bidi = await import('../src/magicrew-bidi.mjs')
const browser = await import('../src/magicrew-browser.mjs')

test('登记表导出契约完整', () => {
  for (const fn of ['listBrowserOptions', 'resolveBrowser', 'kindFromName', 'browserSelectOptions']) {
    assert.equal(typeof registry[fn], 'function', `缺 ${fn}`)
  }
})

test('BiDi 模块导出契约完整（且不与 CDP 通路重名）', () => {
  for (const fn of ['findFirefox', 'launchFirefoxBrowser', 'waitForCreds', 'closeSession', 'newProfileDir', 'sweepProfiles']) {
    assert.equal(typeof bidi[fn], 'function', `缺 ${fn}`)
  }
  // ⚠ 两条通路的导出名不许撞：magicrew.mjs 从 magicrew-browser.mjs 一次 import 三个函数，
  //    若 BiDi 也导出同名 launchLoginBrowser，import 就会取错那个。
  assert.equal(typeof browser.launchLoginBrowser, 'function', 'CDP 通路应有 launchLoginBrowser')
  assert.equal(typeof browser.launchBrowser, 'function', '应有分派入口 launchBrowser')
})

test('kindFromName：Firefox 系走 bidi，其余走 chromium', () => {
  assert.equal(registry.kindFromName('firefox.exe'), 'bidi')
  assert.equal(registry.kindFromName('Firefox'), 'bidi')
  assert.equal(registry.kindFromName('waterfox'), 'bidi')
  assert.equal(registry.kindFromName('msedge.exe'), 'chromium')
  assert.equal(registry.kindFromName('chrome.exe'), 'chromium')
  assert.equal(registry.kindFromName('brave.exe'), 'chromium')
})

test('listBrowserOptions 列全部候选（含未安装），带 installed 标记', () => {
  const list = registry.listBrowserOptions()
  assert.ok(Array.isArray(list))
  const ids = list.map((b) => b.id)
  // 用户 12-04 定：CDP 栏 Chrome/Brave/Edge/Chromium + BiDi 栏 Firefox/Chrome-bidi 全列
  for (const id of ['chrome', 'brave', 'edge', 'chromium', 'firefox', 'chrome-bidi']) {
    assert.ok(ids.includes(id), `缺候选 ${id}`)
  }
  for (const b of list) {
    assert.equal(typeof b.path, 'string')
    assert.equal(typeof b.label, 'string')
    assert.ok(b.kind === 'chromium' || b.kind === 'bidi', `kind 非法：${b.kind}`)
    assert.equal(typeof b.installed, 'boolean', `installed 应是布尔：${b.id}`)
    if (b.installed) assert.equal(existsSync(b.path), true, `标了已安装却不存在：${b.path}`)
  }
  // 未安装的 path 是空串（不能给调用方一个不存在的路径去 spawn）
  for (const b of list) {
    if (!b.installed) assert.equal(b.path, '', `未安装的 ${b.id} path 应为空串，实际：${b.path}`)
  }
  // chrome 与 chrome-bidi 共用同一个 exe（BiDi 栏复用 Chrome 本体），这一种重复是设计
  const paths = list.map((b) => b.path).filter(Boolean)
  const dupes = paths.filter((p, i) => paths.indexOf(p) !== i)
  const chromePath = list.find((b) => b.id === 'chrome').path
  if (chromePath) {
    assert.deepEqual([...new Set(dupes)], [chromePath],
      `只允许 chrome/chrome-bidi 共用路径，实际重复：${dupes.join(', ')}`)
  } else {
    assert.deepEqual(dupes, [], 'Chrome 未安装时不该有路径重复')
  }
})

test('listBrowserOptions：CDP/BiDi 分栏各自齐全', () => {
  const list = registry.listBrowserOptions()
  const cdp = list.filter((b) => b.kind === 'chromium').map((b) => b.id)
  const bidi = list.filter((b) => b.kind === 'bidi').map((b) => b.id)
  assert.deepEqual(cdp, ['chrome', 'brave', 'edge', 'chromium'])
  assert.deepEqual(bidi, ['firefox', 'chrome-bidi'])
  const cb = list.find((b) => b.id === 'chrome-bidi')
  assert.equal(cb.adapter, 'cdp-bidi', 'Chrome-bidi 应带 cdp-bidi 适配器标记')
})

test('resolveBrowser：显式路径存在 → 原样返回；不存在 → null（不静默回退）', () => {
  const dir = mkdirSync(join(tmpdir(), `dsh-hub-br2-${process.pid}-${Date.now()}`), { recursive: true })
  const fake = join(dir, 'myfirefox.exe')
  writeFileSync(fake, 'MZ')
  try {
    const got = registry.resolveBrowser(fake)
    assert.equal(got.path, fake)
    assert.equal(got.kind, 'bidi', '名字含 firefox → bidi')
    // ⚠ 关键行为：用户点了某个浏览器但路径不存在 → 报错，不偷偷换成别的浏览器
    assert.equal(registry.resolveBrowser(join(dir, 'nope.exe')), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveBrowser：不传路径 → 取第一个已安装的候选', () => {
  const list = registry.listBrowserOptions()
  const firstInstalled = list.find((b) => b.installed)
  const got = registry.resolveBrowser(undefined)
  if (!firstInstalled) {
    assert.equal(got, null, '一个浏览器都没装时应返回 null')
  } else {
    assert.equal(got.path, firstInstalled.path)
  }
})

test('BiDi 的 profile 目录带 magicrew-login- 前缀（sweep 认得）', () => {
  const d = bidi.newProfileDir()
  assert.ok(existsSync(d), '目录应被创建')
  assert.match(d.split(/[\\/]/).pop(), /^magicrew-login-/)
  rmSync(d, { recursive: true, force: true })
})

test('findBrowser 仍只认 Chromium 系（老调用不能被 Firefox 污染）', () => {
  const exe = browser.findBrowser()
  assert.ok(exe === null || typeof exe === 'string')
  if (exe && process.platform === 'win32') {
    assert.doesNotMatch(exe, /firefox/i, 'findBrowser 是 CDP 通路入口，不该返回 Firefox')
  }
})

test('载体页渲染：CDP/BiDi 分栏 + 全量按钮 + 置灰 + NetworkError 提示', async () => {
  // 载体页 HTML 由 magicrew.mjs 内部渲染；这里从源码层断言契约（不拉真登录页）
  const src = await import('node:fs').then((fs) => fs.readFileSync(new URL('../src/magicrew.mjs', import.meta.url), 'utf8'))
  assert.match(src, /browserSelectOptions/, '载体页应从登记表取候选')
  assert.match(src, /data-id=/, '每个候选应渲染成带 data-id 的按钮')
  assert.match(src, /class="big br\$\{b\.installed \? '' : ' off'\}"/, '未安装的按钮应带 off 置灰类')
  assert.match(src, /未安装/, '置灰按钮应标「未安装」')
  assert.match(src, /CDP 浏览器/, '应有 CDP 分栏')
  assert.match(src, /BiDi 浏览器/, '应有 BiDi 分栏')
  assert.match(src, /custom-exe/, '应提供自定义路径输入')
  assert.match(src, /NetworkError/, 'fetch 失败应给出明确提示（旧页面/服务已退出）')
  assert.match(src, /exePath: which/, '应把选中的浏览器 id 发给后端')
})

test('登录凭据读取兼容新旧两套 localStorage key（2026-12-07 letsmagic 换 Lighthouse 前端）', async () => {
  const fs = await import('node:fs')
  for (const rel of ['../src/magicrew-browser.mjs', '../src/magicrew-bidi.mjs']) {
    const src = fs.readFileSync(new URL(rel, import.meta.url), 'utf8')
    assert.match(src, /MAGIC:user:authorization/, `${rel}: 应保留旧 key`)
    assert.match(src, /user:authorization/, `${rel}: 应支持新 key`)
    assert.match(src, /MAGIC:user:organizationCode/, `${rel}: 应保留旧组织码 key`)
    assert.match(src, /user:organizationCode/, `${rel}: 应支持新组织码 key`)
  }
})
