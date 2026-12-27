// QuWork（quwork.cn）渠道测试 —— fetch 全部 mock，不发真实网络请求。
//
// 覆盖：localStorage 会话解析、凭据映射、模型目录（远端/兜底/过滤）、
// 积分 self 解析与三桶、usage（缺 token / 成功 / 401 换票重试 / 失败说明条）、
// chat（缺参 / 401 标记 / 原样透传 usage.credit / 工具 schema 规范化）、渠道契约。
// 没有真机成功对话：chat 用例只钉协议形状，credit 只验证「上游给了就带出」。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-hub-quwork-'))
process.env.DSH_HUB_SNAPSHOT_PATH = join(sandbox, 'snapshot.js')
process.env.DSH_HUB_SWITCH_PATH = join(sandbox, 'providers-hub.json')

const {
  quworkChannel,
  fallbackModels,
  parseQurworkChatSession,
  buildQurworkCredential,
  qurworkDisplayName,
  qurworkHeaders,
  parseQurworkModels,
  makeModels,
  resetQuworkCatalogCache,
  parseQurworkSelf,
  balanceBucketsOf,
  usage,
  QURWORK_CHAT_URL,
  QURWORK_MODELS_URL,
  QURWORK_SELF_URL,
  QURWORK_REFRESH_URL,
  QURWORK_FALLBACK_IDS,
  qurworkIsChatModel,
  qurworkSanitizeToolParameters,
  qurworkLlmTokenOf,
  qurworkHasLlmToken,
} = await import('../src/quwork.mjs')

test.after(() => rmSync(sandbox, { recursive: true, force: true }))

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** 替换全局 fetch，返回恢复函数（每个用例 try/finally 还原，互不串扰）。 */
function stubFetch(impl) {
  const original = globalThis.fetch
  globalThis.fetch = impl
  return () => { globalThis.fetch = original }
}

// ── 凭据解析 ────────────────────────────────────────────────────────────

test('parseQurworkChatSession：解析 session，空/坏输入返回 undefined', () => {
  const raw = JSON.stringify({
    session: {
      accessToken: 'AT-1',
      llmToken: 'sk-abc',
      expiresAt: 1234,
      user: { id: 7, username: 'bob', displayName: '鲍勃', phone: '13800008000' },
    },
  })
  const session = parseQurworkChatSession(raw)
  assert.equal(session.accessToken, 'AT-1')
  assert.equal(session.llmToken, 'sk-abc')
  assert.equal(session.expiresAt, 1234)
  assert.equal(session.user.id, 7)
  assert.equal(parseQurworkChatSession(''), undefined)
  assert.equal(parseQurworkChatSession('not json'), undefined)
  assert.equal(parseQurworkChatSession(JSON.stringify({ other: 1 })), undefined)
})

test('buildQurworkCredential：llmToken 空白 = 未激活返回 undefined，字段逐项映射', () => {
  assert.equal(buildQurworkCredential({ llmToken: '   ' }), undefined)
  assert.equal(buildQurworkCredential({}), undefined)
  const cred = buildQurworkCredential({
    llmToken: ' sk-abc ',
    accessToken: 'AT-1',
    expiresAt: 999,
    user: { id: 7, username: 'bob', displayName: '鲍勃', phone: '13800008000' },
  })
  assert.deepEqual(cred, {
    llm_token: 'sk-abc',
    access_token: 'AT-1',
    access_expires_at: 999,
    user_id: '7',
    username: 'bob',
    nickname: '鲍勃',
    phone: '13800008000',
  })
})

test('qurworkDisplayName：昵称 → 用户名 → 打码手机 → token 短哈希', () => {
  assert.equal(qurworkDisplayName({ nickname: 'nick' }), 'nick')
  assert.equal(qurworkDisplayName({ username: 'user' }), 'user')
  assert.equal(qurworkDisplayName({ phone: '13800008000' }), '138****8000')
  assert.match(qurworkDisplayName({ llm_token: 'sk-abc' }), /^QuWork-[0-9a-f]{8}$/)
})

