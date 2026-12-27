// registry 文档 ↔ 代码 一致性门禁（issue #26：文档漂移）。
//
// 把「发版前手工跑 tools/registry-entry.mjs --check」搬进 npm test，否则这份文档
// 没有任何东西盯着 —— #26 就是靠人肉发现 summary 里写着「十一条供应商」而实际条数不符。
//
// 四件事：
//   1. package.json 的 files 实推出的随包渠道 == SHIPPED_IDS（多一个少一个都报）；
//   2. SUMMARY 的字数与开头总览（卡片截断后第一行必须是渠道说明）；
//   3. REGISTRY_PR.md 里的 JSON 片段与代码逐项同文；
//   4. 上面三条真的会红 —— 用改坏的副本反向验证，避免写出永远通过的断言。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = join(here, '..')

const { SHIPPED_IDS, SUMMARY, UNREGISTERED_IDS, PRIVATE_IDS, NOT_WIRED_IDS, ZH_HEAD, shippedIdsFromPackage, assertShippedIds, assertSummary } =
  await import('../tools/registry-entry.mjs')
const { checkRegistryDoc } = await import('../tools/check-registry-doc.mjs')
const { PROVIDER_IDS } = await import('../src/aggregate.mjs')

const readRegistryDoc = () => readFileSync(join(ROOT, 'REGISTRY_PR.md'), 'utf8')

test('package.json 的 files 实推渠道 == SHIPPED_IDS（20 条，不多不少）', () => {
  const shipped = shippedIdsFromPackage()
  assert.deepEqual(assertShippedIds(shipped), [], 'files 与 SHIPPED_IDS 不一致')
  assert.equal(shipped.length, SHIPPED_IDS.length)
  assert.equal(SHIPPED_IDS.length, 20)
})

test('只复制 package.json files 的发布目录：有 marvis / qwenwork-intl / coze / quwork / doubao / modelscope / codely、缺 baizhi 也能加载，且恰好 20 条', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'magpie-hub-files-'))
  try {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
    const root = join(tmp, 'package')
    for (const rel of ['package.json', ...pkg.files]) {
      const src = join(ROOT, rel)
      const dst = join(root, rel)
      mkdirSync(join(dst, '..'), { recursive: true })
      cpSync(src, dst)
    }

    const entryUrl = pathToFileURL(join(root, 'index.mjs')).href
    const expected = JSON.stringify(SHIPPED_IDS)
    const code = `
      import assert from 'node:assert/strict'
      import { existsSync } from 'node:fs'
      const entry = await import(${JSON.stringify(entryUrl)})
      assert.equal(existsSync(${JSON.stringify(join(root, 'src', 'marvis.mjs'))}), true)
      assert.equal(existsSync(${JSON.stringify(join(root, 'src', 'qwenwork-intl.mjs'))}), true)
      assert.equal(existsSync(${JSON.stringify(join(root, 'src', 'qwenwork-intl-cosy.mjs'))}), true)
      assert.equal(existsSync(${JSON.stringify(join(root, 'src', 'baizhi.mjs'))}), false)
      assert.equal(typeof entry.HubMarvisPlugin, 'function')
      assert.equal(typeof entry.HubQwenworkIntlPlugin, 'function')
      assert.equal(typeof entry.HubQuworkPlugin, 'function')
      assert.equal(typeof entry.HubDoubaoPlugin, 'function')
      assert.equal(typeof entry.HubModelscopePlugin, 'function')
      assert.equal(typeof entry.HubCodelyPlugin, 'function')
      assert.equal(entry.HubBaizhiPlugin, undefined)
      assert.deepEqual([...entry.PROVIDER_IDS].sort(), [...${expected}].sort())
      assert.equal(Object.values(entry.HUB_PLUGINS).filter((v) => typeof v === 'function').length, ${SHIPPED_IDS.length})
    `
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', code], {
      cwd: root,
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        NODE_OPTIONS: '',
        MAGPIE_HUB_EXTRA_CHANNELS: '',
        DSH_HUB_SNAPSHOT_PATH: join(tmp, 'snapshot.js'),
        DSH_HUB_SWITCH_PATH: join(tmp, 'providers-hub.json'),
      },
    })
    assert.equal(result.status, 0, `发布目录加载失败\nstdout: ${result.stdout}\nstderr: ${result.stderr}`)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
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

  // ② 摘要开头换成别的 → 报开头总览；防冒名文案也必须被拒绝
  //    开头判据只从 ZH_HEAD 取，不在这里另写一份「十五条/十六条」，否则每次加渠道都要改两处。
  const headless = { zh: SUMMARY.zh.replace(ZH_HEAD, '本包是'), en: SUMMARY.en }
  assert.notEqual(headless.zh, SUMMARY.zh, `摘要开头不是「${ZH_HEAD}」，替换没生效`)
  assert.ok(assertSummary(headless).some((p) => p.includes('开头')))
  const badgeFirst = { zh: `绿标必须是「magpie 社区」。${SUMMARY.zh}`, en: SUMMARY.en }
  assert.ok(assertSummary(badgeFirst).some((p) => p.includes('徽标')))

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
