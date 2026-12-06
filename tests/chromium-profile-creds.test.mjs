// chromium-profile-creds：从 Edge/Chrome/Brave/Chromium 的 LevelDB 读登录态。
// 本测试不依赖真实登录数据：验证导出/枚举/无数据返回 null。

import { test } from 'node:test'
import assert from 'node:assert/strict'

const mod = await import('../src/chromium-profile-creds.mjs')

test('导出契约完整', () => {
  assert.equal(typeof mod.listChromiumLevelDbDirs, 'function')
  assert.equal(typeof mod.readCredsFromChromiumProfile, 'function')
})

test('listChromiumLevelDbDirs 返回数组（不抛）', () => {
  const list = mod.listChromiumLevelDbDirs()
  assert.ok(Array.isArray(list))
  for (const d of list) assert.equal(typeof d, 'string')
})

test('readCredsFromChromiumProfile：无该站点数据 → null', async () => {
  assert.equal(await mod.readCredsFromChromiumProfile('no-such-site.invalid'), null)
})