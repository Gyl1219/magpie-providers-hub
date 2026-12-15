import { GATEWAY_PATHS, SIGMA_PATHS, gatewayUrl, sigmaUrl } from "./config.mjs"
import { BohrError, ERROR_TEXT, gatewayRequest, readJson } from "./http.mjs"

const OPENAI_COMPATIBLE = "@ai-sdk/openai-compatible"

const TEXT_IN = Object.freeze({ text: true })
const TEXT_OUT = Object.freeze({ text: true })

function failureMessageOf(text, payload) {
  return String(payload?.error?.message ?? payload?.message ?? text ?? "").trim().slice(0, 300)
}

function capabilitiesOf(row) {
  const gateway = row?.gateway ?? {}
  const input = gateway.modalities?.input ?? []
  const image = row?.supports_image_in === true || input.includes("image")
  const reasoning = row?.supports_reasoning === true || gateway.reasoning?.supported === true
  const toolcall = gateway.capabilities?.tool_call === true
  return {
    capabilities: {
      reasoning,
      toolcall,
      attachment: image,
      input: { ...TEXT_IN, image },
      output: { ...TEXT_OUT },
    },
    reasoning,
    toolcall,
    image,
  }
}

function limitOf(row) {
  const context = Number(row?.context_length ?? row?.max_input_tokens ?? 0)
  const output = Number(row?.max_tokens ?? 0)
  const limit = {}
  if (Number.isFinite(context) && context > 0) limit.context = context
  if (Number.isFinite(output) && output > 0) limit.output = output
  return Object.keys(limit).length === 2 ? limit : null
}

function chatEntry(row) {
  const { capabilities, reasoning, toolcall } = capabilitiesOf(row)
  const entry = {
    id: row.id,
    name: String(row.display_name ?? row.name ?? row.id),
    reasoning,
    tool_call: toolcall,
    capabilities,
  }
  const limit = limitOf(row)
  if (limit) entry.limit = limit
  const levels = row?.gateway?.reasoning?.effort?.levels
  if (reasoning && Array.isArray(levels) && levels.length > 0) {
    entry.variants = Object.fromEntries(levels.map((level) => [String(level), {}]))
  }
  return entry
}

function imageEntry(row) {
  return {
    id: row.id,
    name: String(row.display_name ?? row.name ?? row.id),
    api: { id: row.id, url: GATEWAY_PATHS.images, npm: OPENAI_COMPATIBLE },
    capabilities: { reasoning: false, toolcall: false, input: { ...TEXT_IN }, output: { image: true, text: false } },
    modalities: { output: ["image"] },
  }
}

function videoEntry(row) {
  return {
    id: row.id,
    name: String(row.display_name ?? row.name ?? row.id),
    api: { id: row.id, url: GATEWAY_PATHS.videos, npm: OPENAI_COMPATIBLE },
    capabilities: { reasoning: false, toolcall: false, input: { ...TEXT_IN }, output: { video: true, text: false } },
    modalities: { output: ["video"] },
  }
}

function audioEntry(row) {
  return {
    id: row.id,
    name: String(row.display_name ?? row.name ?? row.id),
    api: { id: row.id, url: GATEWAY_PATHS.speech, npm: OPENAI_COMPATIBLE },
    capabilities: { reasoning: false, toolcall: false, input: { ...TEXT_IN }, output: { audio: true, text: false } },
    modalities: { output: ["audio"] },
  }
}

function embeddingEntry(row) {
  return {
    id: row.id,
    name: String(row.display_name ?? row.name ?? row.id),
    api: { id: row.id, url: GATEWAY_PATHS.embeddings, npm: OPENAI_COMPATIBLE },
    capabilities: { reasoning: false, toolcall: false, input: { ...TEXT_IN }, output: { embedding: true, text: false } },
  }
}

function rerankEntry(row) {
  return {
    id: row.id,
    name: String(row.display_name ?? row.name ?? row.id),
    api: { id: row.id, url: GATEWAY_PATHS.rerank, npm: OPENAI_COMPATIBLE },
    capabilities: { reasoning: false, toolcall: false, input: { ...TEXT_IN }, output: { rerank: true, text: false } },
  }
}

function decisionEntry(row) {
  return {
    id: row.id,
    name: String(row.display_name ?? row.name ?? row.id),
    api: { id: row.id, url: GATEWAY_PATHS.systemone, npm: OPENAI_COMPATIBLE },
    capabilities: { reasoning: false, toolcall: false, input: { ...TEXT_IN }, output: { text: false } },
    decides: true,
  }
}

function protocolsOf(row) {
  return Array.isArray(row?.protocols) ? row.protocols.map(String) : []
}

function normalize(value) {
  return String(value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "")
}

const RATE_ALIASES = Object.freeze({ deepseekv4pro: "deepseek-v4-pro-0813" })

const MULTIPLIER_TTL_MS = 600_000
const CATALOG_TTL_MS = 600_000
const CACHE_LIMIT = 64
const MULTIPLIER_CACHE = new Map()
const CATALOG_CACHE = new Map()
const MULTIPLIER_IN_FLIGHT = new Map()
const CATALOG_IN_FLIGHT = new Map()

export function clearMultiplierCache() {
  MULTIPLIER_CACHE.clear()
  CATALOG_CACHE.clear()
}

function cachedValue(cache, key, ttl) {
  const entry = cache.get(key)
  if (!entry) return null
  if (Date.now() - entry.at >= ttl) {
    cache.delete(key)
    return null
  }
  return entry.value
}

