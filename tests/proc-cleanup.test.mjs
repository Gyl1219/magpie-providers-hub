// 浏览器进程收尾（proc-cleanup）的契约测试。
//
// 2026-12-04 真机事故的回归网：
//   · 用户的 Firefox 在插件登录期间崩了 → 收尾改为「优雅关闭优先 + PID 归属校验」；
//   · PID 归属校验的第一版用 /OWNED/.test(out)，而 PowerShell 的否定输出是
//     'NOT-OWNED'（包含子串 'OWNED'）→ 校验恒真 → 等于没防 PID 复用，验证时
//     把测试进程自己杀了。这里锁死精确比较语义。
//
// ⚠ 本文件不真杀任何进程：只测校验函数的判定与无害 no-op。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'

const { pidOwnsProfile, killByProfile, killTree, waitExit } = await import('../src/proc-cleanup.mjs')

test('导出契约完整', () => {
  for (const [name, fn] of Object.entries({ pidOwnsProfile, killByProfile, killTree, waitExit })) {
    assert.equal(typeof fn, 'function', `缺 ${name}`)
  }
})

test('pidOwnsProfile：命令行不含该 profile → false（NOT-OWNED 不能被当成 OWNED）', async () => {
  if (process.platform !== 'win32') return // 校验只在 Windows 跑
  const owns = await pidOwnsProfile(process.pid, 'C:\\totally\\fake\\profile-dir')
  assert.equal(owns, false, '本进程命令行不含该路径，必须判 false')
})

test('pidOwnsProfile：空 profile / 空 pid → false', async () => {
  assert.equal(await pidOwnsProfile(process.pid, ''), false)
  assert.equal(await pidOwnsProfile(0, 'C:\\x'), false)
  assert.equal(await pidOwnsProfile(undefined, 'C:\\x'), false)
})

test('pidOwnsProfile：本进程 + 空命令行 → false（fail-safe 不误杀）', async () => {
  assert.equal(await pidOwnsProfile(process.pid, ' '), false)
})

test('killByProfile：不存在的 profile → 无害 no-op（不抛）', async () => {
  await killByProfile('C:\\totally\\fake\\profile-dir')
  await killByProfile('')
  assert.ok(true)
})

test('killTree：pid 不属于该 profile → 只按路径匹配（对陌生 pid 无害）', async () => {
  // 关键回归：若归属校验回归成「恒真」，这里会 taskkill 掉测试进程自己。
  // 用一个不可能匹配的 profile 目录 + 本进程 pid：只允许走「不杀」分支。
  await killTree(process.pid, 'C:\\totally\\fake\\profile-dir', 'node.exe')
  assert.ok(true, '仍然活着 = 没有误杀')
})

test('waitExit：进程已退出 → 立刻返回', async () => {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
  await new Promise((r) => child.on('exit', r))
  const t0 = Date.now()
  await waitExit(child.pid, 5000)
  assert.ok(Date.now() - t0 < 1000, '已退出的进程不该再等')
})

test('waitExit：不存在的 pid → 立刻返回', async () => {
  const t0 = Date.now()
  await waitExit(999999, 5000)
  assert.ok(Date.now() - t0 < 1000)
})