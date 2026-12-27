// 豆包（Doubao）渠道测试 —— fetch 全部 mock，零真实网络请求。
//
// 覆盖：cookie 归一（三形态+超长拒收）、设备身份确定性、签到 query、额度 bucket→分档、
// 签到结果映射（claimed/已签/无活动/过期/无 cookie/签名异常）、真 SDK 沙箱签出非空
// a_bogus、chat 非流式与流式（三行帧 fixture / 思考父块 / 流内错误 / 401 / 非 2xx）、
// 工具围栏解析、目录远端解析与兜底、渠道契约。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-hub-doubao-'))
process.env.DSH_HUB_SNAPSHOT_PATH = join(sandbox, 'snapshot.js')
process.env.DSH_HUB_SWITCH_PATH = join(sandbox, 'providers-hub.json')

const {
  doubaoChannel,
  fallbackModels,
  normalizePastedCookie,
  sessionIdFromCookie,
  doubaoDerivedDeviceIdentity,
  doubaoDeviceIdentityOf,
  doubaoCheckinQuery,
  doubaoQuery,
  parseDoubaoFrames,
  doubaoStreamErrorOf,
  doubaoBareErrorOf,
  doubaoRemoteModels,
  doubaoModelEntry,
  doubaoBalanceBuckets,
  parseDoubaoAmount,
  mapDoubaoCheckinWire,
  signDoubaoBogus,
  resetDoubaoBdmsSigner,
  resetDoubaoCatalogCache,
  buildDoubaoPrompt,
} = await import('../src/doubao.mjs')

const { parseDoubaoToolReply, buildDoubaoToolContract } = await import('../src/doubao-tools.mjs')

test.after(() => rmSync(sandbox, { recursive: true, force: true }))

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function stubFetch(impl) {
  const original = globalThis.fetch
  globalThis.fetch = impl
  return () => { globalThis.fetch = original }
}

// ── cookie 归一 ──────────────────────────────────────────────────────────

test('normalizePastedCookie：裸串 / Cookie: 前缀 / cURL 三形态都能抽；超 8KB 返回空串', () => {
  assert.equal(normalizePastedCookie('sessionid=abc; ttwid=xyz'), 'sessionid=abc; ttwid=xyz')
  assert.equal(normalizePastedCookie('Cookie: sessionid=abc; ttwid=xyz'), 'sessionid=abc; ttwid=xyz')
  const curl = "curl 'https://www.doubao.com/chat/' -H 'cookie: sessionid=abc; ttwid=xyz' -H 'user-agent: x'"
  assert.equal(normalizePastedCookie(curl), 'sessionid=abc; ttwid=xyz')
  assert.equal(normalizePastedCookie(''), '')
  assert.equal(normalizePastedCookie('x'.repeat(9000)), '')
  assert.equal(sessionIdFromCookie('a=1; sessionid=abc; b=2'), 'abc')
  assert.equal(sessionIdFromCookie('a=1'), undefined)
})

// ── 设备身份 ────────────────────────────────────────────────────────────

test('doubaoDerivedDeviceIdentity：同账号稳定、不同账号不同、19 位数字', () => {
  const a1 = doubaoDerivedDeviceIdentity('sess-A')
  const a2 = doubaoDerivedDeviceIdentity('sess-A')
  const b = doubaoDerivedDeviceIdentity('sess-B')
  assert.deepEqual(a1, a2)
  assert.notEqual(a1.deviceId, b.deviceId)
  assert.match(a1.deviceId, /^\d{19}$/)
  assert.match(a1.webId, /^\d{19}$/)
  const viaCookie = doubaoDeviceIdentityOf({ cookie: 'sessionid=sess-A; x=1' })
  assert.equal(viaCookie.deviceId, a1.deviceId)
})

test('doubaoCheckinQuery / doubaoQuery：关键字段齐全（aid 不同）', () => {
  const cred = { cookie: 'sessionid=abc' }
  const checkin = doubaoCheckinQuery(cred)
  assert.match(checkin, /aid=497858/)
  assert.match(checkin, /device_id=\d{19}/)
  assert.match(checkin, /use-olympus-account=1/)
  const chat = doubaoQuery(cred)
  assert.match(chat, /aid=582478/)
  assert.match(chat, /fp=verify_\d{19}/)
  assert.match(chat, /client_platform=pc_client/)
})

