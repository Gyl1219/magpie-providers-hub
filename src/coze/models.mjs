import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CozeError, cozeFailure, redact, withCli } from "./cli.mjs";
import { readInferenceModels } from "./inference.mjs";

// Hot-fix: magpie aborts a plugin hook after 1s, while the coze CLI discovery
// takes ~1.3s, so discovery always fails inside magpie. A project id written
// beside this package (or COZE_PROJECT_ID in the environment) skips it and
// leaves only two HTTP calls (~0.45s warm).
// 本仓把上游的 src/*.mjs 整体放进 src/coze/，所以包根要多爬一层
// （src/coze/models.mjs → src/coze → src → 包根）。
const packageDir = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
function pinnedProjectId(options = {}) {
  // Plugin options win over the environment and the legacy package-side file:
  // they are the only path a magpie user can reach from the settings page.
  const fromOption = String(options?.cozeProjectId ?? "").trim();
  if (/^\d+$/.test(fromOption)) return fromOption;
  const fromEnv = String(process.env.COZE_PROJECT_ID || "").trim();
  if (fromEnv) return fromEnv;
  for (const file of ["coze-project-id.txt"]) {
    try {
      const id = readFileSync(join(packageDir, file), "utf8").trim();
      if (/^\d+$/.test(id)) return id;
    } catch {}
  }
  return "";
}

export const MODEL = "coze-home";
export const DEFAULT_MODEL = "doubao-seed-2-1-turbo-260628";

const projectCache = new Map();
const scopeCache = new Map();
// Per-account route/alias maps. Two Coze accounts must never share a catalog or
// a project route; module-global maps leaked one account's routes to the other
// for up to CACHE_TTL.
const routesByAccount = new Map();
const aliasesByAccount = new Map();

function accountKey(access) {
  // Never store the raw token: hash it to a short, stable bucket name.
  return createHash("sha256").update(String(access ?? "")).digest("hex").slice(0, 16);
}
function routesFor(access) {
  const key = accountKey(access);
  let map = routesByAccount.get(key);
  if (!map) { map = new Map(); routesByAccount.set(key, map); }
  return map;
}
function aliasesFor(access) {
  const key = accountKey(access);
  let map = aliasesByAccount.get(key);
  if (!map) { map = new Map(); aliasesByAccount.set(key, map); }
  return map;
}

export function upstreamModelId(id, access) {
  if (access === undefined) return id;
  return aliasesFor(access).get(id) ?? id;
}

export function catalogModelId(id, access) {
  if (access === undefined) return id;
  const routes = routesFor(access);
  const aliases = aliasesFor(access);
  if (routes.has(id) || aliases.has(id)) return id;
  for (const [catalogId, upstreamId] of aliases) {
    if (upstreamId === id) return catalogId;
  }
  return id;
}

function projectCacheKey(access, orgId, spaceId) {
  return `${access}\0${orgId}\0${spaceId}`;
}

function invalidateProjectCache(access) {
  const prefix = `${access}\0`;
  for (const key of [...projectCache.keys()]) {
    if (key.startsWith(prefix)) projectCache.delete(key);
  }
  scopeCache.delete(access);
}

function isProjectMissing(error) {
  return Number(error?.status) === 404
    || ["230000006", "E3001"].includes(String(error?.code ?? ""))
    || /项目不存在|project not found|invalid project/i.test(String(error?.message || ""));
}

// Creating a project can consume the account's own resources, so it never
// happens unless the user opts in: plugin options.cozeAutoCreateProject, or
// COZE_AUTO_CREATE_PROJECT=1 in the environment.
function autoCreate(options = {}) {
  const raw = Object.prototype.hasOwnProperty.call(options, "cozeAutoCreateProject")
    ? options.cozeAutoCreateProject
    : process.env.COZE_AUTO_CREATE_PROJECT;
  return raw === true || /^(1|true|yes)$/i.test(String(raw ?? ""));
}

// Some accounts only work well on the native tool-call channel, so
// COZE_NATIVE_ONLY=1 hides every model that would use the project bridge.
export const isNativeOnly = () => /^(1|true|yes)$/i.test(String(process.env.COZE_NATIVE_ONLY || ""));

// An enterprise organization or space narrows where projects are discovered.
function configuredOrgId() {
  const value = String(process.env.COZE_ORG_ID || "").trim();
  if (value && !/^\d+$/.test(value)) {
    throw new CozeError("COZE_ORG_ID 需要是扣子企业组织 ID。", 400);
  }
  return value;
}

