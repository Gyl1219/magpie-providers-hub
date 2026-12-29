// Loomy 渠道测试（全部 stub 上游；127.0.0.1 本地登录服务器直通）。
// 覆盖：HMAC 签名锁、信封解析、短信三步、微信 uuid/长轮询状态机、绑定两分支、
// 双头认证 chat、两池余额、过期判据。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-hub-loomy-'))
process.env.DSH_HUB_SNAPSHOT_PATH = join(sandbox, 'snapshot.js')

const {
  loomyChannel,
  loomyAuthHeaders,
  buildLoomyWechatAuthUrl,
  extractLoomyWechatUuid,
  buildLoomyWechatQrImageUrl,
  pollLoomyWechatOnce,
  LOOMY_WECHAT_POLL_STATUS,
  retryRateLimited,
  withFirstTokenTimeout,
  ACCESS_KEY_ID,
  ACCESS_KEY_SECRET,
} = await import('../src/loomy.mjs')

test.after(() => {
  rmSync(sandbox, { recursive: true, force: true })
})

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
})

const stubFetch = (routes) => {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url
    // 本地登录服务器直通（测试要真打它）
    if (url.includes('127.0.0.1')) return original(input, init)
    calls.push({ url, method: init?.method ?? 'GET', headers: init?.headers ?? {}, body: init?.body })
    for (const route of routes) if (url.includes(route.match)) return route.respond({ url, calls, init })
    throw new Error('未 stub 的请求：' + url)
  }
  return { calls, restore: () => { globalThis.fetch = original } }
}

// ── HMAC 签名（9 段拼串锁死）────────────────────────────────────────────

test('HMAC 签名：9 段拼串 + account 前缀 + Content-MD5', () => {
  const h = loomyAuthHeaders({
    path: '/login/phone/sendMsgCode',
    body: '{"fixed":"body"}',
    date: 'Mon, 02 Nov 2026 00:00:00 GMT',
    nonce: 'nonce-abc',
  })
  // 串 = POST \n /login/phone/sendMsgCode \n (空query) \n MD5(body) \n application/json \n date \n nonce \n \n \n
  const md5 = createHash('md5').update('{"fixed":"body"}', 'utf8').digest('base64')
  const stringToSign = [
    'POST', '/login/phone/sendMsgCode', '', md5, 'application/json',
    'Mon, 02 Nov 2026 00:00:00 GMT', 'nonce-abc', '', '',
  ].join('\n')
  const expect = createHmac('sha1', ACCESS_KEY_SECRET).update(stringToSign, 'utf8').digest('base64')
  assert.equal(h.Authorization, `account ${ACCESS_KEY_ID}:${expect}`)
  assert.equal(h['Content-MD5'], md5)
  assert.equal(h.Nonce, 'nonce-abc')
})

// ── 信封解析 ────────────────────────────────────────────────────────────

test('信封：000000=OK；100002=登录失效；其余=业务错误', async () => {
  const stub = stubFetch([
    { match: '/points/records', respond: () => json({ code: '100002', desc: 'token 无效' }) },
  ])
  try {
    const rows = await loomyChannel.usage({ access_token: 'AT' })
    assert.match(rows[0].display, /登录会话已失效/)
  } finally { stub.restore() }
})

// ── 微信：uuid / 二维码 / 长轮询状态机 ──────────────────────────────────

test('微信授权 URL：appid 与官方 redirect 写死（域名白名单）', () => {
  const url = buildLoomyWechatAuthUrl('state-1')
  assert.ok(url.includes('appid=wx18d60be432287cf8'))
  assert.ok(url.includes('redirect_uri=' + encodeURIComponent('https://loomy.xunfei.cn/oauth/wechat/callback')))
  assert.ok(url.includes('scope=snsapi_login'))
})

test('uuid 提取：二维码图与长轮询两个来源都认', () => {
  assert.equal(extractLoomyWechatUuid('<img src="/connect/qrcode/ABC123">'), 'ABC123')
  assert.equal(extractLoomyWechatUuid("l/qrconnect?uuid=XYZ789&last=404"), 'XYZ789')
  assert.equal(extractLoomyWechatUuid('没有 uuid'), undefined)
})

test('二维码图片 URL：uuid 原样拼接', () => {
  assert.equal(buildLoomyWechatQrImageUrl('ABC'), 'https://open.weixin.qq.com/connect/qrcode/ABC')
})

test('长轮询状态机：405+code=confirmed；404=已扫；403=取消；402=过期；408=等待', async () => {
  const caseOf = async (body) => {
    const stub = stubFetch([{ match: 'long.open.weixin.qq.com', respond: () => new Response(body) }])
    try { return await pollLoomyWechatOnce('UUID', '') } finally { stub.restore() }
  }
  const ok = await caseOf("window.wx_errcode=405;window.wx_code='CODE1';")
  assert.deepEqual(ok, { status: LOOMY_WECHAT_POLL_STATUS.confirmed, code: 'CODE1', errcode: '405' })
  const noCode = await caseOf('window.wx_errcode=405;window.wx_code=\'\';')
  assert.equal(noCode.status, LOOMY_WECHAT_POLL_STATUS.scanned, '405 无 code 保守判已扫')
  assert.equal((await caseOf('window.wx_errcode=404;')).status, LOOMY_WECHAT_POLL_STATUS.scanned)
  assert.equal((await caseOf('window.wx_errcode=403;')).status, LOOMY_WECHAT_POLL_STATUS.cancelled)
  assert.equal((await caseOf('window.wx_errcode=402;')).status, LOOMY_WECHAT_POLL_STATUS.expired)
  assert.equal((await caseOf('window.wx_errcode=408;')).status, LOOMY_WECHAT_POLL_STATUS.waiting)
})