// ── 帧解析 ──────────────────────────────────────────────────────────────

test('parseDoubaoFrames：三行帧切分（event: 与多行 data: 拼接）', () => {
  const raw = 'id: 1\nevent: STREAM_CHUNK\ndata: {"a":1}\n\nevent: CHUNK_DELTA\ndata: {"b":2}\n\n'
  const frames = parseDoubaoFrames(raw)
  assert.equal(frames.length, 2)
  assert.equal(frames[0].event, 'STREAM_CHUNK')
  assert.equal(frames[0].data, '{"a":1}')
  assert.equal(frames[1].event, 'CHUNK_DELTA')
})

test('doubaoStreamErrorOf：认 code/message 与 error_code/error_msg', () => {
  assert.equal(doubaoStreamErrorOf('{"code":0}'), undefined)
  assert.deepEqual(doubaoStreamErrorOf('{"code":718013001,"message":"会话失效"}'), { code: 718013001, message: '会话失效' })
  assert.deepEqual(doubaoStreamErrorOf('{"error_code":500,"error_msg":"崩了"}'), { code: 500, message: '崩了' })
})

// ── 额度 ────────────────────────────────────────────────────────────────

test('parseDoubaoAmount：千分位 / "<1" / 数字', () => {
  assert.equal(parseDoubaoAmount('4,003'), 4003)
  assert.equal(parseDoubaoAmount('<1'), 1)
  assert.equal(parseDoubaoAmount('0'), 0)
  assert.equal(parseDoubaoAmount(4003), 4003)
  assert.ok(Number.isNaN(parseDoubaoAmount('abc')))
})

test('doubaoBalanceBuckets：window_limits 分类聚合 + end_time', () => {
  const now = Date.now()
  const payload = {
    data: {
      window_limit_section: {
        window_limit_groups: [
          { feature_group: 'sub', feature_group_name: '套餐', window_limits: [{ total_amount: '2,142', used_amount: '42', end_time: now + 3 * 86400000 }] },
        ],
      },
      incentive_quota_section: {
        window_limit_groups: [
          { feature_group: 'activity', feature_group_name: '赠送', window_limits: [{ total_amount: '1,861', used_amount: '0', end_time: now + 100 * 86400000 }] },
        ],
      },
    },
  }
  const buckets = doubaoBalanceBuckets(payload)
  assert.equal(buckets.length, 2)
  const membership = buckets.find((b) => b.label === '套餐')
  assert.equal(membership.remaining, 2100)
  assert.equal(membership.poolTotal, 2142)
})

test('usage：走 expiryBandedWindows 分档（临期/长期），失败返回说明条不抛', async () => {
  const now = Date.now()
  const restore = stubFetch(() => json({
    code: 0,
    data: {
      window_limit_section: {
        window_limit_groups: [
          { feature_group: 'sub', feature_group_name: '套餐', window_limits: [{ total_amount: '1000', used_amount: '200', end_time: now + 2 * 86400000 }] },
          { feature_group: 'gift', feature_group_name: '赠送', window_limits: [{ total_amount: '500', used_amount: '0', end_time: now + 60 * 86400000 }] },
        ],
      },
    },
  }))
  try {
    const windows = await doubaoChannel.usage({ cookie: 'sessionid=abc' })
    assert.ok(windows.some((w) => /临期·\d+天/.test(w.name)))
    assert.ok(windows.some((w) => /长期/.test(w.name)))
  } finally { restore() }

  const noCookie = await doubaoChannel.usage({})
  assert.equal(noCookie[0].used, 0)
  assert.match(noCookie[0].display, /未登录/)

  const restore2 = stubFetch(() => json({ code: 710012001, message: '登录已过期' }))
  try {
    const expired = await doubaoChannel.usage({ cookie: 'sessionid=abc' })
    assert.match(expired[0].display, /710012001/)
  } finally { restore2() }
})

// ── 签到结果映射 ────────────────────────────────────────────────────────

