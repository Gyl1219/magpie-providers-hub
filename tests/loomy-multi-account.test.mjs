// Loomy 多账号目录并集回归（上游 7f4f4e4b5b / GitHub #207）。
//
// 缺陷：目录原只拉「手动顺序里第一个可用账号」的远端目录 → 第二账号独有的模型
// 在模型选择器里永远选不到。修复：逐账号拉取、按 id 去重先到先得、单账号失败不
// 拖垮整体、全空才算失败。
//
// 本仓薄移植：聚合层按 channel.id 只缓存一份凭据，正常只传单对象；数组形态是为
// 账号池/测试准备的等价入口。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-hub-loomy-union-'))
process.env.DSH_HUB_SNAPSHOT_PATH = join(sandbox, 'snapshot.js')

const { loomyChannel, mergeLoomyRemoteCatalogs } = await import('../src/loomy.mjs')

test.after(() => { rmSync(sandbox, { recursive: true, force: true }) })

const row = (id, name) => ({ id, name, type: 'chat', context_length: 128000, max_output_tokens: 8192 })

const stubFetchByToken = (byToken) => {
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url
    if (!url.endsWith('/models')) return new Response('{}', { status: 200 })
    const token = init?.headers?.token
    const rows = byToken[token]
    if (rows === undefined) return new Response('err', { status: 500 })
    return new Response(JSON.stringify({ object: 'list', data: rows }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return { restore: () => { globalThis.fetch = original } }
}

test('mergeLoomyRemoteCatalogs：按 id 去重、先到先得', () => {
  const merged = mergeLoomyRemoteCatalogs([
    { a: { name: 'A-first' }, b: { name: 'B' } },
    { a: { name: 'A-second' }, c: { name: 'C' } },
  ])
  assert.deepEqual(Object.keys(merged).sort(), ['a', 'b', 'c'])
  assert.equal(merged.a.name, 'A-first', '同 id 必须保留先出现的那份')
})

test('两账号目录并集：10 + 2（重叠 1）→ 11 条，且第二账号独有模型可选', async () => {
  const ten = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9', 'shared'].map((id) => row(id, id))
  const two = [row('shared', 'shared-from-B'), row('only-b', 'Only B')]
  const stub = stubFetchByToken({ 'tok-A': ten, 'tok-B': two })
  try {
    const merged = await loomyChannel.catalog([{ access_token: 'tok-A' }, { access_token: 'tok-B' }])
    assert.equal(Object.keys(merged).length, 11, `并集条数不对：${Object.keys(merged).join(',')}`)
    assert.ok('only-b' in merged, '第二账号独有模型缺失')
    assert.equal(merged.shared.name, 'shared', '同 id 应取先出现的 name')
  } finally {
    stub.restore()
  }
})

test('单账号失败不拖垮整体；全失败才抛', async () => {
  const stub1 = stubFetchByToken({ 'tok-A': [row('m1', 'M1')] }) // tok-B 缺失 → 500
  try {
    const merged = await loomyChannel.catalog([{ access_token: 'tok-A' }, { access_token: 'tok-B' }])
    assert.deepEqual(Object.keys(merged), ['m1'])
  } finally { stub1.restore() }

  const stub2 = stubFetchByToken({})
  try {
    await assert.rejects(() => loomyChannel.catalog([{ access_token: 'x' }, { access_token: 'y' }]), /所有账号均无可用目录/)
  } finally { stub2.restore() }
})

test('单对象 credential 仍按单账号工作（不影响既有路径）', async () => {
  const stub = stubFetchByToken({ 'tok-A': [row('m1', 'M1'), row('m2', 'M2')] })
  try {
    const models = await loomyChannel.catalog({ access_token: 'tok-A' })
    assert.deepEqual(Object.keys(models), ['m1', 'm2'])
  } finally { stub.restore() }
})
