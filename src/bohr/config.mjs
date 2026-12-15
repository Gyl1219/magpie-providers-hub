import { CLUB, GATEWAY, PLATFORM, PORTAL, SB_CLOUD, WEBSITE } from "./manifest.mjs"

export const GATEWAY_PATHS = Object.freeze({
  models: "/models",
  chat: "/chat/completions",
  responses: "/responses",
  messages: "/messages",
  images: "/images/generations",
  imageEdits: "/images/edits",
  embeddings: "/embeddings",
  rerank: "/rerank",
  speech: "/audio/speech",
  videos: "/videos",
  systemone: "/systemone",
})

export const PORTAL_PATHS = Object.freeze({
  config: "/portal-config",
  overview: "/portal-api/overview",
  keys: "/portal-api/api-keys",
  keyReveal: (id) => `/portal-api/api-keys/${encodeURIComponent(id)}/reveal`,
  plans: "/portal-api/plans",
  requests: "/portal-api/requests",
})

export const PLATFORM_PATHS = Object.freeze({
  quota: "/platform-gateway/v1/benefits/quota/info",
  membership: "/platform-gateway/v1/membership/info",
  activateStatus: "/platform-gateway/v1/membership/activate_application_status",
  receivePhoton: "/platform-gateway/v1/membership/receive_photon",
  inviteRef: "/platform-gateway/v1/activity/invite/ref",
  inviteDetail: "/platform-gateway/v1/activity/invite/detail",
  inviteBind: "/platform-gateway/v1/activity/invite/bind",
  noviceList: "/platform-gateway/v1/novice_task/list",
  noviceDone: "/platform-gateway/v1/novice_task/done",
})

export const CLUB_PATHS = Object.freeze({
  tasks: "/api/plaza/tasks",
  claim: "/api/plaza/tasks/claim",
})

export const SB_CLOUD_PATHS = Object.freeze({
  queryEvents: "/api/v1/query-events",
})

export const SIGMA_PATHS = Object.freeze({
  models: "/bohrapi/v1/sigma-search/api/v1/scix/llm/models?tag=shrimp-brain-v2",
  desktopChat: "/bohrapi/v1/sigma-search/api/v1/scix/llm/chat/completions",
  clientActivity: "/bohrapi/v1/sigma-search/api/v1/scix/membership/client-activity?channel=scix-desktop",
  akList: "/bohrapi/v1/ak/list",
})

export const WEBSITE_PATHS = Object.freeze({
  academicWritingUpgradeReward: "/api/academic-writing/upgrade-reward",
})

export const OPENAPI_BASE = new URL(GATEWAY).origin

export function clubUrl(path) {
  return `${CLUB}${path.startsWith("/") ? "" : "/"}${path}`
}

export function sbCloudUrl(path) {
  return `${SB_CLOUD}${path.startsWith("/") ? "" : "/"}${path}`
}

export function websiteUrl(path) {
  return `${WEBSITE}${path.startsWith("/") ? "" : "/"}${path}`
}

export function sigmaUrl(path) {
  return websiteUrl(path)
}

export function gatewayUrl(path) {
  return `${GATEWAY}${path.startsWith("/") ? "" : "/"}${path}`
}

export function portalUrl(path) {
  return `${PORTAL}${path.startsWith("/") ? "" : "/"}${path}`
}

export function platformUrl(path) {
  return `${PLATFORM}${path.startsWith("/") ? "" : "/"}${path}`
}
