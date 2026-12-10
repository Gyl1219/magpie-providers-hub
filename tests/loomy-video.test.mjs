// Loomy 视频 / 图片转发（issue #32）：
// - loomyVideoBody / asOpenAIVideo / isPublicHttpsUrl 的规则表；
// - channel.video / channel.images 的真请求形状（stub 上游，不打外网）；
// - 业务信封与 401/403 的语义（100002 = 掉登录，其它 = 被拦截）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-hub-loomy-video-'))
process.env.DSH_HUB_SNAPSHOT_PATH = join(sandbox, 'snapshot.js')

const {
  loomyChannel,
  loomyVideoBody,
  asOpenAIVideo,
  isPublicHttpsUrl,
} = await import('../src/loomy.mjs')

test.after(() => {
  rmSync(sandbox, { recursive: true, force: true })
})

const CRED = { access_token: 'tok-1', userid: 'u-42' }

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
})

/** 覆写 globalThis.fetch，记录每次调用；未 stub 的地址直接抛错。 */
const stubFetch = (routes) => {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url
    calls.push({ url, method: init?.method ?? 'GET', headers: init?.headers ?? {}, body: init?.body })
    for (const route of routes) if (url.includes(route.match)) return route.respond({ url, calls, init })
    throw new Error('未 stub 的请求：' + url)
  }
  return { calls, restore: () => { globalThis.fetch = original } }
}

const rejection = (req) => {
  const made = loomyVideoBody(req)
  assert.equal(made.json, undefined, '被拒的请求不该产出可发送的 body')
  return made
}

test('loomyVideoBody：默认 720p、默认要音频，首帧图转成 frame_images', () => {
  const made = loomyVideoBody({
    model: ' qwen-video ',
    prompt: '  海浪  ',
    input_reference: 'data:image/png;base64,AAA',
  })
  assert.equal(made.status, 200)
  assert.deepEqual(JSON.parse(made.json), {
    model: 'qwen-video',
    prompt: '海浪',
    size: '720p',
    generate_audio: true,
    frame_images: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' }, frame_type: 'first_frame' }],
  })
})

test('loomyVideoBody：尺寸别名 16:9→720p、1920x1080→1080p，seconds -1 放行', () => {
  const a = loomyVideoBody({ model: 'm', prompt: 'p', size: '16:9', seconds: -1, generate_audio: false })
  assert.equal(a.status, 200)
  assert.deepEqual(JSON.parse(a.json), { model: 'm', prompt: 'p', size: '720p', seconds: -1, generate_audio: false })
  const b = loomyVideoBody({ model: 'm', prompt: 'p', size: '1920X1080' })
  assert.equal(JSON.parse(b.json).size, '1920x1080')
})

test('loomyVideoBody：逐条拒收（缺 model / 尾帧参考图 / 尺寸 / 时长 / 首帧 / 空提示 / 超限）', () => {
  let made = rejection(null)
  assert.equal(made.status, 400)
  assert.match(made.message, /JSON 对象/)

  made = rejection({})
  assert.match(made.message, /缺少 model/)

  made = rejection({ model: 'm', prompt: 'p', last_frame: 'data:image/png;base64,A' })
  assert.match(made.message, /只收一张首帧图/)

  made = rejection({ model: 'm', prompt: 'p', reference_images: ['x'] })
  assert.match(made.message, /只收一张首帧图/)

  made = rejection({ model: 'm', prompt: 'p', size: '480p' })
  assert.match(made.message, /只有 720p（1280x720）和 1080p（1920x1080）两种尺寸/)

  made = rejection({ model: 'qwen-video-fast', prompt: 'p', size: '1080p' })
  assert.match(made.message, /最高支持 720p/)

  made = rejection({ model: 'm', prompt: 'p', seconds: 3 })
  assert.match(made.message, /4 到 15 秒的整数/)

  made = rejection({ model: 'm', prompt: 'p', seconds: 16 })
  assert.match(made.message, /4 到 15 秒的整数/)

  made = rejection({ model: 'm', prompt: 'p', input_reference: 'ftp://host/a.png' })
  assert.match(made.message, /data URL 或 https 地址/)

  made = rejection({ model: 'm' })
  assert.match(made.message, /需要提示词或首帧图/)

  made = rejection({ model: 'm', prompt: 'p', input_reference: `data:image/png;base64,${'A'.repeat(3 * 1024 * 1024 + 16)}` })
  assert.equal(made.status, 413)
  assert.match(made.message, /3 MiB/)
})

