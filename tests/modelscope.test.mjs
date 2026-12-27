// ModelScope（魔搭）渠道测试 —— fetch 全部 mock，零真实网络请求。
//
// 覆盖：令牌归一（裸/Bearer/JSON）、打码、站点解析（cn/intl）、请求头 Accept 区分、
// 模型 id 归一（不剥命名空间）、key 规划（斜杠处理/短名冲突）、兜底表匹配（剥快照/前缀）、
// 目录远端解析与兜底、对话透传（非流式/流式/401 打标/429 与 402 与上下文超限分级）、
// 额度（魔粒余额映射/冻结/未登录/401/非 JSON）、签到（已领/新领/无活动/失败）、渠道契约。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-hub-modelscope-'))
process.env.DSH_HUB_SNAPSHOT_PATH = join(sandbox, 'snapshot.js')
process.env.DSH_HUB_SWITCH_PATH = join(sandbox, 'providers-hub.json')

const {
  modelscopeChannel,
  normalizeModelscopeKey,
  maskModelscopeKey,
  modelscopeRegionOf,
  modelscopeSite,
  modelscopeHeaders,
  normalizeModelscopeModelId,
  resolveModelscopeUpstreamId,
  findModelscopeFallback,
  buildModelscopeModels,
  modelscopeErrorResponse,
  modelscopeKeyFor,
  modelscopePlanKeys,
  modelscopeDailyAmount,
  modelscopeUtc8DateString,
  MODELSCOPE_CHANNEL_ID,
  MODELSCOPE_DISPLAY_NAME,
  MODELSCOPE_SITES,
  MODELSCOPE_FALLBACK_ROWS,
} = await import('../src/modelscope.mjs')

test.after(() => rmSync(sandbox, { recursive: true, force: true }))

const fallbackModels = modelscopeChannel.fallbackModels
const KEY = `ms-${'a'.repeat(20)}`

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function stubFetch(impl) {
  const original = globalThis.fetch
  globalThis.fetch = impl
  return () => { globalThis.fetch = original }
}

// ── 令牌归一与打码 ──────────────────────────────────────────────────────

test('normalizeModelscopeKey：裸串 / Bearer 前缀 / JSON access_token 都能取；空白归空', () => {
  assert.equal(normalizeModelscopeKey(KEY), KEY)
  assert.equal(normalizeModelscopeKey(`Bearer ${KEY}`), KEY)
  assert.equal(normalizeModelscopeKey(`bearer   ${KEY}  `), KEY)
  assert.equal(normalizeModelscopeKey({ access_token: KEY }), KEY)
  // 字段优先级：token 先于 access_token
  assert.equal(normalizeModelscopeKey({ access_token: 'ignored-second', token: KEY }), KEY)
  assert.equal(normalizeModelscopeKey('   '), '')
  assert.equal(normalizeModelscopeKey(undefined), '')
})

test('maskModelscopeKey：合法形状打码为 ms-…尾4；非法形状返回空串', () => {
  assert.equal(maskModelscopeKey(KEY), `ms-…${KEY.slice(-4)}`)
  assert.equal(maskModelscopeKey('sk-xxx'), '')
  assert.equal(maskModelscopeKey('ms-short'), '')
  assert.equal(maskModelscopeKey(undefined), '')
})

// ── 站点解析与请求头 ────────────────────────────────────────────────────

test('modelscopeRegionOf：options > credential.region > 默认 cn；别名归一', () => {
  assert.equal(modelscopeRegionOf(KEY, {}), 'cn')
  assert.equal(modelscopeRegionOf(KEY, { modelscopeRegion: 'intl' }), 'intl')
  assert.equal(modelscopeRegionOf(KEY, { modelscopeRegion: 'INTERNATIONAL' }), 'intl')
  assert.equal(modelscopeRegionOf(KEY, { region: 'ai' }), 'intl')
  assert.equal(modelscopeRegionOf({ region: 'global' }, {}), 'intl')
  assert.equal(modelscopeRegionOf({ region: 'cn' }, { modelscopeRegion: 'intl' }), 'intl')
})

test('modelscopeSite / modelscopeHeaders：双站 baseUrl 与 Accept 按用途区分', () => {
  assert.equal(modelscopeSite('cn').baseUrl, 'https://api-inference.modelscope.cn/v1')
  assert.equal(modelscopeSite('intl').baseUrl, 'https://api-inference.modelscope.ai/v1')
  assert.equal(modelscopeSite(undefined).baseUrl, MODELSCOPE_SITES.cn.baseUrl)
  const h = modelscopeHeaders(KEY, 'application/json')
  assert.equal(h['content-type'], 'application/json')
  assert.equal(h.accept, 'application/json')
  assert.equal(h.authorization, `Bearer ${KEY}`)
  assert.equal(modelscopeHeaders(KEY).accept, 'text/event-stream')
})