test('mapDoubaoCheckinWire：claimed / 已签 claimed / 无活动 inactive / 过期 failed', () => {
  assert.deepEqual(
    mapDoubaoCheckinWire({ code: 0, data: { checked_in: true, reward_amount: 50, continuous_days: 3 } }, 200),
    { outcome: 'claimed', credit: 50, message: '签到成功 +50（连续 3 天）' },
  )
  const already = mapDoubaoCheckinWire({ code: 0, data: { idempotent: true, checked_in: false, reward_amount: 20 } }, 200)
  assert.equal(already.outcome, 'claimed')
  assert.equal(already.credit, 20)
  assert.equal(mapDoubaoCheckinWire({ code: 710010702 }, 200).outcome, 'inactive')
  assert.equal(mapDoubaoCheckinWire({ code: 710012001, msg: '登录已过期' }, 200).outcome, 'failed')
  assert.equal(mapDoubaoCheckinWire(undefined, 500).outcome, 'failed')
})

test('checkin：无 cookie → inactive（不发请求）', async () => {
  const restore = stubFetch(() => { throw new Error('不该发请求') })
  try {
    const out = await doubaoChannel.checkin({})
    assert.equal(out.outcome, 'inactive')
  } finally { restore() }
})

test('checkin：真 SDK 沙箱签出非空 a_bogus，两段请求（get→checkin）映射 claimed', async () => {
  resetDoubaoBdmsSigner()
  const bogus = await signDoubaoBogus()
  assert.equal(typeof bogus, 'string')
  assert.ok(bogus.length > 0)

  const calls = []
  const restore = stubFetch((url) => {
    calls.push(url)
    if (url.includes('/landing/get')) return json({ code: 0, data: {} })
    return json({ code: 0, data: { checked_in: true, reward_amount: 30, continuous_days: 2 } })
  })
  try {
    const out = await doubaoChannel.checkin({ cookie: 'sessionid=abc; ttwid=xyz' })
    assert.equal(out.outcome, 'claimed')
    assert.equal(out.credit, 30)
    assert.equal(calls.length, 2)
    assert.match(calls[1], /a_bogus=/)
  } finally { restore() }
})

// ── chat ────────────────────────────────────────────────────────────────

function frame(event, obj) {
  return `id: x\nevent: ${event}\ndata: ${JSON.stringify(obj)}\n\n`
}

test('chat 非流式：抽正文与 10040 思考父块，返回 chat.completion', async () => {
  resetDoubaoCatalogCache()
  const raw = [
    frame('STREAM_CHUNK', { patch_op: [{ patch_object: '100', patch_value: { content: [{ block_type: 10040, block_id: 'th1' }] } }] }),
    frame('STREAM_CHUNK', { patch_op: [{ patch_object: '100', patch_value: { content: [{ block_type: 10000, block_id: 'c1', parent_id: 'th1', content: { text_block: { text: '思考中' } } }] } }] }),
    frame('STREAM_CHUNK', { patch_op: [{ patch_object: '100', patch_value: { content: [{ block_type: 10000, block_id: 'b1', parent_id: '', content: { text_block: { text: '你好世界' } } }] } }] }),
    frame('SSE_ACK', { ack_client_meta: { conversation_id: '1' } }),
  ].join('')
  const restore = stubFetch(() => new Response(raw, { status: 200 }))
  try {
    const res = await doubaoChannel.chat({ cookie: 'sessionid=abc' }, { body: { model: '0', stream: false, messages: [{ role: 'user', content: '你好' }] } })
    assert.equal(res.status, 200)
    const data = await res.json()
    assert.equal(data.object, 'chat.completion')
    assert.equal(data.choices[0].message.content, '你好世界')
    assert.equal(data.choices[0].message.reasoning_content, '思考中')
  } finally { restore() }
})

test('chat 流式：返回标准 OpenAI SSE，含 [DONE]', async () => {
  const raw = frame('STREAM_CHUNK', { patch_op: [{ patch_object: '100', patch_value: { content: [{ block_type: 10000, block_id: 'b1', content: { text_block: { text: '流式正文' } } }] } }] })
  const restore = stubFetch(() => new Response(raw, { status: 200 }))
  try {
    const res = await doubaoChannel.chat({ cookie: 'sessionid=abc' }, { body: { model: '0', messages: [{ role: 'user', content: 'hi' }] } })
    const text = await res.text()
    assert.match(text, /data: \{.*\}/)
    assert.match(text, /data: \[DONE\]/)
    assert.match(text, /流式正文/)
  } finally { restore() }
})

