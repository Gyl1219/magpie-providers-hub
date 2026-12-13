// 七牛云渠道（全部 stub fetch，不发真实请求）。
//
// ⚠️ 本渠道是**移植**：上游 lakegan/opencode-qiniu-auth（MIT），
//    见 magpie-community/plugins PR #374 及 src/qiniu.mjs 文件头。
//    这里覆盖三件容易回归的事：
//      ① 模型 key ↔ 完整 id 的映射（id 带斜杠，聚合层只取最后一段）；
//      ② 免费模型排在 agent 能看到的前 24 个里（否则渠道主打的东西 agent 看不到）；
//      ③ AK/SK 用量口径（`total` 要乘 unit_size_default，否则少三个数量级）。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createHmac } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-hub-qiniu-'))
const originalHome = process.env.USERPROFILE
process.env.USERPROFILE = sandbox
process.env.HOME = sandbox

const {
  qiniuChannel,
  QINIU_CATALOG,
  QINIU_BASE,
  QINIU_FREE_MODEL_FILTER,
  QINIU_ACTIVITY_ENDS_AT,
  qiniuPrettify,
  qiniuPlanKeys,
  qiniuSortModelIds,
  qiniuSignToken,
  qiniuShanghaiDay,
  qiniuRfc3339,
  qiniuTokenFactor,
  qiniuSumUsage,
  qiniuResolveDailyLimit,
  qiniuReadCredentials,
  qiniuResolveUpstreamId,
  qiniuResetModelCache,
  qiniuSanitizeToolSchema,
  qiniuSubscriptionWindows,
  qiniuRespackWindows,
  qiniuShanghaiWeekStart,
} = await import('../src/qiniu.mjs')

test.after(() => {
  process.env.USERPROFILE = originalHome
  if (originalHome === undefined) delete process.env.USERPROFILE
  rmSync(sandbox, { recursive: true, force: true })
})

const CRED = { key: 'sk-FAKE_API_KEY' }

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
})

const stubFetch = (routes) => {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url
    if (url.includes('127.0.0.1')) return original(input, init)
    calls.push({ url, method: init?.method ?? 'GET', headers: init?.headers ?? {}, body: init?.body })
    for (const route of routes) {
      if (url.includes(route.match)) return route.respond({ url, calls, init })
    }
    throw new Error('未 stub 的请求：' + url)
  }
  return { calls, restore: () => { globalThis.fetch = original } }
}

// ── 鉴权形态 ──────────────────────────────────────────────────────────

test('鉴权：单条粘贴型入口（只填 API Key 一格）', async () => {
  const { makeHubPlugin } = await import('../src/aggregate.mjs')
  const plugin = await makeHubPlugin(qiniuChannel)({}, { notify: false })
  assert.equal(plugin.auth.provider, 'hub-qiniu')
  assert.equal(plugin.auth.methods.length, 1, '七牛云只有粘贴型登录（没有浏览器登录）')
  const method = plugin.auth.methods[0]
  assert.equal(method.type, 'api')
  assert.match(method.label, /API Key/)
  assert.match(method.placeholder, /sk-/)
  assert.equal(qiniuChannel.apiAuth.keyField, 'key')
  // ⚠️ 关键：只有一格（与 magpie「自定义供应商」一样轻）。
  //    早前把 AK/SK/档位做成问项，登录要填四格，真机还被填成同一个 key。
  assert.equal(method.prompts, undefined, '登录不该再问 AK/SK/档位')
  assert.equal(qiniuChannel.apiAuth.credentialFields, undefined)
  assert.equal(qiniuChannel.beginLogin, undefined, '没有浏览器登录入口')
})

test('鉴权：登录只带 API Key，chat 走真实链路（模型短名 → 完整 id）', async () => {
  const { makeHubPlugin } = await import('../src/aggregate.mjs')
  // 走真实的调用链：aggregate 的 loader → 渠道 chat，断言上游收到的 Authorization
  const plugin = await makeHubPlugin(qiniuChannel)({}, { notify: false })
  const auth = { type: 'api', key: 'sk-KEY' }
  const loader = await plugin.auth.loader(async () => auth)
  const stub = stubFetch([{ match: '/chat/completions', respond: () => json({ ok: true }) }])
  try {
    await loader.fetch('https://placeholder.invalid/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'hub-qiniu/deepseek-v4-pro', messages: [{ role: 'user', content: 'hi' }] }),
    })
    const sent = stub.calls.find((c) => c.url.includes('/chat/completions'))
    assert.match(sent.url, /^https:\/\/api\.qnaigc\.com\/v1\/chat\/completions$/)
    assert.equal(sent.headers.authorization, 'Bearer sk-KEY')
    // 上游模型名必须是**完整 id**（目录短名 → vendor/model）
    assert.equal(JSON.parse(sent.body).model, 'deepseek/deepseek-v4-pro')
  } finally {
    stub.restore()
  }
})

test('鉴权：插件 options 真的能传进 usage（AK/SK 靠它，不靠登录问项）', async () => {
  const { makeHubPlugin } = await import('../src/aggregate.mjs')
  // options 是 magpie 交给插件的那一份（`magpie plugin options <插件> '{…}'` 写的）
  const plugin = await makeHubPlugin(qiniuChannel)({}, {
    notify: false,
    qiniuAccessKey: 'AK_FROM_OPTIONS',
    qiniuSecretKey: 'SK_FROM_OPTIONS',
    qiniuPlanPoints: 0,
  })
  const auth = { type: 'api', key: 'sk-KEY' }
  const stub = stubFetch([{
    match: '/v3/stat/usage',
    respond: () => json({
      status: true,
      data: [{ name: 'qiniu/conatus-free', items: [{ key: 'output', unit_name: 'token', unit_size_default: 1000, total: 3 }] }],
    }),
  }])
  try {
    const res = await plugin.auth.usage(async () => auth)
    assert.equal(res.windows.length, 1)
    assert.match(res.windows[0].display, /今日已用 3000/, '读到真数字 = options 里的 AK/SK 生效了')
    assert.match(stub.calls[0].headers.authorization, /^Qiniu AK_FROM_OPTIONS:/)
  } finally {
    stub.restore()
  }
})

// ── 模型目录 ──────────────────────────────────────────────────────────

test('模型命名：厂商 + 型号，去掉重复前缀', () => {
  assert.equal(qiniuPrettify('qiniu/conatus-free'), 'Conatus Free')
  assert.equal(qiniuPrettify('deepseek/deepseek-v4-pro'), 'DeepSeek V4 Pro')
  assert.equal(qiniuPrettify('moonshotai/kimi-k2.7-code'), 'Moonshot Kimi K2.7 Code')
  assert.equal(qiniuPrettify('bytedance/doubao-seed-2-1-pro'), 'ByteDance Doubao Seed 2.1 Pro')
  assert.equal(qiniuPrettify('MiniMax-M1'), 'MiniMax M1')
  assert.equal(qiniuPrettify('qwen3-coder-480b-a35b-instruct'), 'Qwen3 Coder 480b A35b Instruct')
})

test('模型 key：去掉厂商前缀且唯一；顺序无关（评审第 5 条）', () => {
  const ids = QINIU_CATALOG.map((row) => String(row[0]))
  const keys = qiniuPlanKeys(ids)
  assert.equal(new Set([...keys.values()]).size, ids.length, '91 个模型必须有 91 个不同的 key')
  for (const key of keys.values()) assert.ok(!key.includes('/'), `key 不能含斜杠：${key}`)
  // 同一份列表，倒序传入 → 同一份映射
  const reversed = qiniuPlanKeys([...ids].reverse())
  for (const id of ids) assert.equal(keys.get(id), reversed.get(id))
})

test('排序：免费模型在最前（agent 只看得到前 24 个，评审第 1 条）', () => {
  const ids = QINIU_CATALOG.map((row) => String(row[0]))
  const order = qiniuSortModelIds(ids)
  const first24 = order.slice(0, 24)
  assert.equal(first24[0], 'qiniu/conatus-free', 'conatus 固定第一')
  for (const free of ids.filter((id) => /-free$/.test(id))) {
    assert.ok(first24.includes(free), `免费模型 ${free} 必须在 agent 能看到的前 24 个里`)
  }
})

