#!/usr/bin/env node
/**
 * verify-doubao-port.mjs —— doubao 渠道移植的整合复核（只读校验 + 可选跑测试）。
 *
 * 为什么单独写：doubao 由龙娘实现，注册点与文档是同一批行，
 * 复核时不能靠肉眼，也不该改任何文件。这个脚本只读文件、只跑命令，输出一张检查表。
 *
 * 用法：
 *   node tools/verify-doubao-port.mjs            # 静态检查（快，不跑测试）
 *   node tools/verify-doubao-port.mjs --tests    # 额外跑 doubao + registry/package-files 测试
 *
 * 退出码：0 全过；1 有失败项。
 *
 * 依赖：node: 内置模块。
 */

import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => readFileSync(join(ROOT, p), 'utf8')
const has = (p) => existsSync(join(ROOT, p))

const EXPECTED_SDK_SHA = '4be42e52f0b691d74b14dac00d305e95aadd4f4dba5f305dcbf14ed8ec33b32d'
const SDK_PATH = 'src/assets/doubao-bdms-sdk.173db50026.js'

const checks = []
const check = (name, fn) => {
  try {
    const detail = fn()
    checks.push({ ok: true, name, detail: detail ?? '' })
  } catch (err) {
    checks.push({ ok: false, name, detail: String(err?.message || err) })
  }
}
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg)
}

// 1) 源文件与资源
check('src/doubao.mjs 存在且导出 doubaoChannel', () => {
  assert(has('src/doubao.mjs'), 'src/doubao.mjs 缺失')
  const s = read('src/doubao.mjs')
  assert(/export const doubaoChannel/.test(s) || /doubaoChannel\s*=/.test(s), '未找到 doubaoChannel 导出')
  const kb = Math.round(s.length / 1024)
  return `${kb} KB`
})

check('src/doubao-tools.mjs 存在', () => {
  assert(has('src/doubao-tools.mjs'), 'src/doubao-tools.mjs 缺失')
  return `${Math.round(read('src/doubao-tools.mjs').length / 1024)} KB`
})

check('内置 SDK 资源 sha256 与上游一致', () => {
  assert(has(SDK_PATH), `${SDK_PATH} 缺失`)
  const buf = readFileSync(join(ROOT, SDK_PATH))
  const sha = createHash('sha256').update(buf).digest('hex')
  assert(sha === EXPECTED_SDK_SHA, `sha256 不符：${sha}`)
  assert(buf.length === 163261, `字节数不符：${buf.length}`)
  return `${buf.length} 字节`
})

check('tests/doubao.test.mjs 存在', () => {
  assert(has('tests/doubao.test.mjs'), 'tests/doubao.test.mjs 缺失')
  return `${Math.round(read('tests/doubao.test.mjs').length / 1024)} KB`
})

// 2) 注册点
check('tools/registry-entry.mjs：SHIPPED_IDS 恰好 18 条且含 hub-doubao', () => {
  const s = read('tools/registry-entry.mjs')
  const block = s.match(/SHIPPED_IDS = Object\.freeze\(\[([\s\S]*?)\]\)/)
  assert(block, '找不到 SHIPPED_IDS 定义')
  const ids = [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1])
  assert(ids.length === 18, `实际 ${ids.length} 条：${ids.join(',')}`)
  assert(ids.includes('hub-doubao'), '不含 hub-doubao')
  assert(new Set(ids).size === ids.length, '有重复 id')
  return ids.length + ' 条'
})

check('registry-entry：CHANNEL_FILES 含 doubao，且不含 doubao-tools', () => {
  const s = read('tools/registry-entry.mjs')
  assert(/CHANNEL_FILES/.test(s), '找不到 CHANNEL_FILES')
  assert(/'doubao'/.test(s), 'CHANNEL_FILES 未含 doubao')
  assert(!/'doubao-tools'/.test(s), "CHANNEL_FILES 误含 'doubao-tools'（会被当成一个渠道）")
  return 'ok'
})

