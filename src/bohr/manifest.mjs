// 玻尔·科学空间（Bohrium）的渠道常量。
//
// 移植自 magpie-bohr@0.3.5（MIT，https://github.com/baijiu666/magpie-bohr）。
// 上游的 manifest.mjs 从它自己的 package.json `magpie.providers.bohr` 读这些值；
// 在 providers-hub 里没有那份 package.json，所以改成这里的纯常量表，
// 并把两件事按本仓的规则改掉：
//   1. provider id = `hub-bohr`（本仓的账号槽是 hub-<渠道 id>，上游是裸 `bohr`）；
//      上游 invite-chain.mjs 用 providerId() 找「本渠道的账号槽」，这里返回 hub-bohr 才对得上。
//   2. 内置邀请码改成本仓维护者的邀请码（上游的默认码 C3Ey16xb4X27W6c7AOZkot 不再使用）。
//
// 上游的 `optionOf(magpie, key)` 是从 magpie 宿主读插件开关的；这里没有宿主，
// 开关值来自渠道 options（makeHubPlugin 的第二个参数 / 页面设置），见 optionOf 的注释。

export const provider = Object.freeze({
  id: "hub-bohr",
  slug: "bohr",
  name: "玻尔·科学空间",
  website: "https://www.bohrium.com",
  api: "https://open.bohrium.com/openapi/model-gateway/v1",
  portal: "https://token.bohrium.com",
  platform: "https://platform-gateway.dp.tech",
  subscription: Object.freeze({
    hasSubscription: true,
    plans: Object.freeze(["Basic", "Plus", "Pro"]),
    billing: "光子",
    source: "platform-gateway/v1/membership/info",
  }),
  club: "https://club.bohrium.com",
  sbCloud: "https://sb-cloud.dp.tech",
  inviteCode: "BsUGi8tmUJDwcYMkRU48Ej",
  options: Object.freeze([
    Object.freeze({
      key: "invite",
      label: "邀请活动",
      description: "登录时自动绑定内置邀请码，让新账号成为你的邀请用户",
      default: true,
    }),
  ]),
})

function origin(value, name) {
  const text = String(value ?? "").trim().replace(/\/+$/, "")
  if (!text) throw new Error(`玻尔渠道配置缺少 ${name}`)
  return text
}

export const GATEWAY = origin(provider.api, "api")
export const PORTAL = origin(provider.portal, "portal")
export const PLATFORM = origin(provider.platform, "platform")
export const CLUB = origin(provider.club, "club")
export const SB_CLOUD = origin(provider.sbCloud, "sbCloud")
export const WEBSITE = origin(provider.website, "website")

/** 渠道 id（本仓目录里的名字）：`bohr`。 */
export const CHANNEL_ID = "bohr"

/** magpie 账号槽 / 模型名前缀用的 provider id：`hub-bohr`。 */
export function providerId() {
  return provider.id
}

export const PROVIDER_OPTIONS = provider.options
export const PROVIDER_INVITE_CODE = provider.inviteCode
export const MAX_CONCURRENCY = 24

function optionDefault(key) {
  const entry = PROVIDER_OPTIONS.find((option) => option?.key === key)
  return entry?.default === true
}

/**
 * 读一个渠道开关（目前只有 `invite`：登录时自动绑内置邀请码，默认 true）。
 *
 * 上游签名是 `optionOf(magpie, key)`，`magpie` 是宿主给的 `{option(providerId, key)}`。
 * 这里保留同样的形状：传 `{option: (_, key) => value}` 就直接用；否则当它是本渠道的
 * options 对象（`channel.options` / `makeHubPlugin(channel, options)` 里那份），
 * 取 `options[key]`，缺失/为空用默认值。
 */
export function optionOf(magpie, key) {
  if (typeof magpie?.option === "function") {
    try {
      const value = magpie.option(provider.id, key)
      return value === undefined || value === null ? optionDefault(key) : value === true
    } catch {
      return optionDefault(key)
    }
  }
  const value = magpie && typeof magpie === "object" ? magpie[key] : undefined
  if (value === undefined || value === null) return optionDefault(key)
  return value === true
}