test('chat 流内 error_code → 错误 Response；401 → x-magpie-sign-in；非 2xx 带 msg', async () => {
  const errRaw = frame('STREAM_CHUNK', { error_code: 718013001, error_msg: '会话失效' })
  let restore = stubFetch(() => new Response(errRaw, { status: 200 }))
  try {
    const res = await doubaoChannel.chat({ cookie: 'sessionid=abc' }, { body: { model: '0', messages: [{ role: 'user', content: 'hi' }] } })
    assert.equal(res.status, 502)
    const body = await res.json()
    assert.match(body.error.message, /718013001/)
  } finally { restore() }

  restore = stubFetch(() => new Response('', { status: 401 }))
  try {
    const res = await doubaoChannel.chat({ cookie: 'sessionid=abc' }, { body: { model: '0', messages: [{ role: 'user', content: 'hi' }] } })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get('x-magpie-sign-in'), 'expired')
  } finally { restore() }

  restore = stubFetch(() => json({ msg: '当前对话人数过多' }, 500))
  try {
    const res = await doubaoChannel.chat({ cookie: 'sessionid=abc' }, { body: { model: '0', messages: [{ role: 'user', content: 'hi' }] } })
    assert.equal(res.status, 502)
    const body = await res.json()
    assert.match(body.error.message, /当前对话人数过多/)
  } finally { restore() }
})

test('doubaoBareErrorOf：只认裸 JSON 业务错误，不误判正常帧与 code 0', () => {
  assert.deepEqual(
    doubaoBareErrorOf('{"code":710012023,"msg":"系统错误","error":{"code":710012023,"message":"bad"}}'),
    { code: 710012023, message: '系统错误' },
  )
  assert.deepEqual(
    doubaoBareErrorOf('{"data":null,"code":710010202,"msg":"系统错误","message":"common invalid param"}'),
    { code: 710010202, message: 'common invalid param' },
  )
  assert.equal(doubaoBareErrorOf('{"code":0,"data":{"ok":true}}'), undefined)
  assert.equal(doubaoBareErrorOf(frame('STREAM_CHUNK', { patch_op: [] })), undefined)
  assert.equal(doubaoBareErrorOf(''), undefined)
  assert.equal(doubaoBareErrorOf('not json'), undefined)
})

test('chat：200 裸 JSON 业务错误 → 不再返回空回答（过期 401 / 其它 502 带上游码）', async () => {
  let restore = stubFetch(() => json({ data: null, code: 710012001, msg: '系统错误', message: '登录已过期，请重新登录' }))
  try {
    const res = await doubaoChannel.chat({ cookie: 'sessionid=abc' }, { body: { model: '0', messages: [{ role: 'user', content: 'hi' }] } })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get('x-magpie-sign-in'), 'expired')
    assert.match((await res.json()).error.message, /登录已过期/)
  } finally { restore() }

  restore = stubFetch(() => json({ code: 710012023, msg: '系统错误', error: { code: 710012023, message: 'x' } }))
  try {
    const res = await doubaoChannel.chat({ cookie: 'sessionid=abc' }, { body: { model: '0', messages: [{ role: 'user', content: 'hi' }] } })
    assert.equal(res.status, 502)
    const body = await res.json()
    assert.match(body.error.message, /710012023/)
    assert.match(body.error.message, /系统错误/)
  } finally { restore() }
})

test('chat：缺 cookie 401、缺 model 400', async () => {
  const r1 = await doubaoChannel.chat({}, { body: { model: '0' } })
  assert.equal(r1.status, 401)
  const r2 = await doubaoChannel.chat({ cookie: 'sessionid=abc' }, { body: {} })
  assert.equal(r2.status, 400)
})

// ── 工具 ────────────────────────────────────────────────────────────────