test('qurworkHeaders：第二参是 Accept，Content-Type 恒 application/json', () => {
  const stream = qurworkHeaders('sk-x', 'text/event-stream')
  assert.equal(stream.Authorization, 'Bearer sk-x')
  assert.equal(stream['Content-Type'], 'application/json')
  assert.equal(stream.Accept, 'text/event-stream')
  assert.equal(qurworkHeaders('sk-y').Accept, 'application/json')
  assert.equal(qurworkHeaders('sk-y')['Content-Type'], 'application/json')
})

test('qurworkLlmTokenOf / hasLlmToken：认 llm_token 与 key 别名，trim 空白', () => {
  assert.equal(qurworkLlmTokenOf({ llm_token: ' sk-1 ' }), 'sk-1')
  assert.equal(qurworkLlmTokenOf({ key: 'sk-2' }), 'sk-2')
  assert.equal(qurworkHasLlmToken({}), false)
  assert.equal(qurworkHasLlmToken({ key: 'sk-3' }), true)
})

// ── 模型目录 ────────────────────────────────────────────────────────────

test('qurworkIsChatModel：过滤 image/video/audio/embedding 标签与非对话 id', () => {
  assert.equal(qurworkIsChatModel({ id: 'deepseek-flash' }), true)
  assert.equal(qurworkIsChatModel({ id: 'tts-1' }), false)
  assert.equal(qurworkIsChatModel({ id: 'x-image', ability_tags: ['image'] }), false)
  assert.equal(qurworkIsChatModel({ id: 'x', ability_tags: ['video'] }), false)
  assert.equal(qurworkIsChatModel({ id: '' }), false)
})

test('parseQurworkModels：过滤非对话、去重、远端优先、兜底补窗口、缺窗口跳过', () => {
  const out = parseQurworkModels({
    data: [
      { id: 'deepseek-flash' },                       // 兜底补 context/output/image/efforts
      { id: 'tts-1' },                                // 非对话 id → 过滤
      { id: 'deepseek-flash' },                       // 重复 → 跳过
      { id: 'mystery-model', name: 'M' },             // 无远端窗口、无兜底 → 跳过
      { id: 'remote-1', name: 'R', context_length: 32000, max_tokens: 4096,
        modalities: { input: ['text', 'image'] } },
    ],
  })
  assert.equal(out.length, 2)
  assert.equal(out[0].id, 'deepseek-flash')
  assert.equal(out[0].context, 1000000)
  assert.equal(out[0].image, true)
  assert.deepEqual(out[0].efforts, ['off', 'low', 'high', 'max'])
  assert.equal(out[1].id, 'remote-1')
  assert.equal(out[1].context, 32000)
  assert.equal(out[1].image, true)
  assert.deepEqual(parseQurworkModels({}), [])
})

test('makeModels / fallbackModels：key=id，variants 是对象，无 efforts 为空对象', () => {
  const models = makeModels([{ id: 'x', name: 'X', context: 1000, output: 100, image: true, efforts: ['low', 'high'] }])
  assert.deepEqual(models.x.variants, { low: { reasoning_effort: 'low' }, high: { reasoning_effort: 'high' } })
  assert.equal(models.x.defaultEffort, 'low')
  assert.equal(models.x.limit.context, 1000)
  assert.deepEqual(models.x.modalities.input, ['text', 'image'])
  assert.deepEqual(Object.keys(fallbackModels).sort(), [...QURWORK_FALLBACK_IDS].sort())
  assert.equal(Object.keys(fallbackModels).length, 13)
  assert.deepEqual(Object.keys(fallbackModels['deepseek-flash'].variants), ['off', 'low', 'high', 'max'])
  assert.deepEqual(fallbackModels['kimi-k2.7-code'].variants, {})
})

