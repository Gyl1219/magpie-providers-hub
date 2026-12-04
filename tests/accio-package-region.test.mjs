// Accio x-package-region / 团队身份头回归（上游 f2ba0a26ad / issue #177）。
//
// 三件事：
//   1. region='global' → x-package-region: GLOBAL（国际站才有 9 个 GPT 模型）
//   2. region='cn'     → x-package-region: CN（官方实现对 cn 也发，不是不发）
//   3. 无 region / 空串 → 完全不发该头（绝不发空字符串头）
// 附带：teamId / routeRegion 有值才发。

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { accioHeaders } = await import('../src/accio.mjs')

test('x-package-region：global → GLOBAL', () => {
  assert.equal(accioHeaders({ region: 'global' })['x-package-region'], 'GLOBAL')
})

test('x-package-region：cn → CN', () => {
  assert.equal(accioHeaders({ region: 'cn' })['x-package-region'], 'CN')
})

test('x-package-region：无 region 时不带该头', () => {
  assert.equal('x-package-region' in accioHeaders({}), false)
  assert.equal('x-package-region' in accioHeaders({ region: '' }), false)
  assert.equal('x-package-region' in accioHeaders({ region: 'unknown' }), false)
})

test('团队身份头：有值才发，空串不发', () => {
  const withTeam = accioHeaders({ region: 'cn', teamId: ' t-1 ', routeRegion: ' cn-north ' })
  assert.equal(withTeam['x-team-id'], 't-1')
  assert.equal(withTeam['x-accio-route-region'], 'cn-north')
  const noTeam = accioHeaders({ region: 'cn', teamId: '   ', routeRegion: '' })
  assert.equal('x-team-id' in noTeam, false)
  assert.equal('x-accio-route-region' in noTeam, false)
})

test('任何头都不得是空字符串', () => {
  const headers = accioHeaders({ region: 'global', teamId: '', routeRegion: '', sgcookie: '' })
  for (const [k, v] of Object.entries(headers)) {
    assert.notEqual(v, '', `头 ${k} 是空串`)
  }
})