// ── 模型 id / key 规划 ──────────────────────────────────────────────────

test('normalizeModelscopeModelId：只去空白，绝不剥命名空间前缀', () => {
  assert.equal(normalizeModelscopeModelId('  deepseek-ai/DeepSeek-V4-Pro '), 'deepseek-ai/DeepSeek-V4-Pro')
  assert.equal(normalizeModelscopeModelId(undefined), '')
})

test('modelscopeKeyFor / modelscopePlanKeys：取末段，短名冲突才用完整 id', () => {
  assert.equal(modelscopeKeyFor('deepseek-ai/DeepSeek-V4-Pro'), 'DeepSeek-V4-Pro')
  const plan = modelscopePlanKeys(['a/Shared', 'b/Shared', 'c/Unique'])
  assert.equal(plan.get('a/Shared'), 'a-Shared')
  assert.equal(plan.get('b/Shared'), 'b-Shared')
  assert.equal(plan.get('c/Unique'), 'Unique')
})

test('resolveModelscopeUpstreamId：catalog 记录过的 key 能还原成上游 id', () => {
  // 先经兜底表登记（模块加载时已 rememberUpstream）
  const someId = MODELSCOPE_FALLBACK_ROWS[0].id
  const key = modelscopeKeyFor(someId)
  assert.equal(resolveModelscopeUpstreamId(key), someId)
  // 含斜杠的完整 id 原样返回
  assert.equal(resolveModelscopeUpstreamId('foo/bar'), 'foo/bar')
})

// ── 兜底表匹配 ──────────────────────────────────────────────────────────

test('findModelscopeFallback：精确 / 剥日期快照 / 前缀边界 都能命中', () => {
  assert.equal(findModelscopeFallback('deepseek-ai/DeepSeek-V4-Pro').name, 'DeepSeek-V4-Pro (魔搭)')
  // 带日期快照的近似 id 命中同族
  const snap = findModelscopeFallback('deepseek-ai/DeepSeek-V4-Flash-0912')
  assert.ok(snap)
  assert.equal(snap.id, 'deepseek-ai/DeepSeek-V4-Flash-0731')
  assert.equal(findModelscopeFallback('unknown/nonexistent-model'), undefined)
})

test('buildModelscopeModels：未知模型给默认窗口 128k、工具开；已知模型带真实窗口', () => {
  const models = buildModelscopeModels(['deepseek-ai/DeepSeek-V4-Pro', 'vendor/Unknown-X'])
  const known = models[modelscopeKeyFor('deepseek-ai/DeepSeek-V4-Pro')]
  assert.equal(known.limit.context, 1_048_576)
  assert.equal(known.tool_call, true)
  assert.deepEqual(known.modalities.input, ['text'])
  const unknown = models[modelscopeKeyFor('vendor/Unknown-X')]
  assert.equal(unknown.limit.context, 128_000)
  assert.equal(unknown.limit.output, 8_192)
})

test('fallbackModels：是对象（非数组）、带 36 条兜底、首条识图模型声明 image 模态', () => {
  assert.ok(fallbackModels && typeof fallbackModels === 'object' && !Array.isArray(fallbackModels))
  assert.equal(Object.keys(fallbackModels).length, MODELSCOPE_FALLBACK_ROWS.length)
  assert.ok(Object.keys(fallbackModels).length >= 36)
  const flash = fallbackModels[modelscopeKeyFor('deepseek-ai/DeepSeek-V4.1-Flash-1017')]
  assert.deepEqual(flash.modalities.input, ['text', 'image'])
  assert.deepEqual(flash.reasoning, ['none'])
})

// ── 目录 ────────────────────────────────────────────────────────────────

test('catalog：无 key 走兜底；有效 key 拉 /v1/models 并映射', async () => {
  const empty = await modelscopeChannel.catalog({}, {})
  assert.equal(Object.keys(empty).length, Object.keys(fallbackModels).length)

  const restore = stubFetch(async (url) => {
    assert.match(String(url), /\/v1\/models$/)
    return json({ data: [{ id: 'qwen/Qwen9-Test' }, { id: 'zhipu/GLM-Test' }] })
  })
  try {
    const models = await modelscopeChannel.catalog({ token: KEY }, {})
    assert.ok(models[modelscopeKeyFor('qwen/Qwen9-Test')])
    assert.ok(models[modelscopeKeyFor('zhipu/GLM-Test')])
  } finally {
    restore()
  }
})

test('catalog：上游 500 或目录空 → 回落兜底，不抛错', async () => {
  const restore = stubFetch(async () => json({}, 500))
  try {
    const models = await modelscopeChannel.catalog({ token: KEY }, {})
    assert.equal(Object.keys(models).length, Object.keys(fallbackModels).length)
  } finally {
    restore()
  }
})