// ── 登录：双路本地页 ────────────────────────────────────────────────────

test('beginLogin：本地页同时渲染微信二维码与短信表单', async () => {
  const stub = stubFetch([
    { match: 'open.weixin.qq.com/connect/qrconnect', respond: () => new Response('<img src="/connect/qrcode/QRUUID">') },
    { match: 'open.weixin.qq.com/connect/qrcode', respond: () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/jpeg' } }) },
  ])
  try {
    const started = await loomyChannel.beginLogin()
    assert.match(started.url, /^http:\/\/127\.0\.0\.1:\d+\/login$/)
    const page = await (await fetch(started.url)).text()
    assert.match(page, /data:image\/jpeg;base64,/, '二维码内联')
    assert.match(page, /微信扫码/, '微信区块在')
    assert.match(page, /短信验证码/, '短信区块在')
    // ⚠️ 不 await started.result：它会等满 10 分钟登录超时（server/timer 已 unref，
    //   用例结束即过，页面内容断言就是本用例的全部目的）
    started.close?.()
  } finally { stub.restore() }
})

test('微信扫码：bind=1（已绑手机号）→ skip 直接换 session', async () => {
  const stub = stubFetch([
    { match: 'open.weixin.qq.com/connect/qrconnect', respond: () => new Response('<img src="/connect/qrcode/QRUUID">') },
    { match: 'open.weixin.qq.com/connect/qrcode', respond: () => new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/jpeg' } }) },
    { match: 'long.open.weixin.qq.com', respond: () => new Response("window.wx_errcode=405;window.wx_code='WCODE1';") },
    { match: '/login/thirdAccount/bind/auth', respond: () => json({ code: '000000', data: { rcode: 'RC1', bind: 1, nickname: '哄哄' } }) },
    { match: '/login/thirdAccount/bind/skip', respond: () => json({ code: '000000', data: { session: 'SESS1', userid: 'U1' } }) },
    { match: '/points/records', respond: () => json({ code: '000000', data: { balance: 100, dailyBalance: 5000 } }) },
  ])
  try {
    const started = await loomyChannel.beginLogin()
    // 触发一次 poll：confirmed → bind/auth → skip → settle
    await fetch(started.url.replace('/login', '/wechat/poll'))
    const credential = await started.result
    assert.equal(credential.access_token, 'SESS1')
    assert.equal(credential.userid, 'U1')
    assert.equal(credential.nickname, '哄哄')
    assert.ok(Number(credential.expires_at) > Date.now(), '14 天会话带上 expires')
    started.close?.()
  } finally { stub.restore() }
})

test('微信扫码：bind=0（未绑手机号）→ 页面走绑定表单完成登录', async () => {
  const stub = stubFetch([
    { match: 'open.weixin.qq.com/connect/qrconnect', respond: () => new Response('<img src="/connect/qrcode/QRUUID">') },
    { match: 'open.weixin.qq.com/connect/qrcode', respond: () => new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/jpeg' } }) },
    { match: 'long.open.weixin.qq.com', respond: () => new Response("window.wx_errcode=405;window.wx_code='WCODE2';") },
    { match: '/login/thirdAccount/bind/auth', respond: () => json({ code: '000000', data: { rcode: 'RC2', bind: 0 } }) },
    { match: '/login/thirdAccount/bind/sendMsg', respond: () => json({ code: '000000', data: { msgid: 'MSG9' } }) },
    { match: '/login/thirdAccount/bind/checkCode', respond: () => json({ code: '000000', data: { session: 'SESS2', userid: 'U2', phone: '138****0000' } }) },
    { match: '/points/records', respond: () => json({ code: '000000', data: { balance: 100, dailyBalance: 5000 } }) },
  ])
  try {
    const started = await loomyChannel.beginLogin()
    const pollRes = await (await fetch(started.url.replace('/login', '/wechat/poll'))).json()
    assert.equal(pollRes.status, 'need_phone', '未绑手机号 → 页面显示绑定表单')
    const send = await (await fetch(started.url.replace('/login', '/wechat/complete'), {
      method: 'POST', headers: { 'content-type': 'application/json', origin: new URL(started.url).origin },
      body: JSON.stringify({ action: 'send_sms', phone: '13800000000' }),
    })).json()
    assert.equal(send.ok, true)
    const done = await (await fetch(started.url.replace('/login', '/wechat/complete'), {
      method: 'POST', headers: { 'content-type': 'application/json', origin: new URL(started.url).origin },
      body: JSON.stringify({ action: 'verify_sms', phone: '13800000000', code: '123456' }),
    })).json()
    assert.equal(done.ok, true)
    const credential = await started.result
    assert.equal(credential.access_token, 'SESS2')
    assert.equal(credential.phone, '138****0000', '服务端返回的脱敏手机号优先')
    started.close?.()
  } finally { stub.restore() }
})

test('短信登录：三步流走本地页（send → msgid → login → settle）', async () => {
  const stub = stubFetch([
    { match: 'open.weixin.qq.com/connect/qrconnect', respond: () => new Response('<img src="/connect/qrcode/QRUUID">') },
    { match: 'open.weixin.qq.com/connect/qrcode', respond: () => new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/jpeg' } }) },
    { match: '/login/phone/sendMsgCode', respond: () => json({ code: '000000', data: { msgid: 'MSG1' } }) },
    { match: '/login/phone/checkCode', respond: () => json({ code: '000000', data: { session: 'SESS3', userid: 'U3' } }) },
    { match: '/points/records', respond: () => json({ code: '000000', data: { balance: 100, dailyBalance: 5000 } }) },
  ])
  try {
    const started = await loomyChannel.beginLogin()
    const send = await (await fetch(started.url.replace('/login', '/sms/send'), {
      method: 'POST', headers: { 'content-type': 'application/json', origin: new URL(started.url).origin },
      body: JSON.stringify({ mobile: '13900000000' }),
    })).json()
    assert.equal(send.msgid, 'MSG1')
    await fetch(started.url.replace('/login', '/sms/login'), {
      method: 'POST', headers: { 'content-type': 'application/json', origin: new URL(started.url).origin },
      body: JSON.stringify({ mobile: '13900000000', code: '654321', msgid: send.msgid }),
    })
    const credential = await started.result
    assert.equal(credential.access_token, 'SESS3')
    assert.equal(credential.phone, '13900000000')
    started.close?.()
  } finally { stub.restore() }
})

// ── chat（双头认证 + 业务码）────────────────────────────────────────────

test('chat：Authorization Bearer 与 token 双头都在；非流式 chat.completion 原样透传', async () => {
  const stub = stubFetch([{
    match: '/chat/completions',
    respond: () => json({ id: 'x', choices: [{ message: { content: 'OK' } }] }),
  }])
  try {
    const res = await loomyChannel.chat(
      { access_token: 'AT1' },
      { body: { model: 'GLM-5.3-Flash', stream: false, messages: [{ role: 'user', content: 'hi' }] } },
    )
    assert.equal(res.status, 200)
    const sent = stub.calls[0]
    assert.equal(sent.headers.Authorization, 'Bearer AT1', 'chat 认 Bearer')
    assert.equal(sent.headers.token, 'AT1', 'chat 同时带 token 头（官方客户端同款）')
    const body = await res.json()
    assert.equal(body.choices[0].message.content, 'OK', '非流式成功原样透传（不走信封判）')
  } finally { stub.restore() }
})

test('chat：业务码 100002 → 401 登录失效（不误判成功）', async () => {
  const stub = stubFetch([{ match: '/chat/completions', respond: () => json({ code: '100002', desc: 'token 无效' }) }])
  try {
    const res = await loomyChannel.chat(
      { access_token: 'AT' },
      { body: { model: 'GLM-5.3-Flash', stream: false, messages: [{ role: 'user', content: 'hi' }] } },
    )
    assert.equal(res.status, 401)
    assert.match((await res.json()).error.message, /重新登录/)
  } finally { stub.restore() }
})

// ── 上游网关故障：按真实 5xx 出口，交给组内下一个候选 ──────────────────
//
// 语义来源（magpie 源码，issue #39 复核）：
//   internal/gateway/fallback.go:1757 retryable() —— 400 只有正文命中
//     quotaWords/unservedWords/shapeWords 等词才可重试；**其余 400 ⇒ 整轮就地
//     结束，组内后面的候选一个都不问**（issue #39：85 次 400 全部 tries=1
//     fail:"other"，12 个候选一次没被问）。5xx 在同一个 switch 里恒为可重试。
//   所以网关故障按真实 5xx 出口，端到端换到下一个候选。

const chatBody = (stream = false) => ({
  model: 'GLM-5.3-Flash', stream, messages: [{ role: 'user', content: 'hi' }],
})

test('chat：HTTP 502 → 502 upstream_error（可重试，交给下一个候选）', async () => {
  const stub = stubFetch([{ match: '/chat/completions', respond: () => json({ message: 'bad gateway' }, 502) }])
  try {
    const res = await loomyChannel.chat({ access_token: 'AT' }, { body: chatBody() })
    assert.equal(res.status, 502, '保留真实 5xx：magpie retryable 里 5xx 恒可重试 ⇒ 换候选')
    const err = (await res.json()).error
    assert.equal(err.type, 'upstream_error')
    assert.equal(err.code, 'upstream_unavailable')
    assert.match(err.message, /502/, 'message 原样带真实 HTTP 状态')
    assert.match(err.message, /下一个候选/, '文案说明会交给组内下一个候选')
  } finally { stub.restore() }
})

test('chat：HTTP 503 + 信封 100002 → 仍是上游故障，不触发 renew 换号', async () => {
  const stub = stubFetch([{
    match: '/chat/completions',
    respond: () => json({ code: '100002', desc: 'token 无效' }, 503),
  }])
  let renewCalls = 0
  try {
    const res = await loomyChannel.chat(
      { access_token: 'AT' },
      { body: chatBody(), renew: async () => { renewCalls += 1; return { access_token: 'NEW' } } },
    )
    assert.equal(renewCalls, 0, '5xx 时信封 code 不可信，绝不能拿它去 renew')
    assert.equal(res.status, 503, '网关 5xx 原样透出（不是 400）')
    assert.equal((await res.json()).error.type, 'upstream_error')
    assert.equal(stub.calls.length, 1, '只打一次网关，不重发')
  } finally { stub.restore() }
})

test('chat：HTTP 200 + 「该模型服务暂时不可用」→ 同样判上游故障', async () => {
  const stub = stubFetch([{
    match: '/chat/completions',
    respond: () => json({ code: '500', desc: '该模型服务暂时不可用，请稍后再试' }),
  }])
  try {
    const res = await loomyChannel.chat({ access_token: 'AT' }, { body: chatBody() })
    assert.equal(res.status, 503, '业务信封里的网关故障用 503（可重试）出口')
    const err = (await res.json()).error
    assert.equal(err.type, 'upstream_error')
    assert.equal(err.code, 'upstream_unavailable')
    assert.match(err.message, /暂时不可用/)
  } finally { stub.restore() }
})

test('chat：英文 upstream 文案（service unavailable / bad gateway）也认', async () => {
  for (const desc of ['Service Unavailable', 'bad gateway', 'upstream timeout']) {
    const stub = stubFetch([{ match: '/chat/completions', respond: () => json({ code: '500', desc }) }])
    try {
      const res = await loomyChannel.chat({ access_token: 'AT' }, { body: chatBody() })
      assert.equal(res.status, 503, `「${desc}」应判上游故障，出口 503`)
      assert.equal((await res.json()).error.type, 'upstream_error')
    } finally { stub.restore() }
  }
})

test('chat：普通业务错保持 provider_error + 原语义（不被上游分类吞掉）', async () => {
  const stub = stubFetch([{
    match: '/chat/completions',
    respond: () => json({ code: '999999', desc: '参数不合法' }),
  }])
  try {
    const res = await loomyChannel.chat({ access_token: 'AT' }, { body: chatBody() })
    assert.equal(res.status, 502, '业务错沿用旧出口（200 信封 → 502）')
    assert.equal((await res.json()).error.type, 'provider_error')
  } finally { stub.restore() }
})

test('chat：HTTP 400 非上游文案 → provider_error 透出原状态码', async () => {
  const stub = stubFetch([{ match: '/chat/completions', respond: () => json({ error: { message: 'invalid model' } }, 400) }])
  try {
    const res = await loomyChannel.chat({ access_token: 'AT' }, { body: chatBody() })
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error.type, 'provider_error')
  } finally { stub.restore() }
})

test('chat：正常回答的正文里出现「暂时不可用」不得误判（只有报错路径才做文案匹配）', async () => {
  const stub = stubFetch([{
    match: '/chat/completions',
    respond: () => json({ id: 'x', choices: [{ message: { content: '当网关回「该模型服务暂时不可用」时应当重试' } }] }),
  }])
  try {
    const res = await loomyChannel.chat({ access_token: 'AT' }, { body: chatBody() })
    assert.equal(res.status, 200, '成功回答原样透传')
    assert.match((await res.json()).choices[0].message.content, /暂时不可用/)
  } finally { stub.restore() }
})

test('chat：请求 URL 与账号无关（同一网关基址）—— 换号绕不过网关故障', async () => {
  const stub = stubFetch([{
    match: '/chat/completions',
    respond: () => json({ id: 'x', choices: [{ message: { content: 'OK' } }] }),
  }])
  try {
    await loomyChannel.chat({ access_token: 'AT-A', userid: 'U1' }, { body: chatBody() })
    await loomyChannel.chat({ access_token: 'AT-B', userid: 'U2' }, { body: chatBody() })
    const urls = stub.calls.map((c) => c.url)
    assert.equal(urls.length, 2)
    assert.equal(urls[0], urls[1], '两个账号打的是同一个 URL')
    assert.match(urls[0], /^https:\/\/loomyad\.xunfei\.cn\/api\/v1\/chat\/completions$/)
    assert.doesNotMatch(urls[0], /U1|U2|AT-A|AT-B/, 'URL 里不带任何账号/凭据标识')
  } finally { stub.restore() }
})

test('chat：额度不足仍是 402 原样透出（换号路径没被上游分类吞掉）', async () => {
  // loomy 的额度不足走 HTTP 402 + {error:{message}}（见 parseEnvelope 注释），
  // 402 是 magpie 唯一无条件换号的出口 —— 上游故障分类必须绕开它。
  const stub = stubFetch([{
    match: '/chat/completions',
    respond: () => json({ error: { message: '积分不足，请充值' } }, 402),
  }])
  try {
    const res = await loomyChannel.chat({ access_token: 'AT' }, { body: chatBody() })
    assert.equal(res.status, 402, '额度不足必须保持 402：这是唯一会换号的出口')
    const err = (await res.json()).error
    assert.equal(err.type, 'provider_error', '不上游故障分类')
    assert.match(err.message, /积分不足/)
  } finally { stub.restore() }
})

test('chat：SSE 流式成功仍原样透传（上游故障分类不碰流式分支）', async () => {
  const sse = 'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n'
  const stub = stubFetch([{
    match: '/chat/completions',
    respond: () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  }])
  try {
    const res = await loomyChannel.chat({ access_token: 'AT' }, { body: chatBody(true) })
    assert.equal(res.status, 200)
    assert.match(await res.text(), /\[DONE\]/)
  } finally { stub.restore() }
})

// ── 逐请求积分：usage.points_consumed → usage.credit ────────────────────
//
// 真机形态：非流式 `usage:{…,"points_consumed":1}`；流式末帧同款。
// magpie 只认 `usage.credit`，故映射时保留原字段。

test('chat 非流式：points_consumed 映射成 usage.credit，原字段保留、其余不动', async () => {
  const upstream = {
    id: 'c1',
    choices: [{ message: { content: 'OK' } }],
    usage: { prompt_tokens: 25, completion_tokens: 8, total_tokens: 33, points_consumed: 3 },
  }
  const stub = stubFetch([{ match: '/chat/completions', respond: () => json(upstream) }])
  try {
    const res = await loomyChannel.chat({ access_token: 'AT' }, { body: chatBody(false) })
    const body = await res.json()
    assert.equal(body.usage.credit, 3)
    assert.equal(body.usage.points_consumed, 3, '原字段保留')
    assert.equal(body.usage.total_tokens, 33)
    assert.equal(body.choices[0].message.content, 'OK')
  } finally { stub.restore() }
})

test('chat 非流式：没有 points_consumed 时不写 credit 字段', async () => {
  const stub = stubFetch([{
    match: '/chat/completions',
    respond: () => json({ choices: [{ message: { content: 'OK' } }], usage: { prompt_tokens: 1, total_tokens: 1 } }),
  }])
  try {
    const res = await loomyChannel.chat({ access_token: 'AT' }, { body: chatBody(false) })
    const body = await res.json()
    assert.equal('credit' in body.usage, false)
  } finally { stub.restore() }
})

test('chat 流式：末帧 usage 带 credit，content 帧与 [DONE] 位置不变', async () => {
  const sse = [
    'data: {"choices":[{"delta":{"content":"O"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"K"},"finish_reason":"stop"}]}\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":22,"completion_tokens":2,"total_tokens":24,"points_consumed":1}}\n\n',
    'data: [DONE]\n\n',
  ].join('')
  const stub = stubFetch([{
    match: '/chat/completions',
    respond: () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  }])
  try {
    const res = await loomyChannel.chat({ access_token: 'AT' }, { body: chatBody(true) })
    const frames = (await res.text()).split('\n\n').filter((s) => s.trim() !== '')
    assert.equal(frames.length, 4)
    assert.match(frames[0], /"content":"O"/)
    assert.match(frames[1], /"content":"K"/)
    assert.equal(JSON.parse(frames[2].slice(5)).usage.credit, 1, '末帧 usage 补上 credit')
    assert.equal(frames[3], 'data: [DONE]', '[DONE] 仍在最后一帧')
  } finally { stub.restore() }
})

test('chat 流式：非 JSON 的 data 行与无 usage 的帧原样透传', async () => {
  const sse = 'data: {"choices":[{"delta":{"content":"x"}}]}\n\ndata: not-json\n\ndata: [DONE]\n\n'
  const stub = stubFetch([{
    match: '/chat/completions',
    respond: () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  }])
  try {
    const res = await loomyChannel.chat({ access_token: 'AT' }, { body: chatBody(true) })
    assert.equal(await res.text(), sse)
  } finally { stub.restore() }
})

// ── 余额（两池）─────────────────────────────────────────────────────────

test('usage：永久池走 amount/limit 形态（balance 会关进度条）；每日池 span+resetsAt', async () => {
  const stub = stubFetch([{
    match: '/points/records',
    respond: () => json({ code: '000000', data: { balance: 14257, dailyBalance: 3611 } }),
  }])
  try {
    const rows = await loomyChannel.usage({ access_token: 'AT' })
    assert.equal(rows.length, 2)
    const permanent = rows.find((r) => r.name === '永久积分')
    assert.equal(permanent.limit, 14257, 'amount/limit 形态（有进度条）')
    assert.equal(permanent.balance, undefined, '绝不发 balance（magpie 对 balance 关进度条）')
    assert.equal(permanent.display, '剩余 14257')
    const daily = rows.find((r) => r.name === '每日赠送')
    assert.equal(daily.span, 86_400)
    assert.ok(Number.isFinite(Date.parse(daily.resetsAt)), '每日池带重置点（北京午夜）')
    assert.ok(daily.used > 0, 'used 按真实消耗算（1389/5000 已用）')
  } finally { stub.restore() }
})

// ── 签到 ────────────────────────────────────────────────────────────────

test('checkin：alreadyProcessed → claimed（今日确实领过，不是 done）', async () => {
  const stub = stubFetch([{
    match: '/points/first-login',
    respond: () => json({ code: '000000', data: { alreadyProcessed: true, dailyQuota: 5000, dailyBalance: 3611 } }),
  }])
  try {
    const r = await loomyChannel.checkin({ access_token: 'AT' })
    assert.equal(r.outcome, 'claimed', '已领过也是 claimed（done 会被 magpie 渲染黄色重问）')
    assert.equal(r.credit, 5000)
  } finally { stub.restore() }
})

test('checkin：100002 → failed + signIn expired', async () => {
  const stub = stubFetch([{ match: '/points/first-login', respond: () => json({ code: '100002', desc: 'token 无效' }) }])
  try {
    const r = await loomyChannel.checkin({ access_token: 'AT' })
    assert.equal(r.outcome, 'failed')
    assert.equal(r.signIn, 'expired')
  } finally { stub.restore() }
})

// ── 目录：新形状 {object:"list",data:[…]} / 旧信封回归 ──────────────────

const catalogRow = (overrides = {}) => ({
  id: 'catalog-model-a',
  type: 'chat',
  name: 'Catalog Model A · x2.0',
  context_length: 262_144,
  max_output_tokens: 4096,
  default_reasoning_effort: 'low',
  reasoning_efforts: ['low', 'high'],
  input_modalities: ['text'],
  ...overrides,
})

test('catalog：新形状 {object:"list",data:[…]} 解析成功，不回落 FALLBACK_MODELS', async () => {
  const stub = stubFetch([{
    match: '/models',
    respond: () => json({ object: 'list', data: [catalogRow()] }),
  }])
  try {
    const models = await loomyChannel.catalog({ access_token: 'AT' })
    // 'catalog-model-a' 不在 FALLBACK_MODELS 里 —— 只有真从 data 解析出来才会存在。
    // 若解析失败回落兜底，这个键不会出现（兜底里全是已下线模型）。
    assert.ok(Object.hasOwn(models, 'catalog-model-a'), '新形状的模型被解析出来，未回落兜底')
    assert.equal(models['catalog-model-a'].name, 'Catalog Model A · x2.0', '倍率从 name 末尾括号提取')
    assert.equal(models['catalog-model-a'].limit.context, 262_144)
    assert.equal(models['catalog-model-a'].status, 'active')
    // 兜底独有键不在结果里，进一步证明不是 FALLBACK_MODELS
    assert.equal(Object.hasOwn(models, 'spark-x'), false, '兜底独有模型不出现')
    assert.equal(Object.hasOwn(models, 'deepseek-v4-flash-0731'), false)
  } finally { stub.restore() }
})

test('catalog：旧信封 {code:"000000",data:[…]} 回归兼容，解析结果一致', async () => {
  const stub = stubFetch([{
    match: '/models',
    respond: () => json({ code: '000000', data: [catalogRow()] }),
  }])
  try {
    const models = await loomyChannel.catalog({ access_token: 'AT' })
    assert.ok(Object.hasOwn(models, 'catalog-model-a'), '旧信封同样解析出模型')
    assert.equal(models['catalog-model-a'].limit.context, 262_144)
    assert.equal(models['catalog-model-a'].limit.output, 4096, '旧信封也带 max_output_tokens')
  } finally { stub.restore() }
})

test('catalog：max_output_tokens 缺失/非法 → limit.output 回落 8192', async () => {
  const stub = stubFetch([{
    match: '/models',
    respond: () => json({ object: 'list', data: [
      catalogRow({ id: 'model-no-out', max_output_tokens: undefined }),
      catalogRow({ id: 'model-bad-out', max_output_tokens: 'abc' }),
    ] }),
  }])
  try {
    const models = await loomyChannel.catalog({ access_token: 'AT' })
    assert.equal(models['model-no-out'].limit.output, 8_192, '缺失 → 默认 8192')
    assert.equal(models['model-bad-out'].limit.output, 8_192, '非数字 → 不物化，回落默认')
  } finally { stub.restore() }
})

test('catalog：default_reasoning_effort 采信远端；缺失/空串 → defaultEffort 回落 high', async () => {
  const stub = stubFetch([{
    match: '/models',
    respond: () => json({ object: 'list', data: [
      catalogRow({ id: 'model-eff-low', default_reasoning_effort: 'low' }),
      catalogRow({ id: 'model-eff-empty', default_reasoning_effort: '' }),
      catalogRow({ id: 'model-eff-none', default_reasoning_effort: undefined }), // 显式 undefined 才能盖掉帮手默认 'low'，真正测「缺失」
    ] }),
  }])
  try {
    const models = await loomyChannel.catalog({ access_token: 'AT' })
    assert.equal(models['model-eff-low'].defaultEffort, 'low', '远端给了就采信（不强制 high）')
    assert.equal(models['model-eff-empty'].defaultEffort, 'high', '空串 → 回落本地默认 high')
    assert.equal(models['model-eff-none'].defaultEffort, 'high', '缺失 → 回落本地默认 high')
  } finally { stub.restore() }
})

test('recordModelEfforts：catalog 记录档位 → chat 白名单（合法档下发，非法档静默不发）', async () => {
  const stub = stubFetch([
    {
      match: '/models',
      respond: () => json({ object: 'list', data: [catalogRow({ id: 'effort-model' })] }),
    },
    {
      match: '/chat/completions',
      respond: () => json({ id: 'x', choices: [{ message: { content: 'OK' } }] }),
    },
  ])
  try {
    const models = await loomyChannel.catalog({ access_token: 'AT' })
    // variants 来自 reasoning_efforts（不是全量档位）
    assert.deepEqual(models['effort-model'].variants, {
      low: { reasoning_effort: 'low' },
      high: { reasoning_effort: 'high' },
    })
    // 合法档 high 在 efforts ['low','high'] 内 → 下发
    await loomyChannel.chat(
      { access_token: 'AT' },
      { body: { model: 'effort-model', stream: false, messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high' } },
    )
    const legal = stub.calls.find(
      (c) => c.url.includes('/chat/completions') && JSON.parse(c.body).reasoning_effort === 'high',
    )
    assert.ok(legal, '合法档 high 被下发')
    // 非法档 xhigh 不在 efforts 内 → 静默不下发
    await loomyChannel.chat(
      { access_token: 'AT' },
      { body: { model: 'effort-model', stream: false, messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'xhigh' } },
    )
    const illegal = stub.calls.find(
      (c) => c.url.includes('/chat/completions') && JSON.parse(c.body).reasoning_effort === 'xhigh',
    )
    assert.equal(illegal, undefined, '非法档 xhigh 静默不下发')
  } finally { stub.restore() }
})

// ── 过期判据 ────────────────────────────────────────────────────────────

test('expired：expires_at 字符串能解析；无 expires 不凭猜测判过期', () => {
  assert.equal(loomyChannel.expired({ expires_at: String(Date.now() - 3600_000) }), true)
  assert.equal(loomyChannel.expired({ expires_at: String(Date.now() + 3600_000) }), false)
  assert.equal(loomyChannel.expired({}), false, '无到期字段 → 拿去试（服务端 100002 能识别）')
})

// ── 目录：#32 视频/图片模型进对应列表 ────────────────────────────────────
test('catalog：type=video/image 的行保留，capabilities.output 写 video/image（#32）', async () => {
  const stub = stubFetch([{
    match: '/models',
    respond: () => json({ object: 'list', data: [
      catalogRow({ id: 'seedance-2-0', type: 'video', name: 'Seedance 2.0', input_modalities: ['text', 'image'] }),
      catalogRow({ id: 'doubao-seedream-5-lite', type: 'image', name: 'Seedream 5 Lite', input_modalities: ['text', 'image'] }),
      catalogRow({ id: 'plain-chat', type: 'chat', name: 'Plain Chat', input_modalities: ['text'] }),
      catalogRow({ id: 'emb', type: 'embedding', name: 'Nope' }),
    ] }),
  }])
  try {
    const models = await loomyChannel.catalog({ access_token: 'AT' })
    const v = models['seedance-2-0']
    assert.ok(v, '视频模型被保留')
    assert.equal(v.capabilities.output.video, true, '输出 video 位')
    assert.equal(v.capabilities.output.text, false)
    assert.equal(v.capabilities.input.image, true)
    assert.deepEqual(v.modalities.output, ['video'])
    assert.equal(v.tool_call, false, '视频模型不是聊天模型')
    const img = models['doubao-seedream-5-lite']
    assert.ok(img, '图片模型被保留')
    assert.equal(img.capabilities.output.image, true)
    assert.equal(img.capabilities.output.video, false)
    assert.deepEqual(img.modalities.output, ['image'])
    assert.equal(models['plain-chat'].capabilities.output, undefined, 'chat 分支保持原样（未加 output）')
    assert.equal(models['plain-chat'].tool_call, true)
    assert.equal(Object.hasOwn(models, 'emb'), false, 'embedding 等类型不进目录')
  } finally { stub.restore() }
})

// ── 429：插件内退避重试 ──────────────────────────────────────────────────
//
// 真机实测（2026-12-24，绕开 magpie 与代理直连 loomyad.xunfei.cn，同一账号）：
//   429 只出现在 chat，/models 与 /points/records 一直 200，积分不扣；
//   连打 45 次 11 次 200 / 34 次 429，最坏一轮连吃 11 次后第 12 次（37.2s）拿到 200。
// 插件内先退避重试（20s 预算）；预算用尽按 429 出口 —— magpie 对 429 的 rest 是
// 分钟级（rateRest），且 retryable ⇒ 换到组内下一个候选（issue #39）。

// magpie 的额度/套餐词：400 分支命中 QuotaWords 才可重试否则就地失败；429 分支
// 命中 usedUpWords（quota|usage.?limit|额度|用量|套餐|上限…）会读成 failQuota
// （15 分钟起）而不是 failRate（1 分钟）。所以出口正文一个额度词都不能有。
// 这里照抄成 JS 正则钉住出口正文：不是精确复刻 magpie，是要让「出口正文出现
// 这些词」在 CI 上直接红。Go 那边是 `lazyre.New("(?i)...")`，JS 只能 new RegExp 带 'i'。
const MAGPIE_QUOTA_WORDS = new RegExp(
  'quota|insufficient|balance|credit|billing'
  + '|\\bastron points exhausted\\b'
  + '|积分[^。，、.;!！]{0,8}(?:不足|不够|用完|用尽|用光|耗尽|为\\s*0(?:$|[^.\\d])|为零)'
  + '|out of budget|budget (exceeded|exhausted)|exceeded'
  + '|rate.?limit|usage.?limit|limit.?reached|(?:hit|reached) your .*limit|limit.{0,24}resets'
  + '|too many requests|overloaded'
  + '|余额|额度|欠费|限流|频率|频繁|速率|套餐|用量|上限',
  'i',
)

test('chat：429 两次后成功 → 插件内重试拿到正常回复，不把 429 透给 magpie', async () => {
  let calls = 0
  const stub = stubFetch([{
    match: '/chat/completions',
    respond: () => {
      calls += 1
      if (calls <= 2) return json({ error: { message: '模型服务当前繁忙，请稍候', type: 'rate_limit_error', code: 429 } }, 429)
      return json({ id: 'x', choices: [{ message: { content: 'OK' } }] })
    },
  }])
  try {
    const res = await loomyChannel.chat({ access_token: 'AT' }, { body: chatBody() })
    assert.equal(calls, 3, '两次 429 后第三次成功')
    assert.equal(res.status, 200, '重试成功就正常透传')
    assert.equal((await res.json()).choices[0].message.content, 'OK')
  } finally { stub.restore() }
})

test('retryRateLimited：预算耗尽 → 429 upstream_busy（可重试、换候选），正文不含任何额度词', async () => {
  const stub = stubFetch([{
    match: '/chat/completions',
    respond: () => json({ error: { message: '模型服务当前繁忙，请稍候', type: 'rate_limit_error', code: 429 } }, 429),
  }])
  try {
    // 预算传 0：第一次 429 即判定用尽，用例不用真等 20 秒。
    const got = await retryRateLimited(
      () => fetch('https://loomyad.xunfei.cn/api/v1/chat/completions', { method: 'POST' }),
      undefined,
      0,
    )
    assert.ok(got.limited !== undefined, '预算 0 → 不重试，直接出口')
    assert.equal(got.limited.status, 429, '出口 429：retryable ⇒ 换组内下一个候选，rest 仅分钟级')
    // 整个 JSON 正文（含 code / message / 上游原文）都不许命中额度词，
    // 否则 magpie 会把 429 读成 failQuota（15 分钟起），这次改动就白做。
    const raw = await got.limited.text()
    assert.equal(MAGPIE_QUOTA_WORDS.test(raw), false, `正文命中了 magpie 额度词：${raw}`)
    const err = JSON.parse(raw).error
    assert.equal(err.type, 'upstream_error')
    assert.equal(err.code, 'upstream_busy')
    assert.match(err.message, /429/, 'message 带上真实状态码（纯数字不算文字）')
    assert.match(err.message, /下一个候选/, '文案说明会交给组内下一个候选')
    assert.equal(got.attempts, 1, '预算 0 时只打一次上游（attempts 就是真实请求数）')
    assert.equal(stub.calls.length, 1, '预算 0 时只打一次上游')
    assert.match(err.message, /已连续 1 次收到 HTTP 429/, '文案说「连续 N 次收到」，不是「重试 N 次」')
  } finally { stub.restore() }
})

test('retryRateLimited：上游 429 文案带 quota/limit 时被丢掉，不会随出口漏成 QuotaWords', async () => {
  const stub = stubFetch([{
    match: '/chat/completions',
    // 上游哪天把文案改成带 quota 的句子（评审实测过：命中 QuotaWords 就会 rest 账号）
    respond: () => json({ error: { message: 'Your quota exceeded, rate limit: 50/min', type: 'rate_limit_error', code: 429 } }, 429),
  }])
  try {
    const got = await retryRateLimited(
      () => fetch('https://loomyad.xunfei.cn/api/v1/chat/completions', { method: 'POST' }),
      undefined,
      0,
    )
    assert.ok(got.limited !== undefined)
    const raw = await got.limited.text()
    assert.equal(MAGPIE_QUOTA_WORDS.test(raw), false, `上游文案没被丢掉，漏进了 QuotaWords：${raw}`)
    assert.equal(raw.includes('quota'), false, '带 quota 的上游文案必须整句丢掉')
    assert.match(JSON.parse(raw).error.message, /模型服务当前繁忙/, '丢掉后回落默认文案')
  } finally { stub.restore() }
})

test('retryRateLimited：非 429（402 额度不足）原样返回，不进重试', async () => {
  const stub = stubFetch([{
    match: '/chat/completions',
    respond: () => json({ error: { message: '积分余额不足，请获取积分后再试', type: 'insufficient_quota', code: 402 } }, 402),
  }])
  try {
    const got = await retryRateLimited(
      () => fetch('https://loomyad.xunfei.cn/api/v1/chat/completions', { method: 'POST' }),
      undefined,
      0,
    )
    assert.equal(got.limited, undefined, '402 是唯一会换号的出口，绝不能吞成新出口')
    assert.equal(got.response.status, 402)
    assert.equal(stub.calls.length, 1)
  } finally { stub.restore() }
})

// ── 首字超时（issue #39 建议 4）─────────────────────────────────────────

test('withFirstTokenTimeout：上游正常吐字节 → 原样透传，状态/头/正文都不动', async () => {
  const upstream = new Response('data: {"a":1}\n\n', {
    status: 200,
    headers: { 'content-type': 'text/event-stream', 'x-upstream': 'loomy' },
  })
  const got = await withFirstTokenTimeout(upstream, 1_000)
  assert.equal(got.timeout, undefined, '正常出字不超时')
  assert.equal(got.response.status, 200)
  assert.equal(got.response.headers.get('x-upstream'), 'loomy', '原始响应头保留')
  assert.equal(await got.response.text(), 'data: {"a":1}\n\n', '正文逐字节一致')
})

test('withFirstTokenTimeout：上游迟迟不出第一个字节 → 504 first_token_timeout（可重试）', async () => {
  // 一个永不吐数据的流：靠 AbortSignal 让 reader.read() 永远 pending。
  const hanging = new Response(new ReadableStream({ start() { /* 永不 enqueue */ } }), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
  const got = await withFirstTokenTimeout(hanging, 30)
  assert.ok(got.timeout !== undefined, '超过时限必须判首字超时')
  assert.equal(got.timeout.status, 504, '504 属 5xx，magpie retryable ⇒ 换候选')
  const err = (await got.timeout.json()).error
  assert.equal(err.type, 'upstream_error')
  assert.equal(err.code, 'first_token_timeout')
  assert.match(err.message, /下一个候选/)
})

test('withFirstTokenTimeout：无 body（如 204/空响应）原样返回，不误判超时', async () => {
  const empty = new Response(null, { status: 204 })
  const got = await withFirstTokenTimeout(empty, 30)
  assert.equal(got.timeout, undefined)
  assert.equal(got.response.status, 204)
})