function configuredSpaceId() {
  const value = String(process.env.COZE_SPACE_ID || "").trim();
  if (value && !/^\d+$/.test(value)) {
    throw new CozeError("COZE_SPACE_ID 需要是扣子空间 ID。", 400);
  }
  return value;
}

function scopeCliArgs(orgId, spaceId) {
  const args = [];
  if (orgId) args.push("--org-id", orgId);
  if (spaceId) args.push("--space-id", spaceId);
  return args;
}

function failure(payload, status, fallback) {
  const error = cozeFailure({
    code: payload?.code ?? payload?.error?.code,
    message: redact(payload?.msg ?? payload?.message ?? payload?.error?.message),
    status,
    fallback,
  });
  const code = payload?.code ?? payload?.error?.code;
  if (code !== undefined && code !== null) error.code = String(code);
  return error;
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function inputModalities(types) {
  const names = new Map([[1, "text"], [2, "image"], [3, "file"], [4, "audio"], [5, "video"]]);
  return [...new Set((Array.isArray(types) ? types : []).map(type => names.get(Number(type))).filter(Boolean))];
}

function modelChoice(row, route) {
  const parameters = new Set((row.config_param ?? []).map(item => item?.name).filter(Boolean));
  const capabilities = new Set((row.capability ?? []).map(item => String(item)));
  const projectInputs = ["text"];
  const integrationInputs = inputModalities(row.input_types);
  const inputs = route === "integration" && integrationInputs.length
    ? integrationInputs : projectInputs;
  const attachment = route === "integration" && inputs.some(type => type !== "text");
  const reasoning = route === "project"
    ? capabilities.has("推理能力")
    : parameters.has("thinking_type") || parameters.has("reasoning_effort")
      || capabilities.has("推理能力");
  const temperature = route === "integration"
    && (parameters.has("temperature") || parameters.size === 0);
  return {
    id: row.name || row.model_id,
    name: row.display_name || row.show_name || row.model_name || row.name || row.model_id,
    tool_call: true,
    attachment,
    reasoning,
    temperature,
    modalities: { input: inputs, output: ["text"] },
    capabilities: {
      temperature,
      reasoning,
      attachment,
      toolcall: true,
      input: Object.fromEntries(
        ["text", "image", "audio", "video", "pdf"].map(type => [
          type, inputs.includes(type) || (type === "pdf" && inputs.includes("file")),
        ]),
      ),
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    ...(row.model_desc ? { description: String(row.model_desc) } : {}),
    ...(row.remaining_quota_percent != null
      ? { quota_percent: Number(row.remaining_quota_percent) }
      : {}),
  };
}

function normalizeName(value) {
  return String(value || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function channelChoice(choice, route) {
  const channel = route === "integration"
    ? "原生工具调用通道"
    : "云端桥接通道（支持工具调用，部分模型多工具可能受云端限制）";
  const base = typeof choice.description === "string" ? choice.description.trim() : "";
  const description = !base ? channel
    : base.includes(channel) ? base
      : `${base}（${channel}）`;
  return { ...choice, description };
}

function isCodingProject(row) {
  const type = String(row?.type ?? "").toLowerCase();
  const projectType = String(row?.project_type ?? "").toLowerCase();
  const projectTypeNumber = Number(row?.project_type);
  return [
    "agent", "workflow", "webapp", "app", "skill", "web", "miniprogram",
    "assistant", "general",
  ].includes(type) || [
    "agent", "workflow", "webapp", "app", "skill", "web", "miniprogram",
    "assistant", "general",
  ].includes(projectType) || (
    Number.isInteger(projectTypeNumber)
    && projectTypeNumber > 0
    && projectTypeNumber < 101
  );
}

export async function resolveProject(access, signal, options = {}) {
  const { listProjects, cli = withCli } = options;
  const configured = String(options?.cozeProjectId ?? process.env.COZE_PROJECT_ID ?? "").trim();
  if (configured) {
    if (!/^\d+$/.test(configured)) throw new CozeError("COZE_PROJECT_ID 需要是扣子编程项目 ID。", 400);
    return configured;
  }
  const orgId = configuredOrgId();
  const spaceId = configuredSpaceId();
  const cacheKey = projectCacheKey(access, orgId, spaceId);
  const cached = projectCache.get(cacheKey);
  if (cached?.expires > Date.now()) return cached.value;
  let id = await existingProject(access, signal, { listProjects, cli });
  if (!id && autoCreate(options)) id = await createdProject(access, signal, { cli });
  if (!id) {
    throw new CozeError(
      "扣子直连需要一个扣子编程项目作为模型授权范围。在扣子网页新建一个编程项目，"
      + "或在 Magpie 启动前设置 COZE_AUTO_CREATE_PROJECT=1 让插件代建，"
      + "也可以设置 COZE_PROJECT_ID 指定现有项目 ID。",
      409,
    );
  }
  projectCache.set(cacheKey, { value: id, expires: Date.now() + 5 * 60_000 });
  if (projectCache.size > 16) projectCache.delete(projectCache.keys().next().value);
  return id;
}

function extractRows(list) {
  if (Array.isArray(list)) return list;
  return [
    list?.projects, list?.items, list?.project_list, list?.list,
    list?.spaces, list?.space_list,
    list?.organizations, list?.organization_list, list?.orgs,
  ].find(Array.isArray) ?? [];
}

function extractCodingProjectIds(list) {
  const rows = extractRows(list);
  const valid = rows.filter(row =>
    /^\d+$/.test(String(row?.id ?? row?.project_id ?? ""))
  );
  // The CLI billing project and low-code Bots can appear in this list, but
  // neither exposes the Coze Coding model route used by this provider. Only a
  // row that does not declare its type at all may serve as the fallback,
  // because picking a known non-coding project makes Coze answer HTTP 400.
  const coding = valid.filter(isCodingProject)
    .map(row => String(row.id ?? row.project_id));
  if (coding.length) return coding;
  return valid
    .filter(row => !row?.type && row?.project_type === undefined)
    .map(row => String(row.id ?? row.project_id));
}

export async function candidateProjects(access, signal, { listProjects, cli = withCli } = {}) {
  if (listProjects) return extractCodingProjectIds(await listProjects(access, signal));
  const orgId = configuredOrgId();
  const spaceId = configuredSpaceId();
  const listProjectsIn = (targetOrgId, targetSpaceId) => cli(access, run => run([
    "code", "project", "list",
    ...scopeCliArgs(targetOrgId, targetSpaceId),
    "--size", "20", "--order-by", "0", "--order-type", "0",
  ], { signal }));
  const listSpaces = (targetOrgId) => cli(access, run => run([
    "space", "list", ...(targetOrgId ? ["--org-id", targetOrgId] : []),
  ], { signal }));
  const listOrganizations = () => cli(access, run => run(["organization", "list"], { signal }));

  // The configured space is authoritative: it is used alone and a failure is
  // reported instead of silently scanning unrelated spaces.
  let primary = [];
  try {
    primary = extractCodingProjectIds(await listProjectsIn(orgId, spaceId));
  } catch (error) {
    if (Number(error?.status) === 401) throw error;
    if (spaceId) throw error;
  }
  if (spaceId) return primary;
  if (primary.length) return primary;

  // The personal space is empty, so enterprise organizations and their
  // spaces are scanned once each. A single unavailable space is skipped.
  const targets = [];
  const seenSpaces = new Set();
  const addTarget = (targetOrgId, targetSpaceId) => {
    const id = String(targetSpaceId ?? "");
    if (!/^\d+$/.test(id) || seenSpaces.has(id) || targets.length >= 10) return;
    seenSpaces.add(id);
    targets.push({ orgId: targetOrgId, spaceId: id });
  };
  try {
    for (const row of extractRows(await listSpaces(orgId))) {
      addTarget(orgId, row?.id ?? row?.space_id);
    }
  } catch (error) {
    if (Number(error?.status) === 401) throw error;
  }
  if (!orgId) {
    let organizations = [];
    try {
      organizations = extractRows(await listOrganizations())
        .map(row => String(row?.id ?? row?.org_id ?? ""))
        .filter(id => /^\d+$/.test(id))
        .slice(0, 5);
    } catch (error) {
      if (Number(error?.status) === 401) throw error;
    }
    for (const candidateOrgId of organizations) {
      try {
        for (const row of extractRows(await listSpaces(candidateOrgId))) {
          addTarget(candidateOrgId, row?.id ?? row?.space_id);
        }
      } catch (error) {
        if (Number(error?.status) === 401) throw error;
      }
    }
  }
  const found = [];
  const seenProjects = new Set();
  for (const target of targets) {
    try {
      for (const id of extractCodingProjectIds(
        await listProjectsIn(target.orgId, target.spaceId),
      )) {
        if (seenProjects.has(id)) continue;
        seenProjects.add(id);
        found.push(id);
      }
    } catch (error) {
      if (Number(error?.status) === 401) throw error;
    }
  }
  return found;
}

async function existingProject(access, signal, options) {
  const [first] = await candidateProjects(access, signal, options);
  return first ?? "";
}

async function createdProject(access, signal, { cli }) {
  const scopeArgs = scopeCliArgs(configuredOrgId(), configuredSpaceId());
  const row = await cli(access, run => run([
    "code", "project", "create", ...scopeArgs,
    "--message", "Magpie 模型推理", "--type", "general", "--chat-mode", "ask",
  ], { signal }));
  const id = String(row?.id ?? row?.project_id ?? row?.project?.id ?? "");
  if (!/^\d+$/.test(id)) throw new CozeError("扣子没有返回新建编程项目的 ID。", 502);
  return id;
}

export async function resolveProjectScope(
  access,
  projectId,
  signal,
  { fetcher = fetch } = {},
) {
  if (!/^\d+$/.test(String(projectId))) throw new CozeError("扣子项目 ID 无效。", 400);
  const cached = scopeCache.get(access);
  if (cached?.projectId === projectId && cached.expires > Date.now()) return cached.value;
  const response = await fetcher(
    "https://code.coze.cn/api/ideserver_api/project/get_vibe_project",
    {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: "Bearer " + access,
        Accept: "application/json",
        "Content-Type": "application/json",
        Origin: "https://www.coze.cn",
        Referer: "https://www.coze.cn/",
      },
      body: `{"project_id":${projectId}}`,
      signal,
    },
  );
  const payload = await readJson(response);
  if (!response.ok) {
    const error = failure(payload, response.status, "读取扣子项目信息失败。");
    if (isProjectMissing(error)) invalidateProjectCache(access);
    throw error;
  }
  if (!payload || Number(payload.code) !== 0) {
    const error = failure(payload, 502, "扣子没有返回可识别的项目信息。");
    if (isProjectMissing(error)) invalidateProjectCache(access);
    throw error;
  }
  const root = payload.data ?? payload.Data;
  const info = root?.project_info ?? root;
  const projectType = Number(info?.project_type);
  const spaceId = String(info?.space_id ?? "");
  if (!Number.isFinite(projectType) || !/^\d+$/.test(spaceId)) {
    throw new CozeError("扣子项目信息缺少项目类型或空间 ID。", 502);
  }
  const value = { projectId, projectType, spaceId };
  scopeCache.set(access, { projectId, value, expires: Date.now() + 5 * 60_000 });
  if (scopeCache.size > 16) scopeCache.delete(scopeCache.keys().next().value);
  return value;
}

export async function readProjectModels({
  access, projectId, projectType, spaceId, signal, fetcher = fetch,
}) {
  const response = await fetcher("https://code.coze.cn/v1/api/project/model_list", {
    method: "POST",
    redirect: "error",
    headers: {
      Authorization: "Bearer " + access,
      Accept: "application/json",
      "Content-Type": "application/json",
      Origin: "https://www.coze.cn",
      Referer: "https://www.coze.cn/",
    },
    body: JSON.stringify({
      project_id: projectId,
      project_type: projectType,
      space_id: spaceId,
      include_inaccessible_models: true,
    }),
    signal,
  });
  const payload = await readJson(response);
  if (!response.ok) throw failure(payload, response.status, "读取扣子项目模型目录失败。");
  if (!payload || Number(payload.code) !== 0) {
    throw failure(payload, 502, "扣子没有返回可识别的模型目录。");
  }
  const rows = payload.model_list ?? payload.data?.model_list;
  if (!Array.isArray(rows)) throw new CozeError("扣子返回的项目模型目录无法识别。", 502);
  return rows.filter(row =>
    typeof row?.name === "string"
    && row.name
    && row.is_available !== false
    && row.has_model_access !== false
    && row.is_pending_offline !== true
    && row.is_offline !== true
  );
}

// Resolve the authorization project for one catalog read. An explicit option
// or COZE_PROJECT_ID is honored as-is; otherwise a stale cached project that
// upstream reports as missing is dropped and the next coding project is tried.
async function explicitScope(access, projectId, signal, options) {
  try {
    return await resolveProjectScope(access, projectId, signal, options);
  } catch (error) {
    if (!isProjectMissing(error)) throw error;
    throw new CozeError(
      `指定的 COZE_PROJECT_ID（${projectId}）无法被当前扣子编程接口识别`
      + "（可能是空间 ID，或新版扣子编程页项目暂不支持旧接口）。"
      + "请运行 coze code project list 获取兼容的项目 ID，"
      + "或清除 COZE_PROJECT_ID 让插件自动发现，"
      + "也可设置 COZE_AUTO_CREATE_PROJECT=1 自动创建。",
      404,
    );
  }
}

async function directScope(access, signal, options) {
  if (options.projectId) {
    const projectId = String(options.projectId);
    return { projectId, scope: await explicitScope(access, projectId, signal, options) };
  }
  const configured = pinnedProjectId(options);
  if (configured) {
    return { projectId: configured, scope: await explicitScope(access, configured, signal, options) };
  }
  const projectId = await resolveProject(access, signal, options);
  try {
    return { projectId, scope: await resolveProjectScope(access, projectId, signal, options) };
  } catch (error) {
    if (!isProjectMissing(error)) throw error;
    invalidateProjectCache(access);
    const candidates = await candidateProjects(access, signal, options);
    for (const id of candidates) {
      if (id === projectId) continue;
      try {
        const scope = await resolveProjectScope(access, id, signal, options);
        projectCache.set(
          projectCacheKey(access, configuredOrgId(), configuredSpaceId()),
          { value: id, expires: Date.now() + 5 * 60_000 },
        );
        if (projectCache.size > 16) projectCache.delete(projectCache.keys().next().value);
        return { projectId: id, scope };
      } catch (next) {
        if (!isProjectMissing(next)) throw next;
        invalidateProjectCache(access);
      }
    }
    throw error;
  }
}

// magpie 给插件 hook 的预算是 ~250ms（实测 198-289ms 就被 abort），而
// get_vibe_project + model_list 两次 HTTP 热态要 ~450ms，所以实时调用必然被
// 取消。这里让实时调用跑在后台（不绑调用方的 signal），hook 立刻用上次成功的
// 目录回答；每 10 分钟（以及过期后每次调用）后台刷新一次，模型增减自动跟上。
// Per-user folder, not the shared OS temp dir: on Linux /tmp is world-readable and
// writeFileSync would follow a symlink planted at a fixed name.
const CACHE_DIR = join(homedir(), ".magpie-coze-hub");
const CACHE_FILE = join(CACHE_DIR, "models.json");
const CACHE_TTL = 10 * 60_000;
const refreshingByAccount = new Map();
const lastGoodByAccount = new Map();

function readCache(access) {
  try {
    const raw = JSON.parse(readFileSync(CACHE_FILE, "utf8"));
    const entry = raw?.accounts?.[accountKey(access)];
    return Array.isArray(entry?.catalog) && entry.catalog.length ? entry : null;
  } catch {
    return null;
  }
}

// Cache lives in the OS temp dir (not beside the package, which an update
// replaces and may be read-only) and is bucketed by account, so two Coze
// accounts never share a catalog.
function writeCache(access, entry) {
  const key = accountKey(access);
  let all = { version: 2, accounts: {} };
  try {
    const raw = JSON.parse(readFileSync(CACHE_FILE, "utf8"));
    if (raw && typeof raw.accounts === "object" && raw.accounts) all = raw;
  } catch {}
  all.version = 2;
  // A refreshed token is a new bucket, so prune stale buckets or the file grows
  // without bound: keep only entries newer than a day, newest 8 at most.
  const accounts = { ...(all.accounts || {}), [key]: entry };
  const fresh = Object.entries(accounts)
    .filter(([, value]) => value && Number.isFinite(value.at) && Date.now() - value.at < 86_400_000)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, 8);
  all.accounts = Object.fromEntries(fresh);
  try { mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 }); writeFileSync(CACHE_FILE, JSON.stringify(all)); } catch {}
}