test('目录：线上列表优先，快照里已下线的模型不再出现（评审第 3 条）', async () => {
  qiniuResetModelCache()
  const liveRows = [
    { id: 'deepseek/deepseek-v4-pro', context_length: 1000000, max_tokens: 384000 },
    { id: 'qiniu/conatus-free', context_length: 1000000, max_tokens: 128000 },
  ]
  const stub = stubFetch([{ match: '/v1/models', respond: () => json({ data: liveRows }) }])
  try {
    const models = await qiniuChannel.catalog(CRED)
    assert.deepEqual(Object.keys(models).sort(), ['conatus-free', 'deepseek-v4-pro'])
    // ⚠️ 线上那条路也必须排序：magpie 只取前 24 个给 agent
    assert.equal(Object.keys(models)[0], 'conatus-free', '线上目录同样把 conatus 排第一')
    // 快照里有、线上没有的（`kimi-k2`）绝不能留着
    assert.equal(models['kimi-k2'], undefined, '线上没有的模型必须消失')
    assert.equal(models['conatus-free'].name, 'Conatus Free')
    assert.equal(models['conatus-free'].limit.context, 1000000)
    assert.equal(models['conatus-free'].free, true)
    for (const row of Object.values(models)) {
      assert.equal(row.id, undefined, '目录行不能带 id（会与聚合层 resolve 打架）')
    }
  } finally {
    stub.restore()
  }
})

test('目录：线上失败 → 回落快照（未登录/断网也看得到模型）', async () => {
  qiniuResetModelCache()
  const stub = stubFetch([{ match: '/v1/models', respond: () => json({ error: 'boom' }, 500) }])
  try {
    const models = await qiniuChannel.catalog(CRED)
    assert.equal(Object.keys(models).length, QINIU_CATALOG.length)
    assert.ok(models['conatus-free'], '快照必须有 conatus')
  } finally {
    stub.restore()
  }
})

test('目录：线上返回空列表 → 回落快照（不返回空目录）', async () => {
  qiniuResetModelCache()
  const stub = stubFetch([{ match: '/v1/models', respond: () => json({ data: [] }) }])
  try {
    const models = await qiniuChannel.catalog(CRED)
    assert.equal(Object.keys(models).length, QINIU_CATALOG.length)
  } finally {
    stub.restore()
  }
})

test('兜底目录：未登录也出模型（顺序与线上一致）', async () => {
  const models = qiniuChannel.fallbackModels
  const keys = Object.keys(models)
  assert.equal(keys.length, QINIU_CATALOG.length)
  assert.equal(keys[0], 'conatus-free', '兜底目录同样把 conatus 排第一')
  assert.equal(models['GLM-5.3']?.name ?? models['glm-5.3']?.name, 'Z.ai GLM 5.3')
})

test('能力位：instruct 不算思考模型，视觉模型标 image', () => {
  const models = qiniuChannel.fallbackModels
  assert.equal(models['qwen3-coder-480b-a35b-instruct'].reasoning, false, 'instruct 必须排除（评审第 3 条）')
  assert.equal(models['deepseek-v4-pro'].reasoning, true)
  assert.deepEqual(models['conatus-free'].modalities.input, ['text', 'image'])
  assert.deepEqual(models['deepseek-r1'].modalities.input, ['text'])
})

// ── 对话 ──────────────────────────────────────────────────────────────

