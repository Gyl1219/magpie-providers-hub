// firefox-profile-creds：从用户日常 Firefox profile 的 localStorage 读凭据。
// 只在 handoff（①′ 用选定浏览器登录）时启用；本测试用假 profile，不碰真实用户数据。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const mod = await import('../src/firefox-profile-creds.mjs')

test('导出契约完整', () => {
  assert.equal(typeof mod.listFirefoxProfiles, 'function')
  assert.equal(typeof mod.readCredsFromFirefoxProfile, 'function')
})

test('listFirefoxProfiles 返回数组（不抛）', () => {
  const list = mod.listFirefoxProfiles()
  assert.ok(Array.isArray(list))
})

test('readCredsFromFirefoxProfile：不存在的站点 → null', async () => {
  assert.equal(await mod.readCredsFromFirefoxProfile('no-such-site.invalid'), null)
})

test('readCredsFromFirefoxProfile：从假 profile 的 localStorage sqlite 读出凭据（新/旧 key 都认）', async () => {
  const fakeAppData = mkdtempSync(join(tmpdir(), 'ffprof-'))
  const root = join(fakeAppData, 'Mozilla', 'Firefox')
  const prof = join(root, 'Profiles', 'test.default')
  const mkDb = (origin, rows) => {
    const ls = join(prof, 'storage', 'default', origin, 'ls')
    mkdirSync(ls, { recursive: true })
    const db = new DatabaseSync(join(ls, 'data.sqlite'))
    db.exec('CREATE TABLE data (key TEXT PRIMARY KEY, value BLOB)')
    const ins = db.prepare('INSERT INTO data (key, value) VALUES (?, ?)')
    for (const [k, v] of rows) ins.run(k, Buffer.from(v, 'utf8'))
    db.close()
  }
  // 新格式（Lighthouse）：user:authorization，值为 {key,value}
  mkDb('https+++new.example.com', [
    ['user:authorization', JSON.stringify({ key: 'authorization', value: 'eyJNEWTEST":jwt' })],
    ['user:organizationCode', JSON.stringify({ key: 'organizationCode', value: 'ORG-NEW' })],
    ['user:userInfo', JSON.stringify({ key: 'userInfo', value: { nickname: 'tester' } })],
  ])
  // 旧格式：MAGIC:user:*
  mkDb('https+++old.example.com', [
    ['MAGIC:user:authorization', 'eyJOLDTEST":jwt'],
    ['MAGIC:user:organizationCode', 'ORG-OLD'],
  ])

  const saved = process.env.APPDATA
  process.env.APPDATA = fakeAppData
  try {
    const n = await mod.readCredsFromFirefoxProfile('new.example.com')
    assert.equal(n?.jwt, 'eyJNEWTEST":jwt')
    assert.equal(n?.org, 'ORG-NEW')
    assert.equal(n?.name, 'tester')
    const o = await mod.readCredsFromFirefoxProfile('old.example.com')
    assert.equal(o?.jwt, 'eyJOLDTEST":jwt')
    assert.equal(o?.org, 'ORG-OLD')
  } finally {
    if (saved === undefined) delete process.env.APPDATA
    else process.env.APPDATA = saved
    rmSync(fakeAppData, { recursive: true, force: true })
  }
})