test('catalog：无 token 退兜底；远端只下发 id 时用兜底窗口；失败退兜底', async () => {
  resetQuworkCatalogCache()
  assert.equal(Object.keys(await quworkChannel.catalog({})).length, 13)

  resetQuworkCatalogCache()
  const restoreOk = stubFetch(async (url) => {
    assert.equal(url, QURWORK_MODELS_URL)
    return json({ data: [{ id: 'deepseek-flash' }, { id: 'tts-1' }] })
  })
  try {
    const models = await quworkChannel.catalog({ llm_token: 'sk-x' })
    assert.ok('deepseek-flash' in models)
    assert.equal('tts-1' in models, false)
    assert.equal(models['deepseek-flash'].limit.context, 1000000)
  } finally { restoreOk() }

  resetQuworkCatalogCache()
  const restoreFail = stubFetch(async () => json({}, 500))
  try {
    assert.equal(Object.keys(await quworkChannel.catalog({ llm_token: 'sk-y' })).length, 13)
  } finally { restoreFail() }
})

// ── 积分 ────────────────────────────────────────────────────────────────

test('parseQurworkSelf / balanceBucketsOf：三桶（订阅/永久/限时），数字字符串照认', () => {
  const self = parseQurworkSelf({
    data: {
      id: 7,
      display_name: 'Nick',
      phone: '13800008000',
      points_entitlement: {
        total_points: '100',
        limited_points: '20',
        permanent_points: '30',
        active_subscription: {
          plan_name: 'Pro', total_points: '50', used_points: '10',
          remaining_points: '40', expires_at: '2027-01-01T00:00:00Z',
        },
      },
    },
  })
  assert.equal(self.userId, '7')
  assert.equal(self.nickname, 'Nick')
  assert.equal(self.totalPoints, 100)
  assert.equal(self.subscription.remainingPoints, 40)
  const buckets = balanceBucketsOf(self)
  assert.equal(buckets.length, 3)
  assert.equal(buckets[0].label, 'QuWork Pro')
  assert.equal(buckets[0].remaining, 40)
  assert.equal(buckets[0].expireMs, Date.parse('2027-01-01T00:00:00Z'))
  assert.equal(buckets[1].label, '永久积分')
  assert.equal(buckets[2].label, '限时积分（到期未知）')
  assert.equal(buckets[2].expireMs, undefined)
  assert.deepEqual(balanceBucketsOf(undefined), [])
  assert.equal(parseQurworkSelf({}), undefined)
})

test('usage：缺 access_token 返回说明条，不发请求', async () => {
  let called = false
  const restore = stubFetch(async () => { called = true; return json({}) })
  try {
    const windows = await usage({ llm_token: 'sk-x' })
    assert.equal(called, false)
    assert.equal(windows.length, 1)
    assert.match(windows[0].display, /缺少网页登录态/)
  } finally { restore() }
})

test('usage：self 200 → expiryBandedWindows 窗口', async () => {
  const restore = stubFetch(async (url) => {
    assert.equal(url, QURWORK_SELF_URL)
    return json({ data: { points_entitlement: { permanent_points: 88 } } })
  })
  try {
    const windows = await usage({ access_token: 'AT-1' })
    assert.ok(Array.isArray(windows) && windows.length > 0)
    assert.equal(windows[0].used, 0)
    assert.equal(typeof windows[0].display, 'string')
  } finally { restore() }
})

test('usage：self 401 → refresh 换票后重试一次', async () => {
  let selfCalls = 0
  let refreshCalls = 0
  const tokens = []
  const restore = stubFetch(async (url) => {
    if (url === QURWORK_SELF_URL) {
      selfCalls++
      return selfCalls === 1
        ? json({ data: {} }, 401)
        : json({ data: { points_entitlement: { permanent_points: 66 } } })
    }
    if (url === QURWORK_REFRESH_URL) {
      refreshCalls++
      return json({ data: { token: 'AT-NEW', expire: 7200 } })
    }
    throw new Error(`unexpected ${url}`)
  })
  try {
    const windows = await usage({ access_token: 'AT-OLD' })
    assert.equal(refreshCalls, 1)
    assert.equal(selfCalls, 2)
    assert.ok(windows.length > 0)
  } finally { restore() }
})

test('usage：非 200 / 上游无积分字段都返回说明条，不抛', async () => {
  const restore = stubFetch(async () => json({}, 503))
  try {
    const windows = await usage({ access_token: 'AT-1' })
    assert.match(windows[0].display, /HTTP 503/)
  } finally { restore() }

  const restore2 = stubFetch(async () => json({ data: {} }))
  try {
    const windows = await usage({ access_token: 'AT-1' })
    assert.match(windows[0].display, /未返回积分字段/)
  } finally { restore2() }
})

