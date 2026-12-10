// Providers Hub 侧边栏页面门禁。
//
// 两件事最怕回归：
// ① 页面 JS 语法错 / 引用了不存在的函数（普通 <script> 里任何一处抛错 → 整页「已停止工作」，
//    与 astudio 载体页「按钮点不动」同型）；
// ② 快照里漏出凭据（快照是被宿主写到磁盘、页面可读的明文文件）。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { OWN_BARE_PROVIDER_IDS } from '../src/shared.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => readFileSync(join(ROOT, p), 'utf8')

test('分档不由页面按名字猜（真机 bug：OfficeAce 桶名不含档位字样会全变灰）', () => {
  const app = read('page/app.js')
  // 页面必须读宿主算好的 b.band
  assert.match(app, /b\.band/, '页面应读宿主算出的 band')
  // 页面不得自己拿名字去 indexOf 档位字样
  assert.doesNotMatch(app, /name\.indexOf\("临期"\)/, '页面不该按名字猜档位')
})

test('页面不自带主题：不写背景/字体族/字号，颜色只取 --magpie-* 变量', () => {
  const html = read('page/index.html')
  const style = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? ''
  // bridge 注入 :where() 零权重样式表（字体/颜色/标题/按钮/表格），页面不该覆盖它
  for (const forbidden of [/font-family\s*:/i, /^\s*body\s*\{/m, /background\s*:/i, /prefers-color-scheme/i]) {
    assert.doesNotMatch(style, forbidden, `页面不该自带主题样式：${forbidden}`)
  }
  // 要写颜色就必须用 magpie 的主题变量（深浅色自动跟随），不许硬编码 hex
  const hexes = style.match(/#[0-9a-f]{3,8}\b/gi) ?? []
  const varColors = style.match(/var\(--magpie-[a-z0-9-]+/gi) ?? []
  assert.ok(hexes.length === 0 || varColors.length > 0,
    `颜色应取 var(--magpie-*)，发现硬编码：${hexes.join(', ')}`)
  // 硬编码 hex 只允许出现在 var() 的兜底位（var(--x, #fff)）
  for (const m of style.matchAll(/(?<!var\([^)]*)#[0-9a-f]{3,8}\b/gi)) {
    const before = style.slice(Math.max(0, m.index - 60), m.index)
    assert.ok(/var\(--magpie-[a-z0-9-]+,\s*$/.test(before), `硬编码颜色 ${m[0]} 不在 var() 兜底位`)
  }
})

test('package.json 声明了侧边栏页面，文件存在', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.ok(pkg.magpie, '缺 magpie 段')
  assert.ok(pkg.magpie.page, '缺 magpie.page（侧边栏入口）')
  assert.equal(pkg.magpie.page.file, 'page/index.html')
  assert.ok(pkg.magpie.page.title)
  // 声明指向的文件真实存在
  assert.ok(read('page/index.html').length > 0)
  // ⚠️ PR #502 审核：**不能**用 `files: ["page"]` 整个目录收 —— 那样会把运行时
  //    生成的 `page/snapshot.js`（含本机余额/签到/AK ID）打进 npm 包。
  //    现在逐文件列出，且 snapshot.js 必须是**空模板**。
  for (const f of ['page/index.html', 'page/app.js', 'page/snapshot.js']) {
    assert.ok(pkg.files.includes(f), `files 必须逐个列出 ${f}（不能用整个 page 目录）`)
  }
  assert.equal(pkg.files.includes('page'), false, 'files 不能用整个 page 目录（会带上本地快照）')
  // 快照模板必须是空的：任何真实数据都不许进仓库/进包
  //
  // ⚠️⚠️ 这条断言是 2026-10-30 npm 泄漏事故的门禁（0.5.0 把带余额/AK ID 的本机快照发上了 npm）。
  //    **构建机上 magpie 还开着时，它会每 5 分钟把真实快照写回 page/snapshot.js** ——
  //    所以这条红不是测试坏了，是「现在这份文件里有你的真实数据，别打包」。
  //    处理：先关掉 magpie（或 `git checkout -- page/snapshot.js`），再打包。
  const tpl = read('page/snapshot.js')
  const m = tpl.match(/^window\.__PROVIDERS_HUB_SNAPSHOT__\s*=\s*(\{[\s\S]*\});?\s*$/)
  assert.ok(m, 'snapshot.js 必须是 window.__PROVIDERS_HUB_SNAPSHOT__ = {...}; 形式')
  const snap = JSON.parse(m[1])
  assert.equal(
    snap.at,
    0,
    `snapshot.js 里有真实快照（at=${snap.at}，${Array.isArray(snap.channels) ? snap.channels.length : '?'} 个渠道）`
      + ' —— magpie 可能还开着，先关掉它再跑 `git checkout -- page/snapshot.js`',
  )
  assert.deepEqual(snap.channels, [], 'snapshot.js 不许带任何渠道数据')
  assert.equal(snap.runId ?? null, null, 'snapshot.js 不许带 runId')
})

test('index.html 引用 bridge/snapshot/app 三个脚本', () => {
  const html = read('page/index.html')
  assert.match(html, /<script src="_magpie\/bridge\.js"><\/script>/, '缺 bridge.js（否则 magpie 未定义）')
  assert.match(html, /<script src="snapshot\.js"><\/script>/)
  assert.match(html, /<script src="app\.js"[^>]*><\/script>/)
})

test('页面 JS 语法可解析；普通脚本不能有顶层 await', () => {
  const app = read('page/app.js')
  assert.doesNotThrow(() => new Function(app), 'app.js 语法错误会让整页失效')
  // 顶层 await = 行首（无缩进）的 await（jethub 踩过：普通 <script> 里是语法错误）
  assert.doesNotMatch(app, /^await\s/m, '普通 <script> 里不能用顶层 await')
})

test('app.js 不联网（沙盒没有 fetch）', () => {
  const app = read('page/app.js')
  assert.doesNotMatch(app, /\bfetch\s*\(/, '页面沙盒 connect-src none：不能 fetch')
  assert.doesNotMatch(app, /XMLHttpRequest/, '页面沙盒不能用 XHR')
})

test('侧栏页列全十条：未登录排前面 + 给出登录命令（供应商页会折叠未登录项）', () => {
  // 真机报障：magpie 供应商页只显示已登录的，用户以为插件只注册了 5 个渠道。
  // 侧栏页是唯一一定列全的地方 —— 未登录的必须排前面，并给出可直接执行的命令。
  const app = read('page/app.js')
  assert.match(app, /sort\(/, '渠道必须排序（未登录的顶上去）')
  assert.match(app, /Number\(Boolean\(a\.signedIn\)\)/, '排序键是 signedIn')
  assert.match(app, /magpie plugin login /, '操作列要给出登录命令')
  assert.match(app, /ch\.provider/, '命令里用 provider id（快照字段），不硬编码')
})

test('页面引用的 DOM id 都在 index.html 里存在', () => {
  const html = read('page/index.html')
  const app = read('page/app.js')
  const ids = new Set()
  for (const m of app.matchAll(/getElementById\("([^"]+)"\)/g)) ids.add(m[1])
  // 动态创建的 id（脚本里 .id = "..." 赋值）不在静态 HTML 里，跳过
  const dynamic = new Set()
  for (const m of app.matchAll(/\.id\s*=\s*"([^"]+)"/g)) dynamic.add(m[1])
  for (const id of ids) {
    if (dynamic.has(id)) continue
    assert.ok(html.includes(`id="${id}"`), `app.js 取了 #${id}，但 index.html 里没有`)
  }
})

test('配置页有七牛 AK/SK 与月度总额输入（issue #31：不再只能靠 CLI）', () => {
  const html = read('page/index.html')
  const app = read('page/app.js')
  for (const id of ['qiniuAccessKey', 'qiniuSecretKey', 'qiniuPlanPoints']) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺 #${id} 输入框`)
    assert.ok(app.includes(`getElementById("${id}")`), `app.js 没读 #${id}`)
  }
  // SecretKey 必须是密码框：肩窥 + 屏幕共享时不该明文显示
  const sk = html.match(/<input[^>]*id="qiniuSecretKey"[^>]*>/)?.[0] ?? ''
  assert.match(sk, /type="password"/, 'SecretKey 必须 type=password')
  // 这三个输入必须真的写回 options（否则填了不生效，用户以为存上了）
  assert.match(app, /next\.qiniuAccessKey/, '保存时要写 qiniuAccessKey')
  assert.match(app, /next\.qiniuSecretKey/, '保存时要写 qiniuSecretKey')
  assert.match(app, /next\.qiniuPlanPoints/, '保存时要写 qiniuPlanPoints')
})

test('配置页不回显 SecretKey（快照/页面都不带凭据，留空保存 = 保留原值）', () => {
  const app = read('page/app.js')
  // SK 的初始值必须是空串 —— 任何从 opts/snapshot 回填 SK 的写法都是泄漏
  assert.match(app, /skInput\.value = ""/, 'SecretKey 输入框初始值必须为空')
  assert.doesNotMatch(app, /skInput\.value\s*=\s*(?:String\()?opts\./, '不许把 options 里的 SK 回显到页面')
  // AK 允许回显（它不是秘密的全部，且不回显用户没法确认配没配）
  assert.match(app, /akInput\.value = typeof opts\.qiniuAccessKey/, 'AK 可回显，便于确认是否已配')
})

test('配置页清空 AK 时才连带删 SK；SK 留空不清掉已有密钥', () => {
  const app = read('page/app.js')
  const save = app.slice(app.indexOf('save.addEventListener'))
  // 清空 AK = 明确要取消额度显示 → AK/SK 一起删
  assert.match(save, /delete next\.qiniuAccessKey/, 'AK 清空应删除配置')
  assert.match(save, /delete next\.qiniuSecretKey/, 'AK 清空时 SK 一并删除（否则留下孤立密钥）')
  // SK 留空是常态（页面本来就不回显）→ 只有非空才覆盖
  assert.match(save, /if \(sk\) next\.qiniuSecretKey = sk/, 'SK 留空必须保留原值')
})

test('配置页：月度总额填 0 要原样保留（0 = 关掉三级口径，不是「没填」）', () => {
  const app = read('page/app.js')
  const save = app.slice(app.indexOf('save.addEventListener'))
  assert.match(save, /n >= 0/, '0 必须写回 options（写成 > 0 会把显式关闭变成删除）')
  assert.doesNotMatch(save, /n > 0\) next\.qiniuPlanPoints/, '不许用 > 0 判断总额')
  // 回显也要认 0，否则用户下次保存时 0 会被当成空串清掉
  const echo = app.slice(app.indexOf('const akInput'), app.indexOf('save.addEventListener'))
  assert.match(echo, /Number\.isFinite\(n\)/, '回显要按数字判断，不能只认 > 0')
})

test('快照模块：写入内容绝不含凭据（token/secret/ak/sk）', async () => {
  // 用假凭据驱动一次 usage/models，再读写出的 snapshot.js 检查。
  // ⚠️ 快照路径用 env 重定向到临时文件 —— 测试绝不能碰真实的 page/snapshot.js
  //（真机事故：测试跑在沙箱 HOME 里把真实快照覆盖成「全部未登录」）。
  const sandbox = mkdtempSync(join(tmpdir(), 'hub-page-'))
  const snapPath = join(sandbox, 'snapshot-test.js')
  process.env.DSH_HUB_SNAPSHOT_PATH = snapPath
  const home = process.env.USERPROFILE
  process.env.USERPROFILE = sandbox
  process.env.HOME = sandbox
  try {
    // ⚠️ v0.5.0 起**没有旁路凭据文件**：凭据只在本进程内存缓存（`memoryCredentials`）。
    // 这里用 `_internal.rememberCredential` 模拟登录态。
    const { HUB_PLUGINS } = await import('../index.mjs')
    const { _internal } = await import('../src/aggregate.mjs')
    _internal.rememberCredential({ id: 'astudio' }, {
      access: 'SECRET_ACCESS_TOKEN_SHOULD_NOT_LEAK',
      refresh_token: 'SECRET_REFRESH_TOKEN_SHOULD_NOT_LEAK',
      accessKeyId: 'SECRET_AK_SHOULD_NOT_LEAK',
      secretAccessKey: 'SECRET_SK_SHOULD_NOT_LEAK',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    })
    const plugin = await HUB_PLUGINS.HubAStudioPlugin({}, {})
    await plugin.config({})
    // 触发 provider.models（会写快照）—— 用临时 provider.props 空对象
    await plugin.provider.models({ models: {} })
    const snap = readFileSync(snapPath, 'utf8')
    for (const secret of [
      'SECRET_ACCESS_TOKEN_SHOULD_NOT_LEAK',
      'SECRET_REFRESH_TOKEN_SHOULD_NOT_LEAK',
      'SECRET_AK_SHOULD_NOT_LEAK',
      'SECRET_SK_SHOULD_NOT_LEAK',
    ]) {
      assert.ok(!snap.includes(secret), `快照泄漏了凭据：${secret}`)
    }
    assert.match(snap, /window\.__PROVIDERS_HUB_SNAPSHOT__\s*=/, '快照应写入全局变量')
    // 结构健全：含 channels 数组
    const body = snap.replace(/^window\.__PROVIDERS_HUB_SNAPSHOT__\s*=\s*/, '').replace(/;\s*$/, '')
    const obj = JSON.parse(body)
    assert.ok(Array.isArray(obj.channels))
    assert.ok(obj.channels.length >= 7, '至少七条，实际：' + obj.channels.length)
    // 每条渠道都标着自己的供应商 id（页面上「关掉哪个会关掉它」）。
    // 默认必须是 hub- 前缀；裸 id 只允许出现在 OWN_BARE_PROVIDER_IDS 白名单里（当前仅 coze）。
    const providerOf = (c) => c.provider
    assert.ok(
      obj.channels.every(
        (c) =>
          typeof providerOf(c) === 'string' &&
          (providerOf(c).startsWith('hub-') || OWN_BARE_PROVIDER_IDS.includes(providerOf(c))),
      ),
      `渠道行缺 provider 字段：${JSON.stringify(obj.channels.map(providerOf))}`,
    )
  } finally {
    delete process.env.DSH_HUB_SNAPSHOT_PATH
    process.env.USERPROFILE = home
    if (home === undefined) delete process.env.USERPROFILE
    rmSync(sandbox, { recursive: true, force: true })
  }
})