test('对话：短名还原成完整 id，透传流式请求，返回原始 Response', async () => {
  const stub = stubFetch([{
    match: '/chat/completions',
    respond: () => new Response('data: {"choices":[{"delta":{"content":"好"}}]}\n\n', {
      status: 200, headers: { 'content-type': 'text/event-stream' },
    }),
  }])
  try {
    const res = await qiniuChannel.chat(CRED, {
      body: { model: 'kimi-k3', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type'), /text\/event-stream/)
    assert.equal(await res.text(), 'data: {"choices":[{"delta":{"content":"好"}}]}\n\n')
    const sent = stub.calls[0]
    assert.equal(sent.headers.authorization, 'Bearer sk-FAKE_API_KEY')
    const payload = JSON.parse(sent.body)
    assert.equal(payload.model, 'moonshotai/kimi-k3', '上游要的是完整 id')
    assert.equal(payload.stream, true)
    assert.equal(sent.url, `${QINIU_BASE}/chat/completions`)
  } finally {
    stub.restore()
  }
})

test('对话：完整 id 与未知串都能透传（不猜 id）', () => {
  assert.equal(qiniuResolveUpstreamId('deepseek-v4-pro'), 'deepseek/deepseek-v4-pro')
  assert.equal(qiniuResolveUpstreamId('deepseek/deepseek-v4-pro'), 'deepseek/deepseek-v4-pro')
  assert.equal(qiniuResolveUpstreamId('some/future-model'), 'some/future-model')
})

test('对话：key 失效（401 auth_api_key_invalid）→ 补 x-magpie-sign-in: expired', async () => {
  const stub = stubFetch([{
    match: '/chat/completions',
    respond: () => json({ error: { code: 'auth_api_key_invalid', message: 'invalid api key' } }, 401),
  }])
  try {
    const res = await qiniuChannel.chat(CRED, { body: { model: 'kimi-k3', messages: [] } })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get('x-magpie-sign-in'), 'expired')
    // 响应体仍然可读（剥了 content-length 但内容要完整）
    assert.match(await res.text(), /auth_api_key_invalid/)
  } finally {
    stub.restore()
  }
})

test('对话：普通 401 不标记重新登录（交给 magpie 常规处理）', async () => {
  const stub = stubFetch([{
    match: '/chat/completions',
    respond: () => json({ error: { message: 'quota exceeded' } }, 401),
  }])
  try {
    const res = await qiniuChannel.chat(CRED, { body: { model: 'kimi-k3', messages: [] } })
    assert.equal(res.headers.get('x-magpie-sign-in'), null)
  } finally {
    stub.restore()
  }
})

test('对话：未登录 / 缺模型 / 连不上 都给明确错误（不抛）', async () => {
  const noKey = await qiniuChannel.chat({}, { body: { model: 'kimi-k3' } })
  assert.equal(noKey.status, 401)
  assert.match((await noKey.json()).error.message, /未登录/)

  const noModel = await qiniuChannel.chat(CRED, { body: {} })
  assert.equal(noModel.status, 400)

  const stub = stubFetch([{ match: '/chat/completions', respond: () => { throw new Error('ECONNREFUSED') } }])
  try {
    const broken = await qiniuChannel.chat(CRED, { body: { model: 'kimi-k3', messages: [] } })
    assert.equal(broken.status, 502)
    assert.match((await broken.json()).error.message, /连接七牛云失败/)
  } finally {
    stub.restore()
  }
})

// ── 工具 schema 规范化（issue #217：tools[].parameters 原样透传上游恒 400）──

test('工具 schema：{} / 裸 schema ⇒ 补 type:object + properties:{}', () => {
  const empty = qiniuSanitizeToolSchema({})
  assert.equal(empty.type, 'object')
  assert.deepEqual(empty.properties, {})
  const bare = qiniuSanitizeToolSchema({ description: '一个对象' })
  assert.equal(bare.type, 'object')
  assert.deepEqual(bare.properties, {})
})

test('工具 schema：带约束关键字但无 type 的不得被强加 type:object（否则误拒合法输入）', () => {
  const p = qiniuSanitizeToolSchema({ minimum: 0 })
  assert.equal(p.type, undefined)
  assert.equal(p.minimum, 0)
})

test('工具 schema：object 缺 properties 补 {}；array 缺 items 补；type 数组形态也认', () => {
  assert.deepEqual(qiniuSanitizeToolSchema({ type: 'object' }).properties, {})
  assert.ok(qiniuSanitizeToolSchema({ type: 'array' }).items, 'array 缺 items 要补')
  const nullable = qiniuSanitizeToolSchema({ type: ['object', 'null'] })
  assert.deepEqual(nullable.properties, {}, '数组形态 type 也要补 properties')
})

test('工具 schema：根级 $schema/$id 剥掉，但嵌套层 $id 不剥（改相对 $ref 基准）', () => {
  const p = qiniuSanitizeToolSchema({ $schema: 'http://json-schema.org/draft-07/schema#', $id: 'root', type: 'object', properties: {} })
  assert.equal(p.$schema, undefined)
  assert.equal(p.$id, undefined)
  const nested = qiniuSanitizeToolSchema({ type: 'object', properties: { a: { type: 'string', $id: 'keep-me' } } })
  assert.equal(nested.properties.a.$id, 'keep-me', '嵌套 $id 必须保留')
})

test('工具 schema：递归到嵌套 properties / $defs / 数组 items；pattern 的 \\0 → \\x00', () => {
  const p = qiniuSanitizeToolSchema({
    type: 'object',
    properties: { inner: { type: 'object' } }, // 嵌套缺 properties 要补
    $defs: { X: { type: 'object' } },          // $defs 里的也要补（zod 常是根 $ref + $defs）
  })
  assert.deepEqual(p.properties.inner.properties, {})
  assert.deepEqual(p.$defs.X.properties, {})
  const arr = qiniuSanitizeToolSchema({ type: 'array', items: { type: 'object' } })
  assert.deepEqual(arr.items.properties, {})
  const pat = qiniuSanitizeToolSchema({ type: 'string', pattern: 'a\\0b' })
  assert.equal(pat.pattern, 'a\\x00b', 'pattern 里的字面 \\0 → \\x00')
})

test('工具 schema：未变化时返回原对象（结构共享），不深拷贝', () => {
  const good = { type: 'object', properties: { a: { type: 'string' } } }
  assert.equal(qiniuSanitizeToolSchema(good), good)
})

test('对话：tools[].function.parameters 发出前已规范化；无 parameters 的 tool 不补空 schema', async () => {
  const stub = stubFetch([{
    match: '/chat/completions',
    respond: () => new Response('data: ok\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  }])
  try {
    await qiniuChannel.chat(CRED, {
      body: {
        model: 'kimi-k3',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [
          { type: 'function', function: { name: 'f1', parameters: {} } },
          { type: 'function', function: { name: 'f2' } },
        ],
      },
    })
    const sent = JSON.parse(stub.calls[0].body)
    assert.equal(sent.tools[0].function.parameters.type, 'object', '空 parameters 应补成 object')
    assert.deepEqual(sent.tools[0].function.parameters.properties, {})
    assert.equal('parameters' in sent.tools[1].function, false, '无 parameters 的 tool 不得补空 schema')
  } finally {
    stub.restore()
  }
})

// ── 额度 ──────────────────────────────────────────────────────────────

test('用量签名：与官方签名规则一致（GET 无 body 的签名串形态）', () => {
  const ak = 'MY_ACCESS_KEY'
  const sk = 'MY_SECRET_KEY'
  const path = '/v3/stat/usage?granularity=day&start=2026-10-24T00%3A00%3A00%2B08%3A00'
  const host = 'api.qnaigc.com'
  // 独立算一遍签名串（不调被测代码的拼装分支），比对 header
  const signing = `GET ${path}\nHost: ${host}\n\n`
  const expected = `${ak}:${createHmac('sha1', sk).update(signing).digest().toString('base64').replace(/\+/g, '-').replace(/\//g, '_')}`
  assert.equal(qiniuSignToken(ak, sk, 'GET', path, host), expected) // 无 content-type 时不做 base64 padding 之外的加工
})

test('用量签名：urlsafe base64、对 method/path/host 敏感', () => {
  const token = qiniuSignToken('ak', 'sk', 'GET', '/a', 'api.qiniu.com')
  assert.match(token, /^ak:[A-Za-z0-9\-_]+=*$/, 'urlsafe base64，保留 = 填充')
  assert.notEqual(token, qiniuSignToken('ak', 'sk', 'POST', '/a', 'api.qiniu.com'))
  assert.notEqual(token, qiniuSignToken('ak', 'sk', 'GET', '/b', 'api.qiniu.com'))
  assert.notEqual(token, qiniuSignToken('ak', 'other', 'GET', '/a', 'api.qiniu.com'))
})

test('用量口径：total 必须乘 unit_size_default，否则少三个数量级', () => {
  assert.equal(qiniuTokenFactor({ key: 'output', unit_name: 'token', unit_size_default: 1000 }), 1000)
  assert.equal(qiniuTokenFactor({ key: 'output', unit_name: 'token' }), 1)
  assert.equal(qiniuTokenFactor({ key: 'requests', unit_name: '次' }), 0)
  const payload = {
    status: true,
    data: [{
      name: 'qiniu/conatus-free',
      items: [
        { key: 'cache', unit_name: 'token', unit_size_default: 1000, total: 537.1 },
        { key: 'ncache', unit_name: 'token', unit_size_default: 1000, total: 708.14 },
        { key: 'output', unit_name: 'token', unit_size_default: 1000, total: 15.73 },
      ],
    }],
  }
  assert.equal(qiniuSumUsage(payload).tokens, Math.round((537.1 + 708.14 + 15.73) * 1000))
})

test('用量窗口口径：北京时间零点重置（resetsAt 给走势虚线用）', () => {
  const now = Date.parse('2026-10-24T20:52:00+08:00')
  const { start, end } = qiniuShanghaiDay(now)
  assert.equal(new Date(start).toISOString(), '2026-10-23T16:00:00.000Z')
  assert.equal(new Date(end).toISOString(), '2026-10-24T16:00:00.000Z')
  assert.equal(qiniuRfc3339(start), '2026-10-24T00:00:00+08:00')
})

test('用量：没 AK/SK → 一行提示、**不报错、不出百分比**（缺省不是故障）', async () => {
  const rows = await qiniuChannel.usage(CRED, {})
  assert.equal(rows.length, 1)
  const [w] = rows
  assert.match(w.display, /未配 AK\/SK/)
  assert.match(w.display, /无剩余额度接口/, '要说清七牛没有剩余额度接口')
  // ⚠️ 关键：不能带 used —— 带了 magpie 会画「剩余 100%」，那是编数据
  assert.equal(w.used, undefined, '没数据就不能有进度条')
  assert.equal(w.limit, undefined)
  assert.equal(w.resetsAt, undefined, '没读到用量就给不出重置点')
})

test('用量：AK/SK 被填成 API Key（真机槽里三个字段同一串）→ 当未配置，不报错', async () => {
  // 2026-11-01 真机：登录对话框的可选问项被填成 sk-… 本身，
  // 早前这里抛错，magpie 渲染成「额度查询失败：Secretke…」+ 假的「剩余 100%」
  const same = { options: { qiniuAccessKey: CRED.key, qiniuSecretKey: CRED.key } }
  const rows = await qiniuChannel.usage(CRED, same)
  assert.equal(rows.length, 1)
  assert.match(rows[0].display, /SecretKey 填成了 API Key/)
  assert.equal(rows[0].used, undefined, '不能出假百分比')
})

test('用量：算不出积分（cost 不可用）→ 退回 token 口径，不编百分比', async () => {
  const stub = stubFetch([{
    match: '/v3/stat/usage',
    respond: () => json({
      status: true,
      data: [{ name: 'qiniu/conatus-free', items: [{ key: 'output', unit_name: 'token', unit_size_default: 1000, total: 2.5 }] }],
    }),
  }])
  try {
    const rows = await qiniuChannel.usage(CRED, { options: { qiniuAccessKey: 'AK', qiniuSecretKey: 'SK', qiniuPlanPoints: 0 } })
    assert.equal(rows.length, 1)
    const [w] = rows
    assert.equal(w.name, '今日已用')
    assert.equal(w.limit, undefined, '不能编一个上限出来 —— 窗口到 100% 会让 magpie 挂起账号')
    assert.equal(w.used, undefined)
    assert.match(w.display, /今日已用 2500/)
    assert.match(w.display, /qiniuDailyQuota/, '要说清怎么才能看到剩余')
    assert.equal(typeof w.resetsAt, 'string', 'reset 语义要靠 resetsAt 表达')
    assert.equal(w.resetsAt, new Date(qiniuShanghaiDay().end).toISOString())
    // 退回的是 token 端点，签名头确实带上，且路径含查询串
    const usageCall = stub.calls.find((call) => /\/v3\/stat\/usage\?/.test(call.url))
    assert.ok(usageCall, '退回 token 端点')
    assert.match(usageCall.headers.authorization, /^Qiniu AK:/)
  } finally {
    stub.restore()
  }
})

test('用量：声明档位 → 百分比窗口，且只统计免费模型', async () => {
  const stub = stubFetch([{
    match: '/v3/stat/usage',
    respond: () => json({
      status: true,
      data: [
        { name: 'qiniu/conatus-free', items: [{ key: 'output', unit_name: 'token', unit_size_default: 1000, total: 100 }] },
        { name: 'deepseek/deepseek-v4-pro', items: [{ key: 'output', unit_name: 'token', unit_size_default: 1000, total: 500 }] },
      ],
    }),
  }])
  try {
    // 固定时钟：活动 2026-11-30 截止，用例不随真实日期变红（#772 评审第 2 条）
    const FIXED_NOW = Date.parse('2026-11-15T12:00:00+08:00')
    const rows = await qiniuChannel.usage(
      CRED,
      { options: { qiniuAccessKey: 'AK', qiniuSecretKey: 'SK', qiniuActivityTier: 'verified', qiniuPlanPoints: 0 }, now: FIXED_NOW },
    )
    const [w] = rows
    assert.equal(w.name, '今日额度')
    assert.equal(w.limit, 1e8)
    assert.equal(w.amount, 100_000, '只算免费模型那 100 个 total（×1000）')
    assert.equal(w.display, '今日剩余 9990 万 / 共 1 亿 Token（已用 10 万）', '与控制台同一套中文量词')
    assert.ok(w.used > 0)
    // modelFilter 传给了用量接口（只有档位模式下才过滤成 -free）
    assert.match(stub.calls[0].headers.authorization, /^Qiniu AK:/)
    assert.equal(QINIU_FREE_MODEL_FILTER, '-free')
  } finally {
    stub.restore()
  }
})

test('用量：手填 dailyQuota 优先，且不受活动截止影响', () => {
  assert.deepEqual(qiniuResolveDailyLimit({ qiniuDailyQuota: 12345 }), { limit: 12345, source: 'dailyQuota' })
  assert.equal(qiniuResolveDailyLimit({ qiniuDailyQuota: 12345 }, Date.parse('2027-01-01T00:00:00+08:00')).limit, 12345)
  assert.equal(qiniuResolveDailyLimit({}).limit, 0, '都没填 = 不出百分比')
  assert.equal(qiniuResolveDailyLimit({}).source, null)
})

test('用量：档位名填错 → 明确抛错（别让用户对着「没额度」猜）', () => {
  assert.throws(() => qiniuResolveDailyLimit({ qiniuActivityTier: 'verifed' }), /qiniuActivityTier 填错了/)
  assert.throws(() => qiniuResolveDailyLimit({ qiniuActivityTier: 'verifed' }), /verified/)
})

test('用量：活动截止后档位不再算额度（不编造）', () => {
  const after = Date.parse(`${QINIU_ACTIVITY_ENDS_AT}T23:59:59+08:00`) + 1000
  const resolved = qiniuResolveDailyLimit({ qiniuActivityTier: 'verified' }, after)
  assert.equal(resolved.limit, 0)
  assert.equal(resolved.expired, true)
})

test('用量：AK/SK 从插件 options 读，只报「配没配好」，永不抛错', () => {
  assert.equal(qiniuReadCredentials({}).configured, false)
  assert.match(qiniuReadCredentials({}).hint, /未配 AK\/SK/)
  assert.match(qiniuReadCredentials({ qiniuAccessKey: 'AK', qiniuSecretKey: 'sk-xxx' }).hint, /qiniuSecretKey 填成了 API Key/)
  assert.match(qiniuReadCredentials({ qiniuAccessKey: 'sk-xxx', qiniuSecretKey: 'SK' }).hint, /qiniuAccessKey 填成了 API Key/)
  assert.equal(qiniuReadCredentials({ qiniuAccessKey: 'AK' }).configured, false, '只配一半 = 没配，不是错')
  assert.deepEqual(
    qiniuReadCredentials({ qiniuAccessKey: 'AK', qiniuSecretKey: 'SK', qiniuPlanPoints: 0 }),
    { configured: true, accessKey: 'AK', secretKey: 'SK' },
  )
})

test('用量：AK/SK 被拒（401）→ 卡片上说清原因，且不画假进度条', async () => {
  const stub = stubFetch([{ match: '/v3/stat/usage', respond: () => json({ error: 'bad token' }, 401) }])
  try {
    const rows = await qiniuChannel.usage(CRED, { options: { qiniuAccessKey: 'AK', qiniuSecretKey: 'SK', qiniuPlanPoints: 0 } })
    assert.equal(rows.length, 1)
    assert.match(rows[0].display, /七牛拒绝了 AK\/SK/)
    assert.equal(rows[0].used, undefined, '读失败也不能出百分比')
  } finally {
    stub.restore()
  }
})


// ── 订阅积分口径（企业订阅：积分 = token × 刊例价系数）──────────────────

const MARKET = {
  status: true,
  data: [{
    id: 'deepseek/deepseek-v4.1-flash',
    pricing_rules_v2: [{
      details_v2: {
        output_peak: { unit_name: 'token', unit_size: 1000, unit_price: 0.008 },
        ncache_peak: { unit_name: 'token', unit_size: 1000, unit_price: 0.002 },
      },
    }],
  }],
}
const costPayload = (apiKey, name, outputK, ncacheK) => ({
  status: true,
  data: {
    timezone: 'Asia/Shanghai',
    api_keys: [{
      api_key: apiKey,
      name,
      total_fee: 0.01,
      models: [{
        model_id: 'deepseek/deepseek-v4.1-flash',
        items: [
          { key: 'output_peak', usage: { count: outputK, unit: 'k/tokens' }, fee: 0 },
          { key: 'ncache_peak', usage: { count: ncacheK, unit: 'k/tokens' }, fee: 0 },
        ],
      }],
    }],
  },
})

test('积分：订阅 key 出「今日已用 + 月度已用/2000 万」，积分按刊例价系数折算', async () => {
  const key = 'sk-abcdefghij4a02'
  const stub = stubFetch([
    { match: '/v1/market/models', respond: () => json(MARKET) },
    { match: 'cost?type=day', respond: () => json(costPayload('sk-abcd*****4a02', 'default-plan', 0.02, 0.06)) },
    { match: 'cost?type=month', respond: () => json(costPayload('sk-abcd*****4a02', 'default-plan', 100, 0)) },
  ])
  try {
    const rows = await qiniuChannel.usage({ key }, { options: { qiniuAccessKey: 'AK', qiniuSecretKey: 'SK', qiniuPlanPoints: 20000000, qiniuPlanKey: 'default-plan' } })
    assert.equal(rows.length, 2)
    // 今日：20 token × ¥0.008/千 + 60 token × ¥0.002/千 → 40 + 30 = 70 积分，80 token
    assert.equal(rows[0].name, '今日已用')
    assert.equal(rows[0].display, '今日 70 积分（80 token）')
    assert.equal(rows[0].used, undefined, '今日窗口不出百分比')
    // 本月：10 万 token 全走 output_peak → 20 万积分 / 2000 万 = 1%
    assert.equal(rows[1].name, '月度积分')
    assert.equal(rows[1].limit, 20000000)
    assert.equal(rows[1].used, 1)
    assert.equal(rows[1].amount, 200000)
    assert.equal(rows[1].display, '本月已用 20 万 / 共 2000 万 积分（1.0%），剩余 1980 万')
    assert.equal(typeof rows[1].resetsAt, 'string', '重置点靠 resetsAt 表达')
  } finally {
    stub.restore()
  }
})

test('积分：声明了总额但 key 名不对上 → 只报「本月已用」，不套额度', async () => {
  const key = 'sk-abcdefghij9999'
  const stub = stubFetch([
    { match: '/v1/market/models', respond: () => json(MARKET) },
    { match: 'cost?type=day', respond: () => json(costPayload('sk-abcd*****9999', 'pay-as-you-go', 0, 0)) },
    { match: 'cost?type=month', respond: () => json(costPayload('sk-abcd*****9999', 'pay-as-you-go', 1, 0)) },
  ])
  try {
    const rows = await qiniuChannel.usage({ key }, { options: { qiniuAccessKey: 'AK', qiniuSecretKey: 'SK', qiniuPlanPoints: 20000000, qiniuPlanKey: 'default-plan' } })
    assert.equal(rows[1].name, '本月已用')
    assert.equal(rows[1].limit, undefined, '非订阅 key 不编额度')
    assert.match(rows[1].display, /^本月 2000 积分/)
  } finally {
    stub.restore()
  }
})

test('积分：没声明 qiniuPlanPoints → 出积分但不编分母、不画百分比', async () => {
  // 默认 0 = 不声明总额。别人的套餐总额不能拿来当分母（#27 后续修正）。
  const key = 'sk-ppqqzzww4r8t'
  const stub = stubFetch([
    { match: '/v1/market/models', respond: () => json(MARKET) },
    { match: 'cost?type=day', respond: () => json(costPayload('sk-abcd*****4r8t', 'default-plan', 0.02, 0)) },
    { match: 'cost?type=month', respond: () => json(costPayload('sk-abcd*****4r8t', 'default-plan', 100, 0)) },
  ])
  try {
    const rows = await qiniuChannel.usage({ key }, { options: { qiniuAccessKey: 'AK', qiniuSecretKey: 'SK' } })
    assert.equal(rows.length, 2)
    assert.equal(rows[0].display, '今日 40 积分（20 token）')
    assert.equal(rows[1].name, '本月已用')
    assert.equal(rows[1].limit, undefined, '没声明总额就不出分母')
    assert.equal(rows[1].used, undefined, '没分母就不画百分比')
    assert.equal(rows[1].display, '本月 20 万 积分（10 万 token）')
  } finally {
    stub.restore()
  }
})

test('积分：key 一把都没对上 → 退回 token 口径，不报 0 积分', async () => {
  // 「没对上」= 不知道，不是「没用」。0 积分是编出来的数字。
  const stub = stubFetch([
    { match: '/v1/market/models', respond: () => json(MARKET) },
    { match: 'cost?type=day', respond: () => json(costPayload('sk-abcd*****0000', 'other', 1, 0)) },
    { match: 'cost?type=month', respond: () => json(costPayload('sk-abcd*****0000', 'other', 1, 0)) },
    { match: '/v3/stat/usage', respond: () => json({ status: true, data: [{ name: 'qiniu/conatus-free', items: [{ key: 'output', unit_name: 'token', unit_size_default: 1000, total: 2 }] }] }) },
  ])
  try {
    const rows = await qiniuChannel.usage({ key: 'sk-nomatch12345678' }, { options: { qiniuAccessKey: 'AK', qiniuSecretKey: 'SK' } })
    assert.equal(rows.length, 1)
    assert.match(rows[0].display, /今日已用 2000/)
    assert.equal(rows[0].used, undefined)
  } finally {
    stub.restore()
  }
})

test('积分：token 有数但价目表缺计费项 → 退回 token 口径，不报 0 积分', async () => {
  const key = '***'
  // cost 里出现的计费项 key 在价目表里查不到（七牛随时可能新增计费项）
  const unpricedCost = (k) => ({
    status: true,
    data: {
      timezone: 'Asia/Shanghai',
      api_keys: [{
        api_key: 'sk-emne*****9j5h',
        name: 'default-plan',
        total_fee: 0,
        models: [{
          model_id: 'deepseek/deepseek-v4.1-flash',
          items: [{ key: 'brand_new_item', usage: { count: k, unit: 'k/tokens' }, fee: 0 }],
        }],
      }],
    },
  })
  const stub = stubFetch([
    { match: 'cost?type=day', respond: () => json(unpricedCost(0.02)) },
    { match: 'cost?type=month', respond: () => json(unpricedCost(0.02)) },
    { match: '/v3/stat/usage', respond: () => json({ status: true, data: [{ name: 'qiniu/conatus-free', items: [{ key: 'output', unit_name: 'token', unit_size_default: 1000, total: 3 }] }] }) },
  ])
  try {
    const rows = await qiniuChannel.usage({ key }, { options: { qiniuAccessKey: 'AK', qiniuSecretKey: 'SK' } })
    assert.equal(rows.length, 1)
    assert.match(rows[0].display, /今日已用 3000/)
  } finally {
    stub.restore()
  }
})

test('积分：部分计费项缺价 → 退回 token 口径，不静默少算（1133 万只算出 185 万 的同源缺陷）', async () => {
  const key = 'sk-partialgap1a02'
  // output_peak 有价 100k tokens；cache_peak（价目表新增/缺项）900k tokens 查不到价。
  // 旧逻辑：tokens 全额累加、points 只算有价项 ⇒ 报「20 万积分（100 万 token）」，
  // 真值应是 200 万积分——把 10 倍少算当成结果展示，正是本 PR 最初报告的坑。
  const partialCost = {
    status: true,
    data: {
      timezone: 'Asia/Shanghai',
      api_keys: [{
        api_key: 'sk-partial*****1a02',
        name: 'pay-as-you-go',
        total_fee: 0,
        models: [{
          model_id: 'deepseek/deepseek-v4.1-flash',
          items: [
            { key: 'output_peak', usage: { count: 100, unit: 'k/tokens' }, fee: 0 },
            { key: 'cache_peak', usage: { count: 900, unit: 'k/tokens' }, fee: 0 },
          ],
        }],
      }],
    },
  }
  const stub = stubFetch([
    { match: '/v1/subscription/usage', respond: () => json({ status: true, data: [] }) },
    { match: '/billing-api/v1/respack/month-overview', respond: () => json({ code: 0, data: [] }) },
    { match: '/v1/market/models', respond: () => json(MARKET) },
    { match: 'cost?type=day', respond: () => json(partialCost) },
    { match: 'cost?type=month', respond: () => json(partialCost) },
    { match: '/v3/stat/usage', respond: () => json({ status: true, data: [{ name: 'qiniu/conatus-free', items: [{ key: 'output', unit_name: 'token', unit_size_default: 1000, total: 2 }] }] }) },
  ])
  try {
    const rows = await qiniuChannel.usage({ key }, { options: { qiniuAccessKey: 'AK', qiniuSecretKey: 'SK' } })
    assert.equal(rows.length, 1, '部分缺价不该出积分窗口')
    assert.match(rows[0].display, /今日已用 2000/, '退回 token 口径')
    assert.equal(rows[0].used, undefined)
  } finally {
    stub.restore()
  }
})

test('积分：同账号两把 key 前 5 位相同 → 只算自己那把，不串号', async () => {
  // 我的 key 尾 4 位 1a02；账户里还有一把别人的 key 尾 4 位 2b03，两把前 5 位都是 sk-ab。
  // 旧逻辑 startsWith(apiKey.slice(0,5)) 只比 'sk-ab' ⇒ 两把都命中，别人的 90k 算进我的 10k。
  const key = 'sk-abMINEKEYzzzz1a02'
  const entry = (masked, count) => ({
    api_key: masked,
    name: 'n',
    total_fee: 0,
    models: [{
      model_id: 'deepseek/deepseek-v4.1-flash',
      items: [{ key: 'output_peak', usage: { count, unit: 'k/tokens' }, fee: 0 }],
    }],
  })
  const dayCost = { status: true, data: { api_keys: [entry('sk-abOTHERKEY*****2b03', 90), entry('sk-abMINEKEY*****1a02', 10)] } }
  const stub = stubFetch([
    { match: '/v1/subscription/usage', respond: () => json({ status: true, data: [] }) },
    { match: '/billing-api/v1/respack/month-overview', respond: () => json({ code: 0, data: [] }) },
    { match: '/v1/market/models', respond: () => json(MARKET) },
    { match: 'cost?type=day', respond: () => json(dayCost) },
    { match: 'cost?type=month', respond: () => json(dayCost) },
  ])
  try {
    const rows = await qiniuChannel.usage({ key }, { options: { qiniuAccessKey: 'AK', qiniuSecretKey: 'SK' } })
    // 只算我的 10k token → 10k × ¥0.008/千 = ¥0.08 × 250000 = 2 万积分
    assert.match(rows[0].display, /今日 2 万 积分（1 万 token）/, '不该把别人的 90k 算进来')
  } finally {
    stub.restore()
  }
})

test('积分：qiniuPlanPoints 显式设 0 → 跳过三级额度口径，直接走 token 档位', async () => {
  const stub = stubFetch([
    // 订阅/资源包/cost 都有数据也不该被读：0 是「关掉」，不是「没填」
    { match: '/v1/subscription/usage', respond: () => json(SUB_USAGE_OK) },
    { match: '/billing-api/v1/respack/month-overview', respond: () => json({ code: 0, data: [AI_PACK] }) },
    { match: '/v1/market/models', respond: () => json(MARKET) },
    { match: 'cost?type=', respond: () => json(costPayload('sk-abcd*****4a02', 'default-plan', 0.02, 0)) },
    { match: '/v3/stat/usage', respond: () => json({ status: true, data: [{ name: 'qiniu/conatus-free', items: [{ key: 'output', unit_name: 'token', unit_size_default: 1000, total: 1 }] }] }) },
  ])
  try {
    const rows = await qiniuChannel.usage(
      CRED,
      { options: { qiniuAccessKey: 'AK', qiniuSecretKey: 'SK', qiniuPlanPoints: 0 } },
    )
    assert.equal(rows.length, 1)
    assert.match(rows[0].display, /今日已用 1000/)
    assert.equal(stub.calls.some((c) => c.url.includes('/v1/subscription/usage')), false, '显式 0 不查订阅')
    assert.equal(stub.calls.some((c) => c.url.includes('respack')), false, '显式 0 不查资源包')
    assert.equal(stub.calls.some((c) => c.url.includes('/v1/market/models')), false, '显式 0 不查价目表')
  } finally {
    stub.restore()
  }
})

test('积分：cost 接口挂了 → 退回 token 口径，不抛、不出假百分比', async () => {
  const stub = stubFetch([
    { match: '/v1/market/models', respond: () => json(MARKET) },
    { match: 'cost?type=day', respond: () => json({ status: false, error: 'boom' }) },
    { match: 'cost?type=month', respond: () => json({ status: false, error: 'boom' }) },
    { match: '/v3/stat/usage', respond: () => json({ status: true, data: [{ name: 'qiniu/conatus-free', items: [{ key: 'output', unit_name: 'token', unit_size_default: 1000, total: 4 }] }] }) },
  ])
  try {
    const rows = await qiniuChannel.usage(CRED, { options: { qiniuAccessKey: 'AK', qiniuSecretKey: 'SK' } })
    assert.equal(rows.length, 1)
    assert.match(rows[0].display, /今日已用 4000/)
    assert.equal(rows[0].used, undefined, '没有总额就不画百分比')
    assert.ok(stub.calls.some((c) => c.url.includes('/v3/stat/usage')), '退回 token 端点')
  } finally {
    stub.restore()
  }
})

// ── 官方订阅额度端点（issue #31 / PR #28 提交②）────────────────────────

// 真机响应形状（裁剪）：usage_week / usage_month 的 consumed/limit/remaining 与控制台同源
const SUB_USAGE_OK = {
  status: true,
  data: [{
    subscription: { is_active: true, credit_limit_per_week: 20000000, credit_limit_per_month: 49500000 },
    usage_week: {
      window_start: '2026-11-30T00:00:00+08:00',
      window_end: '2026-12-07T00:00:00+08:00',
      consumed_credits: 11331383,
      limit_credits: 20000000,
      remaining_credits: 8668617,
    },
    usage_month: {
      window_start: '2026-12-03T00:00:00+08:00',
      window_end: '2027-01-03T00:00:00+08:00',
      consumed_credits: 11331383,
      limit_credits: 49500000,
      remaining_credits: 38168617,
    },
  }],
}

test('订阅优先：/v1/subscription/usage 生效 → 周/月窗口原样透出，不折算、不碰 cost', async () => {
  const stub = stubFetch([{ match: '/v1/subscription/usage', respond: () => json(SUB_USAGE_OK) }])
  try {
    const rows = await qiniuChannel.usage(CRED, { options: { qiniuAccessKey: 'AK', qiniuSecretKey: 'SK' } })
    assert.equal(rows.length, 2)
    assert.equal(rows[0].name, '周度积分')
    assert.equal(rows[0].limit, 20000000)
    assert.equal(rows[0].amount, 11331383, 'consumed_credits 原样透传')
    assert.equal(rows[0].used, 56.656915)
    assert.equal(rows[0].display, '本周已用 1133 万 / 共 2000 万 积分（56.7%），剩余 867 万')
    assert.equal(rows[0].resetsAt, new Date(Date.parse('2026-12-07T00:00:00+08:00')).toISOString(),
      '重置点取服务端 window_end，不是自己算的周一')
    assert.equal(rows[1].name, '月度积分')
    assert.equal(rows[1].limit, 49500000)
    assert.equal(rows[1].display, '月度已用 1133 万 / 共 4950 万 积分（22.9%），剩余 3817 万')
    assert.equal(stub.calls.some((c) => c.url.includes('/v3/stat/usage/apikey/cost')), false,
      '订阅命中后不再打 cost 接口（折算对不平）')
    assert.equal(stub.calls.some((c) => c.url.includes('respack')), false, '订阅命中后不看资源包')
    const sub = stub.calls.find((c) => c.url.includes('/v1/subscription/usage'))
    assert.match(sub.headers.authorization, /^Qiniu AK:/, '订阅端点同样走 AK/SK 签名')
  } finally {
    stub.restore()
  }
})

test('订阅优先：无生效订阅（data 空 / is_active=false）→ 返回 null，交给下一级', async () => {
  for (const payload of [
    { status: true, data: [] },
    { status: true, data: [{ subscription: { is_active: false }, usage_week: { limit_credits: 20000000 } }] },
  ]) {
    const stub = stubFetch([{ match: '/v1/subscription/usage', respond: () => json(payload) }])
    try {
      const rows = await qiniuSubscriptionWindows({ accessKey: 'AK', secretKey: 'SK' }, Date.now())
      assert.equal(rows, null)
    } finally {
      stub.restore()
    }
  }
})

// ── 资源包账单（issue #31 第二点）─────────────────────────────────────

const respackPayload = (rows) => ({ code: 0, message: 'Success', data: rows })
const AI_PACK = {
  item_name: 'AI推理大模型系列通用计费项',
  zone_name: '中国大陆',
  available_time: '全时段',
  total_surplus: 10000000,
  month_used: 2500000,
  month_remain: 7500000,
  respack_unit: 'token',
}

test('资源包：订阅没有 → 读账单 API 的「AI 推理」计费项，出剩余/已用', async () => {
  const stub = stubFetch([
    { match: '/v1/subscription/usage', respond: () => json({ status: true, data: [] }) },
    { match: '/billing-api/v1/respack/month-overview', respond: () => json(respackPayload([
      // 同账号的 CDN 包必须被忽略，否则会把 GB 当 token 显示
      { item_name: 'CDN加速通用计费项', total_surplus: 5120, month_used: 0, month_remain: 5120, respack_unit: 'GB' },
      AI_PACK,
    ])) },
  ])
  try {
    const FIXED_NOW = Date.parse('2026-12-08T12:00:00+08:00')
    const rows = await qiniuChannel.usage(CRED, {
      options: { qiniuAccessKey: 'AK', qiniuSecretKey: 'SK' },
      now: FIXED_NOW,
    })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].name, '资源包额度')
    assert.equal(rows[0].limit, 10000000)
    assert.equal(rows[0].amount, 2500000)
    assert.equal(rows[0].used, 25)
    assert.equal(rows[0].display, '本月剩余 750 万 token / 共 1000 万 token（已用 250 万 token；AI推理大模型系列通用计费项）')
    assert.equal(rows[0].resetsAt, new Date(Date.parse('2027-01-01T00:00:00+08:00')).toISOString(),
      '资源包没有作废时间，只挂「下月 1 号」的重置点')
    assert.equal(stub.calls.some((c) => c.url.includes('/v3/stat/usage/apikey/cost')), false,
      '资源包命中后不再折算 cost')
  } finally {
    stub.restore()
  }
})

test('资源包：只有非 AI 计费项（CDN 等）→ 不算额度，回退 cost 折算', async () => {
  const stub = stubFetch([
    { match: '/v1/subscription/usage', respond: () => json({ status: true, data: [] }) },
    { match: '/billing-api/v1/respack/month-overview', respond: () => json(respackPayload([
      { item_name: 'CDN加速通用计费项', total_surplus: 5120, month_used: 0, month_remain: 5120, respack_unit: 'GB' },
    ])) },
    { match: '/v1/market/models', respond: () => json(MARKET) },
    { match: 'cost?type=day', respond: () => json(costPayload('sk-abcd*****4a02', 'default-plan', 0.02, 0)) },
    { match: 'cost?type=month', respond: () => json(costPayload('sk-abcd*****4a02', 'default-plan', 100, 0)) },
  ])
  try {
    // key 要和 cost 响应里的脱敏 api_key 对得上（前 5 位 sk-ab 相同），否则 cost 口径判「没对上」
    const rows = await qiniuChannel.usage({ key: 'sk-abcd1234' }, { options: { qiniuAccessKey: 'AK', qiniuSecretKey: 'SK' } })
    assert.equal(rows[0].name, '今日已用')
    assert.equal(rows[0].display, '今日 40 积分（20 token）')
    assert.equal(rows.some((w) => w.name === '资源包额度'), false, 'CDN 包不是 token 额度')
  } finally {
    stub.restore()
  }
})

test('资源包：账单 API 报错（code≠0）→ 返回 null，不抛', async () => {
  const stub = stubFetch([
    { match: '/billing-api/v1/respack/month-overview', respond: () => json({ code: 1010, message: 'RespackOverviewGetFailed' }) },
  ])
  try {
    assert.equal(await qiniuRespackWindows({ accessKey: 'AK', secretKey: 'SK' }, Date.now()), null)
  } finally {
    stub.restore()
  }
})

test('资源包：名字里含 "Baidu" 的无关包不能被当成 AI 额度（\\bAI\\b 边界）', async () => {
  const stub = stubFetch([
    { match: '/v1/subscription/usage', respond: () => json({ status: true, data: [] }) },
    { match: '/billing-api/v1/respack/month-overview', respond: () => json(respackPayload([
      { item_name: 'Baidu 智能云加速包', total_surplus: 999, month_used: 0, month_remain: 999, respack_unit: 'GB' },
    ])) },
    { match: '/v1/market/models', respond: () => json(MARKET) },
    { match: 'cost?type=day', respond: () => json(costPayload('sk-abcd*****4a02', 'default-plan', 0.02, 0)) },
    { match: 'cost?type=month', respond: () => json(costPayload('sk-abcd*****4a02', 'default-plan', 100, 0)) },
  ])
  try {
    // key 要与 cost 响应的脱敏 api_key 对得上（前 5 位 sk-ab），否则 cost 口径判「没对上」
    const rows = await qiniuChannel.usage({ key: 'sk-abcd1234' }, { options: { qiniuAccessKey: 'AK', qiniuSecretKey: 'SK' } })
    assert.equal(rows.some((w) => w.name === '资源包额度'), false, '"Baidu" 里的 ai 不是 AI 计费项')
    assert.equal(rows[0].name, '今日已用')
  } finally {
    stub.restore()
  }
})

// ── 多张资源包 + 每日额度并列（issue #35）───────────────────────────

// 真机 2026-12-13：同账号两张 AI 包；单位是 k/tokens（不认识的原样透出，不换算）
const TWO_PACKS = [
  { item_name: 'AI推理大模型系列通用计费项', zone_name: '中国大陆', available_time: '全时段', total_surplus: 3000, month_used: 111, month_remain: 2889, respack_unit: 'k/tokens' },
  { item_name: 'Al 大模型全模态融合计费项', zone_name: '中国大陆', available_time: '全时段', total_surplus: 5000, month_used: 0, month_remain: 5000, respack_unit: 'k/tokens' },
]
// 今日已用 480 token（0.48 × unit_size_default 1000），全部来自免费模型
const FREE_TODAY = {
  status: true,
  data: [{ name: 'qiniu/conatus-free', items: [{ key: 'output', unit_name: 'token', unit_size_default: 1000, total: 0.48 }] }],
}

test('资源包：多张 AI 计费项 → 每张一个窗口、名字带序号（只列第一张 = 谎报另一类没额度）', async () => {
  const stub = stubFetch([{
    match: '/billing-api/v1/respack/month-overview',
    respond: () => json(respackPayload([
      { item_name: 'CDN加速通用计费项', total_surplus: 5120, month_used: 0, month_remain: 5120, respack_unit: 'GB' },
      ...TWO_PACKS,
    ])),
  }])
  try {
    const rows = await qiniuRespackWindows({ accessKey: 'AK', secretKey: 'SK' }, Date.parse('2026-12-13T12:00:00+08:00'))
    assert.equal(rows.length, 2)
    assert.deepEqual(rows.map((w) => w.name), ['资源包额度 1/2', '资源包额度 2/2'])
    assert.equal(rows[0].display, '本月剩余 2889 k/tokens / 共 3000 k/tokens（已用 111 k/tokens；AI推理大模型系列通用计费项）')
    assert.equal(rows[0].used, 3.7)
    assert.equal(rows[1].display, '本月剩余 5000 k/tokens / 共 5000 k/tokens（已用 0 k/tokens；Al 大模型全模态融合计费项）')
    assert.equal(rows[1].limit, 5000)
    assert.equal(rows[0].resetsAt, rows[1].resetsAt, '同一份响应，重置点一致')
  } finally {
    stub.restore()
  }
})

test('并列：声明了 qiniuDailyQuota 且资源包命中 → 今日额度与资源包同屏，不打 cost', async () => {
  const stub = stubFetch([
    { match: '/v1/subscription/usage', respond: () => json({ status: true, data: [] }) },
    { match: '/billing-api/v1/respack/month-overview', respond: () => json(respackPayload([AI_PACK])) },
    { match: '/v3/stat/usage', respond: () => json(FREE_TODAY) },
  ])
  try {
    const rows = await qiniuChannel.usage(CRED, {
      options: { qiniuAccessKey: 'AK', qiniuSecretKey: 'SK', qiniuDailyQuota: 100000000 },
    })
    assert.deepEqual(rows.map((w) => w.name), ['今日额度', '资源包额度'])
    assert.equal(rows[0].display, '今日剩余 10000 万 / 共 1 亿 Token（已用 480）')
    assert.equal(rows[0].amount, 480)
    assert.equal(rows[1].display, '本月剩余 750 万 token / 共 1000 万 token（已用 250 万 token；AI推理大模型系列通用计费项）')
    assert.equal(stub.calls.some((c) => c.url.includes('cost?type=')), false, '积分口径已由资源包给出，不折算 cost')
  } finally {
    stub.restore()
  }
})

test('并列：订阅生效 + 声明了每日额度 → 今日额度排在周 / 月积分前面，不碰资源包', async () => {
  const stub = stubFetch([
    { match: '/v1/subscription/usage', respond: () => json(SUB_USAGE_OK) },
    { match: '/billing-api/v1/respack/month-overview', respond: () => json(respackPayload([AI_PACK])) },
    { match: '/v3/stat/usage', respond: () => json(FREE_TODAY) },
  ])
  try {
    const rows = await qiniuChannel.usage(CRED, {
      options: { qiniuAccessKey: 'AK', qiniuSecretKey: 'SK', qiniuDailyQuota: 100000000 },
    })
    assert.deepEqual(rows.map((w) => w.name), ['今日额度', '周度积分', '月度积分'])
    assert.equal(stub.calls.some((c) => c.url.includes('respack')), false, '订阅优先于资源包的顺序不变')
  } finally {
    stub.restore()
  }
})

test('并列时今日用量读失败 → 积分口径照出，每日那一行说清原因、不画进度条', async () => {
  const stub = stubFetch([
    { match: '/v1/subscription/usage', respond: () => json({ status: true, data: [] }) },
    { match: '/billing-api/v1/respack/month-overview', respond: () => json(respackPayload([AI_PACK])) },
    { match: '/v3/stat/usage', respond: () => json({ error: 'bad token' }, 401) },
  ])
  try {
    const rows = await qiniuChannel.usage(CRED, {
      options: { qiniuAccessKey: 'AK', qiniuSecretKey: 'SK', qiniuDailyQuota: 100000000 },
    })
    assert.equal(rows.length, 2, '一支读不到不该把另一支也抹掉')
    assert.match(rows[0].display, /七牛拒绝了 AK\/SK/)
    assert.equal(rows[0].used, undefined, '读失败也不能出百分比')
    assert.equal(rows[1].name, '资源包额度')
  } finally {
    stub.restore()
  }
})

test('并列时档位名填错 → 积分口径照出 + 一行「档位配置有误」，不去读今日用量', async () => {
  const stub = stubFetch([
    { match: '/v1/subscription/usage', respond: () => json({ status: true, data: [] }) },
    { match: '/billing-api/v1/respack/month-overview', respond: () => json(respackPayload([AI_PACK])) },
  ])
  try {
    const rows = await qiniuChannel.usage(CRED, {
      options: { qiniuAccessKey: 'AK', qiniuSecretKey: 'SK', qiniuActivityTier: 'verifed' },
    })
    assert.deepEqual(rows.map((w) => w.name), ['额度', '资源包额度'])
    assert.match(rows[0].display, /qiniuActivityTier 填错了/)
    assert.equal(stub.calls.some((c) => c.url.includes('/v3/stat/usage')), false)
  } finally {
    stub.restore()
  }
})

test('没声明每日额度 → 积分口径命中时仍只出积分口径，不去读今日用量（并列只在声明后生效）', async () => {
  const stub = stubFetch([
    { match: '/v1/subscription/usage', respond: () => json({ status: true, data: [] }) },
    { match: '/billing-api/v1/respack/month-overview', respond: () => json(respackPayload([AI_PACK])) },
  ])
  try {
    const rows = await qiniuChannel.usage(CRED, { options: { qiniuAccessKey: 'AK', qiniuSecretKey: 'SK' } })
    assert.deepEqual(rows.map((w) => w.name), ['资源包额度'])
    assert.equal(stub.calls.some((c) => c.url.includes('/v3/stat/usage')), false)
  } finally {
    stub.restore()
  }
})


test('三级优先级：订阅 > 资源包 > cost 折算（三级都有数据时只出订阅）', async () => {
  const stub = stubFetch([
    { match: '/v1/subscription/usage', respond: () => json(SUB_USAGE_OK) },
    { match: '/billing-api/v1/respack/month-overview', respond: () => json(respackPayload([AI_PACK])) },
    { match: '/v1/market/models', respond: () => json(MARKET) },
    { match: 'cost?type=day', respond: () => json(costPayload('sk-abcd*****4a02', 'default-plan', 0.02, 0)) },
    { match: 'cost?type=month', respond: () => json(costPayload('sk-abcd*****4a02', 'default-plan', 100, 0)) },
  ])
  try {
    const rows = await qiniuChannel.usage(CRED, { options: { qiniuAccessKey: 'AK', qiniuSecretKey: 'SK' } })
    assert.deepEqual(rows.map((w) => w.name), ['周度积分', '月度积分'])
    assert.equal(stub.calls.some((c) => c.url.includes('respack')), false)
    assert.equal(stub.calls.some((c) => c.url.includes('cost?type=')), false)
  } finally {
    stub.restore()
  }
})

test('三级优先级：订阅失败 → 资源包命中 → 不打 cost', async () => {
  const stub = stubFetch([
    { match: '/v1/subscription/usage', respond: () => json({ status: false, error: 'boom' }) },
    { match: '/billing-api/v1/respack/month-overview', respond: () => json(respackPayload([AI_PACK])) },
    { match: '/v1/market/models', respond: () => json(MARKET) },
  ])
  try {
    const rows = await qiniuChannel.usage(CRED, { options: { qiniuAccessKey: 'AK', qiniuSecretKey: 'SK' } })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].name, '资源包额度')
    assert.equal(stub.calls.some((c) => c.url.includes('cost?type=')), false)
  } finally {
    stub.restore()
  }
})

test('周窗口兜底：服务端没给 window_end 时用北京时间本周一 0 点推算', () => {
  // 2026-12-06 是周日：本周一 = 11-30，下周一（重置点）= 12-07
  const now = Date.parse('2026-12-06T23:00:00+08:00')
  assert.equal(new Date(qiniuShanghaiWeekStart(now)).toISOString(), '2026-11-29T16:00:00.000Z')
  assert.equal(new Date(qiniuShanghaiWeekStart(now, 1)).toISOString(), '2026-12-06T16:00:00.000Z')
  const monday = Date.parse('2026-12-07T10:00:00+08:00')
  assert.equal(new Date(qiniuShanghaiWeekStart(monday)).toISOString(), '2026-12-06T16:00:00.000Z')
})

// ── 签到 ──────────────────────────────────────────────────────────────

test('签到：七牛没有签到端点 → inactive（绝不用 failed）', () => {
  assert.equal(qiniuChannel.checkin().outcome, 'inactive')
})

test('额度窗口是「重置型」：源码不手拼带作废时间的档位名', async () => {
  // 门禁（AGENTS.md 第 1 条）覆盖：渠道源码出现「带作废时间的额度包」逻辑才需要 banding，
  // 七牛云只有「每日重置」窗口（rescio 同款），所以这里断言窗口只靠 resetsAt 表达。
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(join(import.meta.dirname, '..', 'src', 'qiniu.mjs'), 'utf8')
  assert.ok(!src.includes('到期'), '重置型渠道不该出现「到期」口径')
  assert.ok(!/expiryBandedWindows|assignExpiryBands/.test(src), '本渠道没有作废包，不需要滚动指针工具')
})

test('目录：短名碰撞时保留完整 id（key 不含斜杠），不随遍历顺序变', () => {
  // a/x 与 b/x 的短名都是 'x' ⇒ 两条都得用完整 id 压平，不能用短名
  const keys = qiniuPlanKeys(['b/x', 'a/x', 'solo'])
  assert.equal(keys.get('a/x'), 'a-x')
  assert.equal(keys.get('b/x'), 'b-x')
  assert.equal(keys.get('solo'), 'solo')
  assert.equal(keys.get('solo'), 'solo', '唯一短名仍用短名')
  const reordered = qiniuPlanKeys(['solo', 'a/x', 'b/x'])
  assert.deepEqual([...reordered.entries()].sort(), [...keys.entries()].sort(), '顺序无关')
})
