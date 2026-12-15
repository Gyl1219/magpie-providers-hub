import { CLUB, provider } from "./manifest.mjs"

export const ERROR_TEXT = Object.freeze({
  signInExpired: "所有账号已退出登录，请重新登录",
  keyMissing: "账号缺少模型网关 Key，请重新登录",
  keyOnlyTasks: "仅 API Key 登录，无法领取任务；请改用浏览器登录或从本机导入",
  photonExhausted: `${provider.name} 光子不足`,
  invalidRequest: `${provider.name} 请求参数不正确`,
  upstreamFailed: `${provider.name} 上游返回错误`,
  networkFailed: `${provider.name} 网络连接失败`,
})

const SIGN_IN_PATTERN = /登录已过期|请重新登录|重新登录|vouch|token (?:is )?expired|invalid[_ -]?api[_ -]?key|unauthorized/i
const QUOTA_PATTERN = /insufficient[ _-]?(photon|balance|quota|credit)|quota[ _-]?exceeded|余额不足|光子不足|额度不足|欠费|用量耗尽/i
const RATE_LIMIT_PATTERN = /too many requests|rate limit|请求过于频繁|限流/i

export class BohrError extends Error {
  constructor(message, { status = 502, code = "", signIn = "", body = "" } = {}) {
    super(message)
    this.name = "BohrError"
    this.status = status
    this.code = code
    this.signIn = signIn
    this.body = body
  }
}

export function sanitizeText(text, max = 400) {
  const cleaned = String(text ?? "")
    .replace(/eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, "[token]")
    .replace(/cpa_[A-Za-z0-9_-]{8,}/g, "[key]")
    .replace(/\s+/g, " ")
    .trim()
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned
}

export function parseObjectOrNull(text) {
  if (typeof text !== "string") return null
  try {
    const value = JSON.parse(text)
    return value && typeof value === "object" ? value : null
  } catch {
    return null
  }
}

export function gatewayKeyOf(auth) {
  return String(auth?.access ?? auth?.key ?? "").trim()
}

export function portalTokenOf(auth) {
  return String(auth?.refresh ?? auth?.brmToken ?? "").trim()
}

export function failureText(payload) {
  for (const candidate of [payload?.error?.message, payload?.message, payload?.error, payload?.error?.msg, payload?.error_description]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim()
  }
  return ""
}

export function failureCode(payload) {
  for (const value of [payload?.error?.code, payload?.code, payload?.error?.type]) {
    if (value === undefined || value === null || value === "") continue
    return String(value).trim()
  }
  return ""
}

function classify(status, text, code, body) {
  if (status === 401 || SIGN_IN_PATTERN.test(text)) {
    return new BohrError(text || ERROR_TEXT.signInExpired, { status: 401, code: code || "401", signIn: "expired", body })
  }
  if (status === 402 || QUOTA_PATTERN.test(text)) {
    return new BohrError(text || ERROR_TEXT.photonExhausted, { status: 402, code: code || "402", signIn: "kept", body })
  }
  if (status === 429 || RATE_LIMIT_PATTERN.test(text)) {
    return new BohrError(text || ERROR_TEXT.upstreamFailed, { status: 429, code: code || "429", body })
  }
  if (status === 403 || status === 404) {
    return new BohrError(text || ERROR_TEXT.invalidRequest, { status, code: code || String(status), body })
  }
  if (status >= 400 && status < 500) {
    return new BohrError(text || ERROR_TEXT.invalidRequest, { status, code: code || String(status), body })
  }
  return new BohrError(text || ERROR_TEXT.upstreamFailed, { status: status >= 500 ? status : 502, code, body })
}

async function perform(url, { method = "GET", headers = {}, body, signal } = {}) {
  const init = { method, headers }
  if (body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body)
    if (!Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
      init.headers = { ...headers, "content-type": "application/json" }
    }
  }
  try {
    return await fetch(url, { ...init, signal })
  } catch (error) {
    if (error?.name === "AbortError") throw error
    throw new BohrError(`${ERROR_TEXT.networkFailed}：${sanitizeText(error?.message ?? error, 200)}`, {
      status: 502,
      code: "network_error",
    })
  }
}

export function gatewayRequest(path, { key, method = "POST", body, signal, headers = {} } = {}) {
  const auth = key ? { authorization: `Bearer ${key}` } : {}
  return perform(path, { method, headers: { ...auth, accept: "application/json", ...headers }, body, signal })
}

export function portalRequest(path, { token, method = "GET", body, signal } = {}) {
  return perform(path, {
    method,
    headers: { "x-bohrium-token": token, accept: "application/json" },
    body,
    signal,
  })
}

export function platformRequest(path, { token, method = "GET", body, signal } = {}) {
  const headers = { authorization: `Bearer ${token}`, accept: "application/json", "x-bohrium-platform": "web" }
  if (body !== undefined) headers["content-type"] = "application/json"
  return perform(path, { method, headers, body, signal })
}

export function websiteRequest(url, { token, method = "GET", body, signal, headers = {} } = {}) {
  const merged = { authorization: `Bearer ${token}`, accept: "application/json", ...headers }
  if (body !== undefined) merged["content-type"] = "application/json"
  return perform(url, { method, headers: merged, body, signal })
}

export function clubRequest(path, { token, method = "GET", body, signal } = {}) {
  const headers = {
    accept: "application/json",
    cookie: `brmToken=${token}`,
    origin: CLUB,
    referer: `${CLUB}/`,
    "x-plaza-daily-task-gateway": "production",
  }
  if (body !== undefined) headers["content-type"] = "application/json"
  return perform(path, { method, headers, body, signal })
}

export async function readJson(response) {
  const text = await response.text().catch(() => "")
  return { text, payload: parseObjectOrNull(text) }
}

export function dataOf(response, text, payload, fallback) {
  if (!response.ok || (payload?.code !== undefined && Number(payload.code) !== 0)) {
    const message = String(payload?.error?.msg ?? payload?.error?.message ?? payload?.message ?? text ?? "").trim()
    throw new BohrError(message.slice(0, 200) || fallback, { status: response.status })
  }
  return payload?.data ?? payload
}

export async function expectJson(response) {
  const { text, payload } = await readJson(response)
  if (response.ok && payload && !payload.error) return payload
  throw failureOf(response, payload, text)
}

export function failureOf(response, payload, text) {
  const status = Number(response?.status) || 502
  const message = failureText(payload) || sanitizeText(text, 200)
  return classify(status, message, failureCode(payload), payload ?? text)
}

export function errorResponse(error) {
  const declared = Number(error?.status)
  const status = Number.isInteger(declared) && declared >= 400 && declared <= 599 ? declared : 502
  const signIn = status === 402 ? "kept" : status === 401 ? "expired" : String(error?.signIn ?? "")
  const headers = { "content-type": "application/json; charset=utf-8" }
  if (signIn) headers["X-Magpie-Sign-In"] = signIn
  return Response.json(
    {
      error: {
        message: sanitizeText(error?.message ?? ERROR_TEXT.upstreamFailed),
        type: status === 401 ? "authentication_error" : status === 402 ? "insufficient_quota" : "upstream_error",
        code: String(error?.code ?? ""),
      },
    },
    { status, headers },
  )
}