// ── 对话 ────────────────────────────────────────────────────────────────

test('chat：无 key → 401 错误体', async () => {
  const res = await modelscopeChannel.chat({}, { body: { model: 'x', stream: false } })
  assert.equal(res.status, 401)
  const body = await res.json()
  assert.match(body.error.message, /未登录/)
})

test('chat：请求缺 model → 400', async () => {
  const res = await modelscopeChannel.chat({ token: KEY }, { body: { stream: false } })
  assert.equal(res.status, 400)
})

test('chat：成功时把 OpenAI 响应原样透传（保留状态与 body）', async () => {
  const seen = {}
  const restore = stubFetch(async (url, init) => {
    seen.url = String(url)
    seen.body = JSON.parse(init.body)
    seen.auth = init.headers.authorization
    seen.accept = init.headers.accept
    return json({ id: 'cmpl-1', choices: [{ message: { content: 'hi' } }] })
  })
  try {
    const res = await modelscopeChannel.chat(
      { token: KEY },
      { body: { model: 'deepseek-ai/DeepSeek-V4-Pro', stream: false, messages: [] } },
    )
    assert.equal(res.status, 200)
    const data = await res.json()
    assert.equal(data.id, 'cmpl-1')
    assert.match(seen.url, /\/v1\/chat\/completions$/)
    assert.equal(seen.auth, `Bearer ${KEY}`)
    assert.equal(seen.accept, 'application/json')
    // model 从 key 还原成上游 id
    assert.equal(seen.body.model, 'deepseek-ai/DeepSeek-V4-Pro')
  } finally {
    restore()
  }
})

test('chat：401 → 透传上游响应并打 x-magpie-sign-in: expired', async () => {
  const restore = stubFetch(async () =>
    new Response('{"error":{"message":"invalid token"}}', {
      status: 401,
      headers: { 'content-type': 'application/json', 'content-length': '35' },
    }))
  try {
    const res = await modelscopeChannel.chat({ token: KEY }, { body: { model: 'x', stream: false } })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get('x-magpie-sign-in'), 'expired')
    assert.equal(res.headers.get('content-length'), null)
  } finally {
    restore()
  }
})

test('modelscopeErrorResponse：429/402/上下文超限/5xx 分级正确', () => {
  const limited = modelscopeErrorResponse(429, '{"error":{"message":"rate limit"}}')
  assert.equal(limited.status, 429)
  const quota = modelscopeErrorResponse(402, '{"message":"insufficient 魔粒"}')
  assert.equal(quota.status, 402)
  const context = modelscopeErrorResponse(400, '{"error":{"message":"This model maximum context length is 8192 tokens"}}')
  assert.equal(context.status, 400)
  const server = modelscopeErrorResponse(503, 'boom')
  assert.equal(server.status, 502)
})

// ── 额度 ────────────────────────────────────────────────────────────────

test('usage：魔粒余额映射为单窗，带冻结时文案区分', async () => {
  const restore = stubFetch(async (url) => {
    assert.match(String(url), /\/openapi\/v1\/magicubes\/balance$/)
    return json({ success: true, data: { total_balance: 281, available_balance: 281, frozen_amount: 0 } })
  })
  try {
    const windows = await modelscopeChannel.usage({ token: KEY }, {})
    assert.equal(windows.length, 1)
    assert.equal(windows[0].name, '魔粒余额')
    assert.equal(windows[0].remaining, 281)
    assert.match(windows[0].display, /剩余 281 魔粒/)
  } finally {
    restore()
  }

  const restore2 = stubFetch(async () =>
    json({ success: true, data: { available_balance: 100, frozen_amount: 50 } }))
  try {
    const windows = await modelscopeChannel.usage({ token: KEY }, {})
    assert.match(windows[0].display, /冻结 50/)
  } finally {
    restore2()
  }
})

test('usage：无 key / 401 / 非 JSON 都给出可读提示而非抛错', async () => {
  const noKey = await modelscopeChannel.usage({}, {})
  assert.match(noKey[0].display, /未登录/)

  const restore = stubFetch(async () => json({}, 401))
  try {
    const windows = await modelscopeChannel.usage({ token: KEY }, {})
    assert.match(windows[0].display, /登录态无效/)
  } finally {
    restore()
  }

  const restore2 = stubFetch(async () =>
    new Response('<html>not json</html>', { status: 200, headers: { 'content-type': 'application/json' } }))
  try {
    const windows = await modelscopeChannel.usage({ token: KEY }, {})
    assert.match(windows[0].display, /不是 JSON|未包含/)
  } finally {
    restore2()
  }
})