check('registry-entry：ZH_HEAD 与 SUMMARY 已改十八', () => {
  const s = read('tools/registry-entry.mjs')
  assert(/ZH_HEAD = '十八条供应商一起装'/.test(s), "ZH_HEAD 不是 '十八条供应商一起装'")
  assert(/十八/.test(s.match(/zh:\s*"([^"]*)"/)?.[1] || ''), 'SUMMARY.zh 未写十八条')
  assert(/豆包|Doubao/.test(s), 'SUMMARY 未提豆包')
  return 'ok'
})

check('registry-entry：残留「十六条」清理干净', () => {
  const s = read('tools/registry-entry.mjs')
  const left = [...s.matchAll(/十六条/g)].length
  assert(left === 0, `还有 ${left} 处「十六条」`)
  return 'ok'
})

check('index.mjs：lazy 名单含 doubao，且导出 HubDoubaoPlugin', () => {
  const s = read('index.mjs')
  assert(/'doubao'/.test(s), "lazy 名单未含 'doubao'")
  assert(/HubDoubaoPlugin/.test(s), '未导出 HubDoubaoPlugin')
  return 'ok'
})

check('src/aggregate.mjs：lazyChannels 与 CHANNELS 都接了 doubao', () => {
  const s = read('src/aggregate.mjs')
  assert(/doubao:\s*'\.\/doubao\.mjs'/.test(s), "lazyChannels 未接 doubao: './doubao.mjs'")
  assert(/lazyLoaded\.doubao/.test(s), 'CHANNELS 未用 lazyLoaded.doubao')
  return 'ok'
})

check('package.json：files 含三处 doubao 产物与测试', () => {
  const pkg = JSON.parse(read('package.json'))
  const files = pkg.files || []
  for (const need of ['src/doubao.mjs', 'src/doubao-tools.mjs', SDK_PATH, 'tests/doubao.test.mjs']) {
    assert(files.includes(need), `files 缺 ${need}`)
  }
  assert(/十八/.test(pkg.description || ''), 'description 未改十八')
  return `${files.length} 条 files`
})

check('tests/registry-doc.test.mjs：数量断言已改 18', () => {
  const s = read('tests/registry-doc.test.mjs')
  assert(!/17 条/.test(s), '仍有「17 条」断言')
  assert(/18 条/.test(s), '未找到「18 条」断言')
  return 'ok'
})

// 3) 文档
check('README / NOTICE 数量文案已改十八', () => {
  const r = read('README.md')
  const n = read('NOTICE.md')
  const rLeft = [...r.matchAll(/十七条/g)].length
  assert(rLeft === 0, `README 还有 ${rLeft} 处「十七条」`)
  assert(/十八条/.test(r), 'README 未出现十八条')
  assert(!/随包 17 条/.test(n), 'NOTICE 仍是 17 条')
  assert(/随包 18 条/.test(n), 'NOTICE 未改 18 条')
  return 'ok'
})

check('registry-entry --check 通过（18 条，摘要长度合规）', () => {
  const out = execFileSync(process.execPath, [join(ROOT, 'tools/registry-entry.mjs'), '--check'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  const tail = out.trim().split(/\r?\n/).slice(-3).join(' | ')
  return tail.slice(0, 160)
})

// 4) 可选跑测试
if (process.argv.includes('--tests')) {
  const runTest = (label, args) => {
    check(label, () => {
      execFileSync(process.execPath, ['--test', '--import', './tests/setup.mjs', ...args], {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: 'pipe',
      })
      return 'passed'
    })
  }
  runTest('node --test tests/doubao.test.mjs', ['tests/doubao.test.mjs'])
  runTest(
    'node --test registry-doc + package-files + expiry-bands-required',
    ['tests/registry-doc.test.mjs', 'tests/package-files.test.mjs', 'tests/expiry-bands-required.test.mjs'],
  )
}

// 输出
const width = Math.max(...checks.map((c) => c.name.length))
for (const c of checks) {
  console.log(`${c.ok ? '✓' : '✗'} ${c.name.padEnd(width)}  ${c.detail}`)
}
const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 项通过`)
if (failed.length) {
  console.log('失败项：' + failed.map((c) => c.name).join(' / '))
  process.exit(1)
}
if (!process.argv.includes('--tests')) console.log('（未跑测试；加 --tests 跑 doubao 与 registry 相关用例）')
process.exit(0)