function rememberValue(cache, key, value) {
  cache.delete(key)
  cache.set(key, { at: Date.now(), value })
  while (cache.size > CACHE_LIMIT) {
    cache.delete(cache.keys().next().value)
  }
}

function abortErrorOf(signal) {
  return signal?.reason ?? new DOMException("The operation was aborted.", "AbortError")
}

function sharedRequest(map, key, run, signal) {
  if (signal?.aborted) return Promise.reject(abortErrorOf(signal))
  let entry = map.get(key)
  if (!entry) {
    const controller = new AbortController()
    entry = { controller, waiters: 0, promise: null }
    entry.promise = Promise.resolve()
      .then(() => run(controller.signal))
      .finally(() => {
        if (map.get(key) === entry) map.delete(key)
      })
    entry.promise.catch(() => {})
    map.set(key, entry)
  }
  entry.waiters += 1
  return new Promise((resolve, reject) => {
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      entry.waiters -= 1
      if (entry.waiters <= 0) {
        if (map.get(key) === entry) map.delete(key)
        entry.controller.abort(signal?.reason)
      }
      reject(abortErrorOf(signal))
    }
    const cleanup = () => signal?.removeEventListener?.("abort", onAbort)
    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener("abort", onAbort, { once: true })
    }
    entry.promise.then(
      (value) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      },
    )
  })
}

async function catalogRows(key, cacheKey, { signal } = {}) {
  const cached = cachedValue(CATALOG_CACHE, cacheKey, CATALOG_TTL_MS)
  if (cached) return cached
  return sharedRequest(
    CATALOG_IN_FLIGHT,
    cacheKey,
    async (sharedSignal) => {
      const response = await gatewayRequest(gatewayUrl(GATEWAY_PATHS.models), { key, method: "GET", signal: sharedSignal })
      const { text, payload } = await readJson(response)
      if (!response.ok) {
        const signIn = response.status === 401 ? "expired" : ""
        throw new BohrError(failureMessageOf(text, payload) || "模型目录读取失败", { status: response.status, signIn })
      }
      const rows = Array.isArray(payload?.data) ? payload.data : []
      if (rows.length === 0) throw new BohrError("模型目录为空", { status: 502 })
      rememberValue(CATALOG_CACHE, cacheKey, rows)
      return rows
    },
    signal,
  )
}

export async function multiplierMap(auth, { signal } = {}) {
  const token = String(auth?.refresh ?? "").trim()
  if (!token) return new Map()
  const cached = cachedValue(MULTIPLIER_CACHE, token, MULTIPLIER_TTL_MS)
  if (cached) return cached
  return sharedRequest(
    MULTIPLIER_IN_FLIGHT,
    token,
    async (sharedSignal) => {
      try {
        const response = await fetch(sigmaUrl(SIGMA_PATHS.models), {
          headers: { authorization: `Bearer ${token}`, accept: "application/json" },
          signal: sharedSignal,
        })
        if (!response.ok) return new Map()
        const payload = await response.json()
        const rows = Array.isArray(payload?.data) ? payload.data : []
        const map = new Map()
        for (const row of rows) {
          const presentation = row?.presentation ?? {}
          if (presentation.visible === false) continue
          const multiplier = Number(presentation.usageMultiplier)
          if (!Number.isFinite(multiplier) || multiplier <= 0) continue
          const keys = [row?.id, presentation.name, row?.name, RATE_ALIASES[normalize(presentation.name)]]
          for (const key of keys) {
            const norm = normalize(key)
            if (norm) map.set(norm, multiplier)
          }
        }
        rememberValue(MULTIPLIER_CACHE, token, map)
        return map
      } catch (error) {
        if (error?.name === "AbortError") throw error
        return new Map()
      }
    },
    signal,
  )
}

function rateOf(map, entry) {
  if (map.size === 0) return null
  for (const key of [entry.id, entry.name].map(normalize)) {
    if (key && map.has(key)) return map.get(key)
  }
  return null
}

export function entryOf(row) {
  const protocols = protocolsOf(row)
  if (protocols.includes("chat")) return chatEntry(row)
  if (protocols.includes("images")) return imageEntry(row)
  if (protocols.includes("videos")) return videoEntry(row)
  if (protocols.includes("audio")) return audioEntry(row)
  if (protocols.includes("embeddings")) return embeddingEntry(row)
  if (protocols.includes("rerank")) return rerankEntry(row)
  if (protocols.includes("decision")) return decisionEntry(row)
  return null
}

export async function listModels({ auth, signal } = {}) {
  const key = String(auth?.access ?? "").trim()
  if (!key) throw new BohrError(ERROR_TEXT.keyMissing, { status: 401, signIn: "expired" })
  const refresh = String(auth?.refresh ?? "").trim()
  const catalogKey = `${key}\u0000${refresh}`
  const [rows, multipliers] = await Promise.all([
    catalogRows(key, catalogKey, { signal }),
    multiplierMap(auth, { signal }),
  ])
  const models = {}
  for (const row of rows) {
    const id = String(row?.id ?? "").trim()
    if (!id) continue
    const entry = entryOf({ ...row, id })
    if (!entry) continue
    if (protocolsOf(row).includes("chat")) {
      const rate = rateOf(multipliers, entry)
      if (rate !== null) entry.rate = rate
    }
    models[id] = entry
  }
  if (Object.keys(models).length === 0) {
    CATALOG_CACHE.delete(catalogKey)
    throw new BohrError("模型目录没有可用条目", { status: 502 })
  }
  return models
}