// ── chat ────────────────────────────────────────────────────────────────

test('chat：缺 llm_token 401、缺 model 400，都不发请求', async () => {
  let called = false
  const restore = stubFetch(async () => { called = true; return json({}) })
  try {
    const noToken = await quworkChannel.chat({ key: '' }, { body: { model: 'deepseek-flash' } })
    assert.equal(noToken.status, 401)
    const noModel = await quworkChannel.chat({ llm_token: 'sk-x' }, { body: {} })
    assert.equal(noModel.status, 400)
    assert.equal(called, false)
  } finally { restore() }
})

test('chat：401/403 标记 x-magpie-sign-in=expired', async () => {
  const restore = stubFetch(async () => json({ error: 'bad' }, 403))
  try {
    const res = await quworkChannel.chat({ llm_token: 'sk-x' }, { body: { model: 'deepseek-flash' } })
    assert.equal(res.status, 403)
    assert.equal(res.headers.get('x-magpie-sign-in'), 'expired')
  } finally { restore() }
})

test('chat：原样透传上游 body（含 usage.credit），header 第二参按 stream 走 Accept', async () => {
  let seen
  const restore = stubFetch(async (url, opts) => {
    seen = { url, opts }
    return json({ id: 'c1', object: 'chat.completion', usage: { credit: 7 } })
  })
  try {
    const res = await quworkChannel.chat({ llm_token: 'sk-x' }, {
      body: {
        model: 'deepseek-flash',
        stream: false,
        tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object', properties: {} } } }],
      },
    })
    const text = await res.text()
    assert.match(text, /"credit":7/)
    assert.equal(seen.url, QURWORK_CHAT_URL)
    assert.equal(seen.opts.headers.Authorization, 'Bearer sk-x')
    assert.equal(seen.opts.headers['Content-Type'], 'application/json')
    assert.equal(seen.opts.headers.Accept, 'application/json')
    const sent = JSON.parse(seen.opts.body)
    assert.equal(sent.model, 'deepseek-flash')
    assert.equal(sent.stream, false)
    assert.ok(Array.isArray(sent.tools))

    // 流式只改 Accept，不动 Content-Type
    await quworkChannel.chat({ llm_token: 'sk-x' }, { body: { model: 'deepseek-flash' } })
    assert.equal(seen.opts.headers.Accept, 'text/event-stream')
    assert.equal(seen.opts.headers['Content-Type'], 'application/json')
  } finally { restore() }
})

test('chat：工具 schema 规范化交给 qiniu 共用实现，不改其它字段', () => {
  const body = {
    model: 'deepseek-flash',
    tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object', additionalProperties: false, properties: { x: { type: 'string' } } } } }],
  }
  const out = qurworkSanitizeToolParameters(body)
  assert.equal(out.model, 'deepseek-flash')
  assert.equal(out.tools.length, 1)
  assert.equal(qurworkSanitizeToolParameters({ model: 'x' }).tools, undefined)
})

// ── 渠道契约 ────────────────────────────────────────────────────────────

test('quworkChannel：契约完整、checkin 恒 inactive、refresh/expired 不假装续期', async () => {
  assert.equal(quworkChannel.id, 'quwork')
  assert.equal(quworkChannel.displayName, 'QuWork')
  assert.equal(typeof quworkChannel.beginLogin, 'function')
  assert.equal(quworkChannel.login, quworkChannel.beginLogin)
  for (const key of ['refresh', 'expired', 'catalog', 'chat', 'usage']) {
    assert.equal(typeof quworkChannel[key], 'function', `缺 ${key}`)
  }
  assert.deepEqual(quworkChannel.checkin(), { outcome: 'inactive' })
  assert.equal(await quworkChannel.expired({}), true)
  assert.equal(await quworkChannel.expired({ llm_token: 'sk-x' }), false)
  await assert.rejects(() => quworkChannel.refresh({}), /模型令牌不可用/)
  const cred = { llm_token: 'sk-x' }
  assert.equal(await quworkChannel.refresh(cred), cred)
})
