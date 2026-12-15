import { GATEWAY_PATHS } from "./config.mjs"
import { GATEWAY } from "./manifest.mjs"
import { BohrError, ERROR_TEXT, errorResponse, gatewayKeyOf } from "./http.mjs"

const BODY_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"])

const SUPPORTED_PATHS = Object.values(GATEWAY_PATHS).filter((path) => path !== GATEWAY_PATHS.models)

const VIDEO_RESOLUTIONS = Object.freeze([
  [480, "480P"],
  [720, "720P"],
  [1080, "1080P"],
])

function videoResolutionOf(size) {
  const text = String(size ?? "").trim()
  if (!text) return ""
  if (/^\d{3,4}p$/i.test(text)) return text.toUpperCase()
  const match = /^(\d+)x(\d+)$/.exec(text)
  if (!match) return ""
  const edge = Math.min(Number(match[1]), Number(match[2]))
  if (!Number.isFinite(edge) || edge <= 0) return ""
  for (const [height, name] of VIDEO_RESOLUTIONS) {
    if (edge <= height) return name
  }
  return ""
}

function videoBodyOf(text) {
  let body
  try {
    body = JSON.parse(text)
  } catch {
    return null
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null
  if (body.resolution === undefined && body.size !== undefined) {
    const resolution = videoResolutionOf(body.size)
    if (resolution) body.resolution = resolution
  }
  delete body.size
  return JSON.stringify(body)
}

function supported(pathname, method) {
  for (const path of SUPPORTED_PATHS) {
    if (pathname.endsWith(path)) return true
    if (path === "/videos" && method === "GET" && /\/videos\/[^/]+(\/content)?$/.test(pathname)) return true
  }
  return false
}

function withSignIn(response) {
  if (response.status !== 401 && response.status !== 402) return response
  const headers = new Headers(response.headers)
  headers.set("X-Magpie-Sign-In", response.status === 402 ? "kept" : "expired")
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

function upstreamUrl(request) {
  const incoming = new URL(request.url)
  const base = new URL(GATEWAY)
  const prefix = base.pathname.replace(/\/+$/, "")
  let pathname = incoming.pathname
  if (prefix && pathname.startsWith(prefix)) pathname = pathname.slice(prefix.length)
  return `${base.origin}${prefix}${pathname}${incoming.search}`
}

export async function forward(request, { auth, signal } = {}) {
  const key = gatewayKeyOf(auth)
  if (!key) return errorResponse(new BohrError(ERROR_TEXT.signInExpired, { status: 401, signIn: "expired" }))
  const method = String(request.method ?? "POST").toUpperCase()
  const pathname = new URL(request.url).pathname
  if (!supported(pathname, method)) {
    return Response.json(
      { error: { message: `本插件不提供该接口：${method} ${pathname}`, type: "invalid_request_error" } },
      { status: 400 },
    )
  }
  const headers = new Headers()
  for (const name of ["content-type", "accept", "openai-beta", "anthropic-version", "anthropic-beta"]) {
    const value = request.headers.get(name)
    if (value) headers.set(name, value)
  }
  headers.set("authorization", `Bearer ${key}`)
  const init = { method, headers, signal }
  if (BODY_METHODS.has(method) && request.body) {
    if (method === "POST" && pathname.endsWith(GATEWAY_PATHS.videos)) {
      const text = await request.text()
      init.body = videoBodyOf(text) ?? text
    } else {
      init.body = request.body
      init.duplex = "half"
    }
  }
  const response = await fetch(upstreamUrl(request), init)
  return withSignIn(response)
}
