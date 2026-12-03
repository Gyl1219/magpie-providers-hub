// registry 文档 ↔ 代码 一致性门禁（issue #26：文档漂移）。
//
// 把「发版前手工跑 tools/registry-entry.mjs --check」搬进 npm test，否则这份文档
// 没有任何东西盯着 —— #26 就是靠人肉发现 summary 里写着「十一条供应商」而实际十四条。
//
// 四件事：
//   1. package.json 的 files 实推出的随包渠道 == SHIPPED_IDS（多一个少一个都报）；
//   2. SUMMARY 的字数与开头判据（卡片截断后第一行必须是防冒名判据）；
//   3. REGISTRY_PR.md 里的 JSON 片段与代码逐项同文；
//   4. 上面三条真的会红 —— 用改坏的副本反向验证，避免写出永远通过的断言。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = join(here, '..')

const { SHIPPED_IDS, SUMMARY, UNREGISTERED_IDS, PRIVATE_IDS, NOT_WIRED_IDS, shippedIdsFromPackage, assertShippedIds, assertSummary } =
  await import('../tools/registry-entry.mjs')
const { checkRegistryDoc } = await import('../tools/check-registry-doc.mjs')
const { PROVIDER_IDS } = await import('../src/aggregate.mjs')

const readRegistryDoc = () => readFileSync(join(ROOT, 'REGISTRY_PR.md'), 'utf8')

test('package.json 的 files 实推渠道 == SHIPPED_IDS（14 条，不多不少）', () => {
  const shipped = shippedIdsFromPackage()
  assert.deepEqual(assertShippedIds(shipped), [], 'files 与 SHIPPED_IDS 不一致')
  assert.equal(shipped.length, SHIPPED_IDS.length)
  assert.equal(SHIPPED_IDS.length, 14)
})

test('aggregate 的 PROVIDER_IDS == 随包 + 未登记（+ 私有），没有第四条来路', () => {
  const expected = [...SHIPPED_IDS, ...UNREGISTERED_IDS, ...PRIVATE_IDS].sort()
  assert.deepEqual([...PROVIDER_IDS].sort(), expected)
  // 未登记 / 私有 / 没接回注册点的渠道绝不许出现在随包清单里
  for (const id of [...UNREGISTERED_IDS, ...PRIVATE_IDS, ...NOT_WIRED_IDS]) {
    assert.equal(SHIPPED_IDS.includes(id), false, `${id} 不该随包`)
  }
  // 没接回注册点的渠道也确实不在 PROVIDER_IDS 里（README 的说法要与代码一致）
  for (const id of NOT_WIRED_IDS) {
    assert.equal(PROVIDER_IDS.includes(id), false, `${id} 未接回注册点，不该在 PROVIDER_IDS 里`)
  }
})

test('SUMMARY 过字数与开头判据', () => {
  assert.deepEqual(assertSummary(SUMMARY), [])
})

test('REGISTRY_PR.md 的 JSON 片段与代码一致', () => {
  const problems = checkRegistryDoc(readRegistryDoc(), { shippedIds: shippedIdsFromPackage(), summary: SUMMARY })
  assert.deepEqual(problems, [])
})

test('反向验证：改坏副本必须报错（断言不是永远通过）', () => {
  const shipped = shippedIdsFromPackage()

  // ① 摘要改一个字 → 报「不同文」
  const tampered = { zh: `${SUMMARY.zh}多一句。`, en: SUMMARY.en }
  assert.notDeepEqual(checkRegistryDoc(readRegistryDoc(), { shippedIds: shipped, summary: tampered }), [])

  // ② 摘要开头换成别的 → 报开头判据
  const headless = { zh: SUMMARY.zh.replace('绿标必须是', '本包是'), en: SUMMARY.en }
  assert.ok(assertSummary(headless).some((p) => p.includes('开头')))

  // ③ 文档里少写一条渠道 → 报「少了」
  const doc = readRegistryDoc()
  const dropped = SHIPPED_IDS[0]
  const broken = doc.replace(`"${dropped}",\n`, '')
  assert.notEqual(broken, doc, `REGISTRY_PR.md 里找不到可删的 "${dropped}",`)
  assert.ok(checkRegistryDoc(broken, { shippedIds: shipped, summary: SUMMARY }).some((p) => p.includes(dropped)))

  // ④ files 里多一个渠道文件 → 报「多出」
  const extra = [...shipped, 'hub-lingxi'].sort()
  assert.ok(assertShippedIds(extra).some((p) => p.includes('hub-lingxi')))
})