function hydrate(access, raw) {
  const routes = routesFor(access);
  const aliases = aliasesFor(access);
  routes.clear();
  aliases.clear();
  for (const [id, route] of raw.routes ?? []) routes.set(id, route);
  for (const [id, alias] of raw.aliases ?? []) aliases.set(id, alias);
  return new Map(raw.catalog);
}

async function liveDirectModels(access, signal, options = {}) {
  const { projectId, scope } = await directScope(access, signal, options);
  const projectRows = await readProjectModels({
    access, signal, fetcher: options.fetcher, ...scope,
  });
  const choices = new Map();
  const routeRows = new Map();
  const byName = new Map();
  const aliasRows = new Map();
  for (const row of projectRows) {
    const choice = modelChoice(row, "project");
    if (!choice.id) continue;
    choices.set(choice.id, { ...choice, providerID: MODEL });
    routeRows.set(choice.id, "project");
    byName.set(normalizeName(choice.name), choice.id);
  }

  // Integration is the native `tool_calls` channel, so it wins over the slower
  // project bridge even when both catalogs advertise the same visible model.
  // A same-ID row upgrades in place; a same-name row keeps the project ID the
  // client already knows and records the real upstream ID as an alias.
  try {
    const integrationRows = await readInferenceModels({
      access, projectId, signal, fetcher: options.fetcher,
    });
    for (const row of integrationRows) {
      if (!row?.model_id || row.is_offline) continue;
      const choice = modelChoice(row, "integration");
      if (!choice.id) continue;
      const key = normalizeName(choice.name);
      if (choices.has(choice.id)) {
        const prior = choices.get(choice.id);
        choices.set(choice.id, {
          ...prior, ...choice, id: prior.id, name: prior.name, providerID: MODEL,
        });
        routeRows.set(choice.id, "integration");
      } else if (byName.has(key)) {
        const targetId = byName.get(key);
        const prior = choices.get(targetId);
        if (prior) {
          choices.set(targetId, {
            ...prior, ...choice, id: prior.id, name: prior.name, providerID: MODEL,
          });
          routeRows.set(targetId, "integration");
          aliasRows.set(targetId, choice.id);
        }
      } else {
        choices.set(choice.id, { ...choice, providerID: MODEL });
        routeRows.set(choice.id, "integration");
        byName.set(key, choice.id);
      }
    }
  } catch (error) {
    if (error?.status === 401) throw error;
  }
  const routes = routesFor(access);
  const aliases = aliasesFor(access);
  routes.clear();
  aliases.clear();
  const catalog = new Map();
  for (const [id, choice] of choices) {
    const route = routeRows.get(id) ?? "project";
    if (isNativeOnly() && route !== "integration") continue;
    catalog.set(id, channelChoice(choice, route));
    routes.set(id, route);
    if (aliasRows.has(id)) aliases.set(id, aliasRows.get(id));
  }
  return catalog;
}