test('asOpenAIVideo：acceptance_unknown 进行中；cancelled/expired/failed 折成 failed 带原因', () => {
  const going = asOpenAIVideo({ id: 'video-a', status: 'acceptance_unknown', seconds: 8, model: 'm' })
  assert.equal(going.object, 'video')
  assert.equal(going.status, 'in_progress')
  assert.equal(going.seconds, '8')
  assert.equal(going.error, undefined)

  const cancelled = asOpenAIVideo({ id: 'video-b', status: 'cancelled', error: { type: 'user_cancel' } })
  assert.equal(cancelled.status, 'failed')
  assert.deepEqual(cancelled.error, { code: 'user_cancel', message: 'Loomy 的视频任务已取消' })

  const expired = asOpenAIVideo({ id: 'video-c', status: 'expired' })
  assert.equal(expired.status, 'failed')
  assert.equal(expired.error.code, 'expired')
  assert.match(expired.error.message, /已过期/)

  const failed = asOpenAIVideo({ id: 'video-d', status: 'failed' })
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error.code, 'failed')
  assert.match(failed.error.message, /没有说明/)
})

test('isPublicHttpsUrl：公网 https 放行，私网/回环/明文/带凭据一律拒', () => {
  assert.equal(isPublicHttpsUrl('https://cdn.example.com/a.mp4'), true)
  assert.equal(isPublicHttpsUrl('https://8.8.8.8/a.mp4'), true)
  for (const bad of [
    'http://cdn.example.com/a.mp4',
    'https://localhost/a.mp4',
    'https://x.localhost/a.mp4',
    'https://printer.local/a.mp4',
    'https://127.0.0.1/a.mp4',
    'https://10.1.2.3/a.mp4',
    'https://192.168.1.9/a.mp4',
    'https://172.20.0.1/a.mp4',
    'https://169.254.1.1/a.mp4',
    'https://100.100.1.1/a.mp4',
    'https://[::1]/a.mp4',
    'https://u:p@cdn.example.com/a.mp4',
    '不是 URL',
  ]) assert.equal(isPublicHttpsUrl(bad), false, bad)
})

test('video：POST /videos 带客户端头与幂等键，任务折成 OpenAI video', async () => {
  const stub = stubFetch([{
    match: '/api/v1/videos',
    respond: () => json({ id: 'video-abc', status: 'acceptance_unknown', seconds: 8, model: 'qwen-video' }),
  }])
  try {
    const response = await loomyChannel.video(CRED, {
      method: 'POST',
      pathname: '/v1/videos',
      body: { model: 'qwen-video', prompt: 'p' },
      signal: undefined,
    })
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.object, 'video')
    assert.equal(payload.status, 'in_progress')
    assert.equal(payload.seconds, '8')

    assert.equal(stub.calls.length, 1)
    const call = stub.calls[0]
    assert.equal(call.url, 'https://loomyad.xunfei.cn/api/v1/videos')
    assert.equal(call.method, 'POST')
    assert.equal(call.headers.token, 'tok-1')
    assert.equal(call.headers.Authorization, 'Bearer tok-1')
    assert.match(call.headers['X-Loomy-Client'], /^loomy-desktop\//)
    assert.match(call.headers['Idempotency-Key'], /^[0-9a-f-]{36}$/)
    assert.match(call.headers.TurnId, /^[0-9a-f-]{36}$/)
    assert.deepEqual(JSON.parse(call.body), { model: 'qwen-video', prompt: 'p', size: '720p', generate_audio: true })
  } finally {
    stub.restore()
  }
})

test('video：非 video- 前缀的任务 id 本地 404，不发上游', async () => {
  const stub = stubFetch([])
  try {
    const response = await loomyChannel.video(CRED, { method: 'GET', pathname: '/v1/videos/task-1', signal: undefined })
    assert.equal(response.status, 404)
    assert.match((await response.json()).error.message, /不是 Loomy 的视频任务/)
    assert.equal(stub.calls.length, 0)
  } finally {
    stub.restore()
  }
})

test('video：GET 任务时上游回别的 id → 502（不把错任务当成功）', async () => {
  const stub = stubFetch([{
    match: '/api/v1/videos/video-abc',
    respond: () => json({ id: 'video-other', status: 'queued' }),
  }])
  try {
    const response = await loomyChannel.video(CRED, { method: 'GET', pathname: '/v1/videos/video-abc', signal: undefined })
    assert.equal(response.status, 502)
    assert.match((await response.json()).error.message, /不是视频任务/)
  } finally {
    stub.restore()
  }
})