test('工具契约与围栏解析 → OpenAI tool_calls；未声明工具拒收；未闭合清理', () => {
  const tools = [{ type: 'function', function: { name: 'write_file', description: '写文件', parameters: { type: 'object' } } }]
  const contract = buildDoubaoToolContract(tools)
  assert.match(contract, /write_file/)

  const parsed = parseDoubaoToolReply('开始\n```doubao-tool\n{"name":"write_file","arguments":{"path":"a.txt"}}\n```\n完成', tools)
  assert.equal(parsed.calls.length, 1)
  assert.equal(parsed.calls[0].type, 'function')
  assert.equal(parsed.calls[0].function.name, 'write_file')
  assert.deepEqual(JSON.parse(parsed.calls[0].function.arguments), { path: 'a.txt' })
  assert.ok(!parsed.text.includes('doubao-tool'))

  const rejected = parseDoubaoToolReply('```doubao-tool\n{"name":"rm_rf","arguments":{}}\n```', tools)
  assert.equal(rejected.calls.length, 0)
  assert.equal(rejected.rejectedCalls, true)

  const unclosed = parseDoubaoToolReply('说明\n```doubao-tool\n{"name":"write_file","arguments":{}}', tools)
  assert.equal(unclosed.rejectedCalls, true)
})

test('buildDoubaoPrompt：system/user/assistant/tool_calls/tool 全序列化', () => {
  const prompt = buildDoubaoPrompt([
    { role: 'system', content: '系统指令' },
    { role: 'user', content: '问题' },
    { role: 'assistant', content: '我先调用', tool_calls: [{ id: 'c1', function: { name: 'write_file', arguments: '{"path":"a"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: '写入成功' },
  ], [])
  assert.match(prompt, /系统指令/)
  assert.match(prompt, /user: 问题/)
  assert.match(prompt, /tool call.*write_file/)
  assert.match(prompt, /tool result.*write_file.*写入成功/)
})

// ── 目录 ────────────────────────────────────────────────────────────────

test('doubaoRemoteModels：嵌套树解析、默认模式、倍率标签归一、远端窗口', () => {
  const payload = {
    entry_list: [
      { model_item_key: '5', name: '豆包 2.1 Pro', default_mode: 3, model_extra_params: { total_window_size: 262144 }, tag_list: ['0.65x'], reasoning_effort_config: { option_list: [{ level: 4, name: '中' }, { level: 5, name: '高' }] }, show_reasoning_effort: true },
    ],
  }
  const models = doubaoRemoteModels(payload)
  assert.equal(models.length, 1)
  assert.equal(models[0].key, '5')
  assert.equal(models[0].modeId, '3')
  assert.equal(models[0].contextWindow, 262144)
  const entry = doubaoModelEntry(models[0])
  assert.match(entry.name, /x0\.65/)
  assert.equal(entry.limit.context, 262144)
  assert.deepEqual(entry.modalities.input, ['text'])
  assert.equal(entry.tool_call, true)
  assert.deepEqual(Object.keys(entry.variants).sort(), ['4', '5'])
})

test('catalog：远端失败回落 15 条兜底', async () => {
  resetDoubaoCatalogCache()
  const restore = stubFetch(() => { throw new Error('断网') })
  try {
    const models = await doubaoChannel.catalog({ cookie: 'sessionid=abc' })
    assert.equal(Object.keys(models).length, Object.keys(fallbackModels).length)
  } finally { restore() }
  const noCookie = await doubaoChannel.catalog({})
  assert.equal(Object.keys(noCookie).length, 15)
})

// ── 渠道契约 ────────────────────────────────────────────────────────────

test('doubaoChannel 契约字段齐全', () => {
  assert.equal(doubaoChannel.id, 'doubao')
  assert.equal(doubaoChannel.apiAuth.keyField, 'cookie')
  for (const fn of ['catalog', 'chat', 'usage', 'checkin', 'refresh', 'expired']) {
    assert.equal(typeof doubaoChannel[fn], 'function', `${fn} 缺失`)
  }
  assert.equal(doubaoChannel.expired({ cookie: 'sid=1' }), true)
  assert.equal(doubaoChannel.expired({ cookie: 'sessionid=1' }), false)
})