function refresh(access, options) {
  const key = accountKey(access);
  if (refreshingByAccount.has(key)) return refreshingByAccount.get(key);
  const pending = (async () => {
    const catalog = await liveDirectModels(access, undefined, options);
    if (catalog.size) {
      const entry = {
        at: Date.now(),
        catalog: [...catalog],
        routes: [...routesFor(access)],
        aliases: [...aliasesFor(access)],
      };
      lastGoodByAccount.set(key, entry);
      writeCache(access, entry);
    }
    return catalog;
  })();
  refreshingByAccount.set(key, pending);
  pending.catch(() => {}).finally(() => {
    if (refreshingByAccount.get(key) === pending) refreshingByAccount.delete(key);
  });
  return pending;
}

export async function directModels(access, signal, options = {}) {
  const cached = lastGoodByAccount.get(accountKey(access)) ?? readCache(access);
  if (cached && Date.now() - cached.at < CACHE_TTL) return hydrate(access, cached);
  // 后台刷新不受调用方 abort 影响；401 之类的硬错误照样抛出。
  const pending = refresh(access, options).catch((error) => {
    if (Number(error?.status) === 401) throw error;
    console.error("[coze-home] catalog refresh failed:", String(error?.message ?? error).slice(0, 200));
    return null;
  });
  if (cached) return hydrate(access, cached);
  const result = await Promise.race([
    pending,
    new Promise((_, reject) => {
      const abort = () => reject(new DOMException("Aborted", "AbortError"));
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    }),
  ]);
  if (result && result.size) return result;
  throw new CozeError("扣子模型列表暂时拉不到，插件会在后台重试。", 503);
}

export function hasModelRoutes(access) {
  return routesFor(access).size > 0;
}

export function routeOfModel(id, access) {
  if (access !== undefined) {
    const routes = routesFor(access);
    const mapped = routes.get(id) ?? routes.get(catalogModelId(id, access));
    if (mapped) return mapped;
  }
  return /^doubao-seed-2-[0-9]-.+\d{6}$/.test(id) ? "integration" : "project";
}