test('videoContent：302 到公网 https 时不带 session 取文件', async () => {
  const stub = stubFetch([
    {
      match: '/videos/video-abc/content',
      respond: () => new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/a.mp4' } }),
    },
    {
      match: 'cdn.example.com/a.mp4',
      respond: () => new Response(new Uint8Array([0, 1, 2, 3]), {
        status: 200, headers: { 'content-type': 'video/mp4', 'content-length': '4' },
      }),
    },
  ])
  try {
    const response = await loomyChannel.video(CRED, {
      method: 'GET', pathname: '/v1/videos/video-abc/content', signal: undefined,
    })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'video/mp4')
    assert.equal(response.headers.get('content-length'), '4')
    assert.equal((await response.arrayBuffer()).byteLength, 4)

    assert.equal(stub.calls.length, 2)
    assert.equal(stub.calls[1].url, 'https://cdn.example.com/a.mp4')
    assert.equal(stub.calls[1].headers.Authorization, undefined, '下载地址不带 session')
    assert.equal(stub.calls[1].headers.token, undefined)
  } finally {
    stub.restore()
  }
})

test('videoContent：302 到私网地址 → 502，且绝不向该地址发请求', async () => {
  const stub = stubFetch([
    {
      match: '/videos/video-abc/content',
      respond: () => new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/a.mp4' } }),
    },
  ])
  try {
    const response = await loomyChannel.video(CRED, {
      method: 'GET', pathname: '/v1/videos/video-abc/content', signal: undefined,
    })
    assert.equal(response.status, 502)
    assert.match((await response.json()).error.message, /下载地址不可用/)
    assert.equal(stub.calls.length, 1, '私网地址不能被请求')
  } finally {
    stub.restore()
  }
})

test('images：body 原样透传，带 image_generate 头、不带 kernel；100002 → 401 expired', async () => {
  const stub = stubFetch([{
    match: '/api/v1/images/generations',
    respond: () => json({ created: 1, data: [{ url: 'https://cdn.example.com/x.png' }], points_consumed: 110 }),
  }])
  try {
    const response = await loomyChannel.images(CRED, {
      body: { model: 'qwen-image', prompt: 'p', size: '1024x1024' }, signal: undefined,
    })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).points_consumed, 110)
    const call = stub.calls[0]
    assert.equal(call.url, 'https://loomyad.xunfei.cn/api/v1/images/generations')
    assert.equal(call.headers['X-Loomy-Request-Purpose'], 'image_generate')
    assert.equal(call.headers['X-Loomy-Kernel'], undefined, '画图路径不声明 kernel')
    assert.deepEqual(JSON.parse(call.body), { model: 'qwen-image', prompt: 'p', size: '1024x1024' })
  } finally {
    stub.restore()
  }

  const dead = stubFetch([{
    match: '/api/v1/images/generations',
    respond: () => json({ code: '100002', desc: '登录态失效' }),
  }])
  try {
    const response = await loomyChannel.images(CRED, { body: { prompt: 'p' }, signal: undefined })
    assert.equal(response.status, 401)
    assert.equal(response.headers.get('x-magpie-sign-in'), 'expired')
  } finally {
    dead.restore()
  }
})

test('video：401 但正文没有登录码 → 502 + sign-in kept（代理拦截不踢账号）', async () => {
  const stub = stubFetch([{
    match: '/api/v1/videos',
    respond: () => new Response('blocked by proxy', { status: 401 }),
  }])
  try {
    const response = await loomyChannel.video(CRED, {
      method: 'POST', pathname: '/v1/videos', body: { model: 'm', prompt: 'p' }, signal: undefined,
    })
    assert.equal(response.status, 502)
    assert.equal(response.headers.get('x-magpie-sign-in'), 'kept')
    assert.match((await response.json()).error.message, /不是登录失效/)
  } finally {
    stub.restore()
  }
})

test('video：业务码非 000000（非登录码）→ 502 带上游原话与 code', async () => {
  const stub = stubFetch([{
    match: '/api/v1/videos',
    respond: () => json({ code: '200001', desc: '积分不足' }),
  }])
  try {
    const response = await loomyChannel.video(CRED, {
      method: 'POST', pathname: '/v1/videos', body: { model: 'm', prompt: 'p' }, signal: undefined,
    })
    assert.equal(response.status, 502)
    assert.match((await response.json()).error.message, /积分不足（code=200001）/)
  } finally {
    stub.restore()
  }
})