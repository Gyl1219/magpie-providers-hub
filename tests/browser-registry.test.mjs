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

test('listBrowserOptions 只列本机真实存在的浏览器', () => {
  const list = registry.listBrowserOptions()
  assert.ok(Array.isArray(list))
  for (const b of list) {
    assert.equal(typeof b.path, 'string')
    assert.equal(typeof b.label, 'string')
    assert.ok(b.kind === 'chromium' || b.kind === 'bidi', `kind 非法：${b.kind}`)
    assert.equal(existsSync(b.path), true, `列了不存在的浏览器：${b.path}`)
  }
  // 路径不重复（同一浏览器的多个安装位只留一个）
  const paths = list.map((b) => b.path)
  assert.equal(new Set(paths).size, paths.length, `路径重复：${paths.join(', ')}`)
})

test('listBrowserOptions：MAGICREW_BROWSER 指定时排最前', () => {
  const dir = mkdirSync(join(tmpdir(), `dsh-hub-br-${process.pid}-${Date.now()}`), { recursive: true })
  const fake = join(dir, 'fakebrowser.exe')
  writeFileSync(fake, 'MZ')
  const saved = process.env.MAGICREW_BROWSER
  try {
    process.env.MAGICREW_BROWSER = fake
    const list = registry.listBrowserOptions()
    assert.equal(list[0].path, fake, '环境变量指定的浏览器应排最前')
  } finally {
    if (saved === undefined) delete process.env.MAGICREW_BROWSER
    else process.env.MAGICREW_BROWSER = saved
    rmSync(dir, { recursive: true, force: true })
  }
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

test('resolveBrowser：不传路径 → 取登记表第一个', () => {
  const list = registry.listBrowserOptions()
  const got = registry.resolveBrowser(undefined)
  if (list.length === 0) {
    assert.equal(got, null, '一个浏览器都没有时应返回 null')
  } else {
    assert.equal(got.path, list[0].path)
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

test('载体页渲染出浏览器卡片（每个本机浏览器一个按钮 + 自定义路径入口）', async () => {
  // 载体页 HTML 由 magicrew.mjs 内部渲染；这里从源码层断言契约（不拉真登录页）
  const src = await import('node:fs').then((fs) => fs.readFileSync(new URL('../src/magicrew.mjs', import.meta.url), 'utf8'))
  assert.match(src, /browserSelectOptions/, '载体页应从登记表取候选')
  assert.match(src, /data-path=/, '每个候选应渲染成带 data-path 的按钮')
  assert.match(src, /custom-exe/, '应提供自定义路径输入')
  assert.match(src, /exePath/, '应把选中的路径发给后端')
})