// ── 签到 ────────────────────────────────────────────────────────────────

test('modelscopeUtc8DateString / modelscopeDailyAmount：日期按 UTC+8、只累加做题类规则', () => {
  assert.match(modelscopeUtc8DateString(Date.UTC(2026, 0, 1, 0, 0, 0)), /^\d{4}-\d{2}-\d{2}$/)
  const sum = modelscopeDailyAmount([
    { rule_key: 'daily_active', total_amount: 20, type: 'EARN' },
    { rule_key: 'aliyun_bindlogin', total_amount: 5, type: 'EARN' },
    { rule_key: 'unknown_rule', total_amount: 999, type: 'EARN' },
    { rule_key: 'daily_active', total_amount: -3, type: 'EARN' },
  ])
  assert.equal(sum, 25)
})

test('checkin：空令牌 / 非法形状 → inactive，不发请求', async () => {
  let called = false
  const restore = stubFetch(async () => { called = true; return json({}) })
  try {
    const r1 = await modelscopeChannel.checkin({}, {})
    assert.equal(r1.outcome, 'inactive')
    const r2 = await modelscopeChannel.checkin({ token: 'sk-wrong' }, {})
    assert.equal(r2.outcome, 'inactive')
    assert.equal(called, false)
  } finally {
    restore()
  }
})

test('checkin：当天已有 daily_active 流水 → claimed', async () => {
  const today = modelscopeUtc8DateString()
  const restore = stubFetch(async (url) => {
    if (String(url).includes('/transactions')) {
      return json({
        total: 1,
        records: [{
          type: 'EARN', rule_key: 'daily_active', total_amount: 20,
          gmt_created: `${today} 01:00:00`,
        }],
      })
    }
    return json({})
  })
  try {
    const r = await modelscopeChannel.checkin({ token: KEY }, {})
    assert.equal(r.outcome, 'claimed')
    assert.equal(r.credit, 20)
  } finally {
    restore()
  }
})

test('checkin：签到前无流水、访问登录信息后新增 → claimed 差额', async () => {
  const today = modelscopeUtc8DateString()
  let phase = 0
  const restore = stubFetch(async (url) => {
    const u = String(url)
    if (u.includes('/transactions')) {
      if (phase === 0) return json({ total: 0, records: [] })
      return json({
        total: 1,
        records: [{ type: 'EARN', rule_key: 'aliyun_bindlogin', total_amount: 15, gmt_created: `${today} 02:00:00` }],
      })
    }
    if (u.includes('/users/login/info')) { phase = 1; return json({ success: true }) }
    return json({})
  })
  try {
    const r = await modelscopeChannel.checkin({ token: KEY }, {})
    assert.equal(r.outcome, 'claimed')
    assert.equal(r.credit, 15)
  } finally {
    restore()
  }
})

test('checkin：登录信息页请求失败 → failed 带原因', async () => {
  const restore = stubFetch(async (url) => {
    const u = String(url)
    if (u.includes('/transactions')) return json({ total: 0, records: [] })
    if (u.includes('/users/login/info')) return json({}, 500)
    return json({})
  })
  try {
    const r = await modelscopeChannel.checkin({ token: KEY }, {})
    assert.equal(r.outcome, 'failed')
    assert.ok(r.message.length > 0)
  } finally {
    restore()
  }
})

// ── 渠道契约 ────────────────────────────────────────────────────────────

test('modelscopeChannel：契约字段齐全（id/displayName/apiAuth/fallbackModels/方法）', () => {
  assert.equal(MODELSCOPE_CHANNEL_ID, 'modelscope')
  assert.equal(MODELSCOPE_DISPLAY_NAME, 'ModelScope (魔搭)')
  assert.equal(modelscopeChannel.id, 'modelscope')
  assert.equal(modelscopeChannel.apiAuth.keyField, 'token')
  assert.match(modelscopeChannel.apiAuth.placeholder, /ms-/)
  assert.equal(typeof modelscopeChannel.catalog, 'function')
  assert.equal(typeof modelscopeChannel.chat, 'function')
  assert.equal(typeof modelscopeChannel.usage, 'function')
  assert.equal(typeof modelscopeChannel.checkin, 'function')
  assert.equal(typeof modelscopeChannel.refresh, 'function')
  assert.equal(typeof modelscopeChannel.expired, 'function')
  assert.equal(modelscopeChannel.expired({}), true)
  assert.equal(modelscopeChannel.expired({ token: KEY }), false)
  assert.ok(modelscopeChannel.fallbackModels && typeof modelscopeChannel.fallbackModels === 'object')
})

test('modelscopeChannel.refresh：静态 Key 无续期，调用即抛错', async () => {
  await assert.rejects(() => modelscopeChannel.refresh(), /无法程序化续期/)
})
