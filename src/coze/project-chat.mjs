import { createHash, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { CozeError, cozeFailure, errorBody } from "./cli.mjs";
import { createToolCallParser, createToolTag, toolInstructions } from "./tool-protocol.mjs";
import { withUsageCredit } from "../shared.mjs";

const CODE_ORIGIN = "https://code.coze.cn";
const WEB_ORIGIN = "https://www.coze.cn";
const PROJECT_API = "/v1/api/project";
// The values mirror the ConversationMode enum of @coze/cli. Ask is the
// default because it is the least likely to start a cloud sandbox tool.
const CHAT_MODES = Object.freeze([
  { name: "agent", value: 0 },
  { name: "ask", value: 1 },
  { name: "dangerous_confirm", value: 2 },
  { name: "plan", value: 4 },
]);
const DEFAULT_CHAT_MODE = CHAT_MODES[1];
const FRONTIER_AID = "1008033";
const TEMP_TITLE = "Magpie 临时推理";
const CLEANUP_DELAYS = [0, 150, 500, 1_000];
const DEFAULT_AGENT_TOOLS = Object.freeze({
  enable_image_gen: false,
  enable_web_search: false,
});
const AGENT_TOOLS_TTL = 10 * 60_000;
const MAX_IDLE_SESSIONS = 4;

const devices = new Map();
const agentToolsCache = new Map();
const idleSessions = [];
const pendingDeletes = new Set();
let exitHookInstalled = false;

function debugEnabled() {
  return /^(1|true|yes)$/i.test(String(process.env.COZE_DEBUG || ""));
}

/**
 * Resolve the project conversation mode from an explicit option, the
 * COZE_CHAT_MODE environment variable, or the automatic policy.
 * @param override - the mode passed to projectReply, if any.
 * @param options - toolsActive selects agent (never dangerous_confirm) for auto mode.
 * @returns the mode name and the numeric value sent to Coze.
 */
export function resolveChatMode(override, options = {}) {
  const toolsActive = options?.toolsActive === true;
  const explicit = override === undefined || override === null
    ? "" : String(override).trim();
  const raw = explicit || String(process.env.COZE_CHAT_MODE || "").trim() || DEFAULT_CHAT_MODE.name;
  const lowered = raw.toLowerCase();
  if (lowered === "auto") {
    // Never escalate to dangerous_confirm on our own; the user must pick it.
    // A tool turn only needs a mode that lets the model emit calls, so use
    // agent when tools are active and the safe ask default otherwise.
    const name = toolsActive ? "agent" : DEFAULT_CHAT_MODE.name;
    return { ...CHAT_MODES.find(mode => mode.name === name) };
  }
  const named = CHAT_MODES.find(mode => mode.name === lowered);
  if (named) return { ...named };
  if (/^\d+$/.test(raw)) {
    const value = Number(raw);
    const numeric = CHAT_MODES.find(mode => mode.value === value);
    if (numeric) return { ...numeric };
  }
  throw new CozeError(
    "COZE_CHAT_MODE 只支持 auto、ask、agent、dangerous_confirm、plan（或 0/1/2/4）。",
    400,
  );
}

/**
 * Resolve the cloud tool grace period. An explicit option wins, then the
 * COZE_CLOUD_TOOL_GRACE_MS environment variable, then the 12 second default.
 * @param override - the value passed to projectReply, if any.
 * @returns the grace period in milliseconds; 0 disables the guard.
 */
export function resolveCloudToolGraceMs(override) {
  const numeric = (value) => {
    if (value === undefined || value === null) return undefined;
    const text = String(value).trim();
    if (!text || !/^\d+$/.test(text)) return undefined;
    return Number(text);
  };
  const explicit = numeric(override);
  if (explicit !== undefined) return explicit;
  const configured = numeric(process.env.COZE_CLOUD_TOOL_GRACE_MS);
  return configured === undefined ? 12_000 : configured;
}

function canonicalJson(value) {
  if (value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort()
      .map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function canonicalArgs(value) {
  if (value === undefined || value === null) return "{}";
  const text = typeof value === "string" ? value.trim() : JSON.stringify(value);
  if (!text) return "{}";
  try {
    return canonicalJson(JSON.parse(text));
  } catch {
    return text;
  }
}

function messageHash(message) {
  return sha256(canonicalJson(message));
}

function summarizeAssistant(content, toolCalls) {
  return {
    text: String(content ?? "").trim(),
    toolCalls: (toolCalls ?? []).map(call => ({
      name: call?.function?.name ?? "",
      canonicalArgs: canonicalArgs(call?.function?.arguments),
    })),
  };
}

function trackDelete(task) {
  const promise = Promise.resolve(task).catch(() => {});
  pendingDeletes.add(promise);
  void promise.finally(() => pendingDeletes.delete(promise));
  return promise;
}

function deleteEntry(entry) {
  return deleteConversation({
    access: entry.access,
    projectId: entry.projectId,
    conversationId: entry.conversationId,
    fetcher: entry.fetcher,
  });
}

function expireSession(entry) {
  const index = idleSessions.indexOf(entry);
  if (index < 0) return;
  idleSessions.splice(index, 1);
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = undefined;
  trackDelete(deleteEntry(entry));
}

function discardSession(entry) {
  const index = idleSessions.indexOf(entry);
  if (index >= 0) idleSessions.splice(index, 1);
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = undefined;
  trackDelete(deleteEntry(entry));
}

function assistantMatches(message, expected) {
  if (!message || message.role !== "assistant") return false;
  let text;
  try {
    text = contentText(message.content).trim();
  } catch {
    return false;
  }
  if (text !== expected.text) return false;
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  if (calls.length !== expected.toolCalls.length) return false;
  for (let index = 0; index < calls.length; index += 1) {
    if ((calls[index]?.function?.name ?? "") !== expected.toolCalls[index].name) return false;
    if (canonicalArgs(calls[index]?.function?.arguments)
        !== expected.toolCalls[index].canonicalArgs) return false;
  }
  return true;
}

function matchSession(entry, messages) {
  const prefix = entry.sentInputHashes.length;
  if (messages.length <= prefix + 1) return null;
  for (let index = 0; index < prefix; index += 1) {
    if (messageHash(messages[index]) !== entry.sentInputHashes[index]) return null;
  }
  const assistant = messages[prefix];
  if (!assistant || assistant.role !== "assistant") return null;
  if (!assistantMatches(assistant, entry.expectedAssistant)) return null;
  const delta = messages.slice(prefix + 1);
  return delta.length ? delta : null;
}

function leaseSession(key, messages) {
  const now = Date.now();
  let best;
  for (const entry of idleSessions) {
    if (entry.key !== key || entry.expiresAt <= now) continue;
    const delta = matchSession(entry, messages);
    if (!delta) continue;
    if (!best || entry.lastUsed > best.entry.lastUsed) best = { entry, delta };
  }
  if (!best) return null;
  const index = idleSessions.indexOf(best.entry);
  if (index >= 0) idleSessions.splice(index, 1);
  if (best.entry.timer) clearTimeout(best.entry.timer);
  best.entry.timer = undefined;
  best.entry.lastUsed = Date.now();
  return { entry: best.entry, deltaMessages: best.delta };
}

function poolSession(entry, ttlMs) {
  entry.expiresAt = Date.now() + ttlMs;
  entry.lastUsed = Date.now();
  entry.timer = setTimeout(() => { void expireSession(entry); }, ttlMs);
  entry.timer.unref?.();
  idleSessions.push(entry);
  while (idleSessions.length > MAX_IDLE_SESSIONS) {
    let oldest = 0;
    for (let index = 1; index < idleSessions.length; index += 1) {
      if (idleSessions[index].lastUsed < idleSessions[oldest].lastUsed) oldest = index;
    }
    const [evicted] = idleSessions.splice(oldest, 1);
    if (evicted?.timer) clearTimeout(evicted.timer);
    if (evicted) trackDelete(deleteEntry(evicted));
  }
  installExitHook();
}

function sessionKey(access, projectId, model, toolOptions, chatModeValue) {
  const tools = Array.isArray(toolOptions?.tools) ? toolOptions.tools : [];
  const toolsDigest = sha256(canonicalJson({
    tools,
    parallelToolCalls: toolOptions?.parallelToolCalls !== false,
  }));
  return sha256(canonicalJson({
    access, projectId, model, toolsDigest, chatMode: chatModeValue,
  }));
}

/**
 * Drop every idle temporary conversation and wait for all background deletes.
 * Used by tests, plugin disposal, logout, and process signals.
 */
export async function clearProjectSessions() {
  const sessions = idleSessions.splice(0);
  for (const entry of sessions) {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    trackDelete(deleteEntry(entry));
  }
  while (pendingDeletes.size) {
    await Promise.allSettled([...pendingDeletes]);
  }
}

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // Never listen for SIGINT or SIGTERM: a listener cancels Node's default
  // exit and would swallow Ctrl+C in a host without its own signal handling.
  // beforeExit cannot delay or prevent shutdown, so it is safe here.
  process.once("beforeExit", () => {
    if (idleSessions.length) void clearProjectSessions();
  });
}

function apiHeaders(access, accept = "application/json") {
  return {
    Authorization: "Bearer " + access,
    Accept: accept,
    "Content-Type": "application/json",
    Origin: WEB_ORIGIN,
    Referer: WEB_ORIGIN + "/",
  };
}

function responseData(payload) {
  if (payload?.code != null && Number(payload.code) !== 0) {
    throw cozeFailure({
      code: payload.code,
      message: payload.msg || payload.message,
      fallback: "扣子接口请求失败。",
    });
  }
  return payload?.Data ?? payload?.data ?? payload;
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function requestJson(fetcher, url, init, what) {
  const response = await fetcher(url, { redirect: "error", ...init });
  const payload = await readJson(response);
  if (!response.ok) {
    throw cozeFailure({
      code: payload?.code ?? payload?.error?.code,
      message: payload?.msg ?? payload?.message ?? payload?.error?.message,
      status: response.status,
      fallback: `${what}失败（HTTP ${response.status}）。`,
    });
  }
  if (!payload || typeof payload !== "object") throw new CozeError(`${what}返回了无效数据。`, 502);
  return responseData(payload);
}

async function createConversation({ access, projectId, signal, fetcher }) {
  const row = await requestJson(
    fetcher,
    `${CODE_ORIGIN}${PROJECT_API}/${projectId}/conversation/create`,
    {
      method: "POST",
      headers: apiHeaders(access),
      body: JSON.stringify({ title: TEMP_TITLE, new_worktree: false }),
      signal,
    },
    "创建扣子临时推理会话",
  );
  const id = row?.id;
  if (typeof id !== "string" || !id) throw new CozeError("扣子没有返回临时推理会话 ID。", 502);
  return id;
}

// The project conversation inherits Coding Skills and built-in tools. Query
// the project tool catalogue once per account and disable everything it
// advertises; the request is optional and must never break the reply.
async function fetchDisabledAgentTools({ access, signal, fetcher }) {
  const cached = agentToolsCache.get(access);
  if (cached && cached.expires > Date.now()) {
    agentToolsCache.delete(access);
    agentToolsCache.set(access, cached);
    return cached.value;
  }
  const value = { ...DEFAULT_AGENT_TOOLS };
  try {
    const response = await fetcher(`${CODE_ORIGIN}${PROJECT_API}/tools`, {
      method: "GET",
      redirect: "error",
      headers: apiHeaders(access),
      signal,
    });
    const payload = await readJson(response);
    if (response.ok && payload) {
      const data = payload.data ?? payload.Data ?? payload;
      const projectTypes = data?.project_types;
      if (Array.isArray(projectTypes)) {
        for (const projectType of projectTypes) {
          for (const tool of projectType?.tools ?? []) {
            if (typeof tool?.name === "string" && tool.name) value[tool.name] = false;
          }
        }
      }
    }
  } catch {
    // A missing or forbidden catalogue only means the defaults are used.
  }
  agentToolsCache.set(access, { value, expires: Date.now() + AGENT_TOOLS_TTL });
  if (agentToolsCache.size > 16) agentToolsCache.delete(agentToolsCache.keys().next().value);
  return value;
}

async function configureConversation({
  access, projectId, conversationId, model, chatMode = DEFAULT_CHAT_MODE.value,
  signal, fetcher,
}) {
  const disabledAgentTools = await fetchDisabledAgentTools({ access, signal, fetcher });
  const payload = {
    mode: chatMode,
    model_setting: { model_name: model },
    agent_tools: disabledAgentTools,
    skill_setting: { skills: [] },
  };
  const url = `${CODE_ORIGIN}${PROJECT_API}/${projectId}/conversation/${conversationId}/update_setting`;
  try {
    await requestJson(fetcher, url, {
      method: "POST",
      headers: apiHeaders(access),
      body: JSON.stringify(payload),
      signal,
    }, "设置扣子临时推理模型");
  } catch (error) {
    if (Number(error?.status) !== 400) throw error;
    // Older deployments reject the newer skill_setting field with HTTP 400.
    const legacy = { ...payload };
    delete legacy.skill_setting;
    await requestJson(fetcher, url, {
      method: "POST",
      headers: apiHeaders(access),
      body: JSON.stringify(legacy),
      signal,
    }, "设置扣子临时推理模型");
  }
}

async function initializeSession({ access, projectId, conversationId, signal, fetcher }) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const row = await requestJson(
      fetcher,
      `${CODE_ORIGIN}${PROJECT_API}/${projectId}/chat/history?limit=10&conversation_id=${encodeURIComponent(conversationId)}`,
      { method: "GET", headers: apiHeaders(access), signal },
      "初始化扣子临时推理会话",
    );
    if (typeof row?.session_id === "string" && row.session_id) return row.session_id;
    if (attempt < 2) await delay(150 * (attempt + 1), undefined, { signal });
  }
  throw new CozeError("扣子没有返回临时推理会话上下文 ID。", 502);
}

async function frontierDevice(access, signal, fetcher) {
  const cached = devices.get(access);
  if (cached && cached.expires > Date.now()) return cached.id;
  const row = await requestJson(
    fetcher,
    `${WEB_ORIGIN}/api/coze_claw/resource/get_frontier_key?aid=${FRONTIER_AID}`,
    { method: "GET", headers: apiHeaders(access), signal },
    "读取扣子推理设备标识",
  );
  const id = String(row?.device_id ?? "");
  if (!/^\d+$/.test(id)) throw new CozeError("扣子没有返回有效的推理设备标识。", 502);
  devices.set(access, { id, expires: Date.now() + 5 * 60_000 });
  if (devices.size > 16) devices.delete(devices.keys().next().value);
  return id;
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (content === null || content === undefined) return "";
  if (!Array.isArray(content) || !content.every(part =>
    part?.type === "text" && typeof part.text === "string"
  )) {
    throw new CozeError("扣子扩展模型通道目前只接受文本聊天内容。", 400);
  }
  return content.map(part => part.text).join("");
}

function transcriptOf(messages) {
  return messages.map(message => {
    if (message.role === "assistant" && message.tool_calls?.length) {
      const calls = message.tool_calls.map(call =>
        `助手请求调用接口（id="${call.id}"，名称="${call.function.name}"）：\n${call.function.arguments}`
      ).join("\n");
      const text = contentText(message.content);
      const body = text ? `助手：\n${text}` : "";
      return body ? `${body}\n${calls}` : calls;
    }
    if (message.role === "tool") {
      const id = message.tool_call_id ?? "";
      const name = message.name ?? "";
      return `接口返回结果（id="${id}"，名称="${name}"）：\n${contentText(message.content)}`;
    }
    if (message.role === "system" || message.role === "developer") {
      return `对话背景与约定：\n${contentText(message.content)}`;
    }
    if (message.role === "user") return `用户：\n${contentText(message.content)}`;
    return `助手：\n${contentText(message.content)}`;
  }).join("\n\n");
}

// A tag that already appears in the conversation was either written by the
// model in an earlier turn or injected through the messages. Either way it
// must never be executed, so every such tag is collected before the round
// tag is generated.
const BLOCKED_TAG_PATTERN = /\bcoze_tool_call_[A-Za-z0-9_-]{1,24}\b/g;

/**
 * Collect every tool-call tag that already appears in the conversation.
 * @param messages - the request messages.
 * @returns the set of blocked tag names.
 */
export function collectBlockedTags(messages) {
  const blocked = new Set();
  const visit = (value) => {
    if (typeof value === "string") {
      for (const match of value.matchAll(BLOCKED_TAG_PATTERN)) blocked.add(match[0]);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (value && typeof value === "object") {
      for (const item of Object.values(value)) visit(item);
    }
  };
  for (const message of Array.isArray(messages) ? messages : []) visit(message);
  return blocked;
}

// The closing lines repeat the exact tag and the tool names right before the
// model starts writing, so a long conversation cannot make it forget them.

function recencyAnchor(toolOptions) {
  const names = (toolOptions?.tools ?? [])
    .map(tool => tool.function?.name)
    .filter(Boolean)
    .slice(0, 40);
  const tag = toolOptions?.tag;
  const choice = toolOptions?.toolChoice;
  const choiceText = choice === "required"
    ? "required：必须至少输出一个接口调用标签"
    : typeof choice === "object" && choice?.function?.name
      ? `指定接口 ${choice.function.name}：必须调用该接口`
      : "auto：需要接口时输出调用标签，否则直接回答";
  const parallelText = toolOptions?.parallelToolCalls === false
    ? "本轮最多输出一个接口调用标签。"
    : "本轮可以输出一个或多个接口调用标签。";
  return [
    `本轮可用外部接口：${names.length ? names.join(", ") : "（无）"}`,
    ...(tag ? [`接口调用格式：<${tag}>{"name":"接口名","arguments":{...}}</${tag}>`] : []),
    `本轮要求：${choiceText}；${parallelText}`,
  ];
}

export function projectPrompt(messages, toolOptions) {
  const transcript = transcriptOf(messages);
  const active = toolOptions?.active === true;
  const head = active
    ? [
      "下面是一段需要你代为生成下一条回复的外部对话上下文，与当前云端工作区无关，不需要读取或修改工作区文件。",
      "下面列出的外部接口由调用方本地程序负责执行，不需要你亲自运行这些接口；当你判断需要调用外部接口获取信息或执行操作时，只需按规定格式输出调用请求文本，本地程序解析执行后会把结果发回给你；若不需要调用接口，则直接输出回答给用户的文本。",
      "输出简洁直接，不要复述格式说明，输出接口调用标签后即可结束本轮回复。",
    ]
    : [
      "下面是一段需要你代为生成下一条回复的外部对话上下文，与当前云端工作区无关。",
      "请把下面的对话记录作为完整上下文，直接回答最后一条用户消息。",
      "本轮只需要输出回复给用户的文本，不要使用或调用任何工具。",
      "输出简洁直接，不要复述这段说明。",
    ];
  return [
    ...head,
    ...(active ? ["", toolInstructions(toolOptions)] : []),
    "",
    "以下是这段外部对话的完整记录：",
    transcript,
    ...(active ? ["", ...recencyAnchor(toolOptions)] : ["", "本轮直接输出回复给用户的文本即可。"]),
  ].join("\n");
}

export function projectDeltaPrompt(deltaMessages, toolOptions) {
  const active = toolOptions?.active === true;
  const tag = toolOptions?.tag;
  const head = active
    ? [
      "继续同一轮外部对话，只处理下面的新增消息。",
      ...(tag
        ? [`如需调用外部接口，继续使用同一个接口调用格式：<${tag}>{"name":"接口名","arguments":{...}}</${tag}>。`]
        : ["如需调用外部接口，继续使用同一个接口调用格式。"]),
    ]
    : [
      "继续同一轮外部对话，只处理下面的新增消息。",
      "本轮直接回复文本，不要使用接口调用标签，也不要使用或调用任何工具。",
    ];
  return [
    ...head,
    "",
    "以下是这段外部对话新增的部分：",
    transcriptOf(deltaMessages),
    ...(active ? ["", ...recencyAnchor(toolOptions)] : ["", "本轮直接输出回复给用户的文本即可。"]),
  ].join("\n");
}

function integerJson(payload, field, value) {
  if (!/^\d+$/.test(String(value))) throw new CozeError("扣子返回了无效的整数标识。", 502);
  const marker = `__MAGPIE_${field.toUpperCase()}_${randomUUID()}__`;
  const probe = { ...payload, [field]: marker };
  return JSON.stringify(probe).replace(JSON.stringify(marker), String(value));
}

async function sendMessage({
  access, projectId, conversationId, sessionId, prompt, deviceId,
  chatMode = DEFAULT_CHAT_MODE.value, signal, fetcher,
}) {
  const marker = randomBytes(16).toString("base64url").slice(0, 21);
  const message = {
    content: {
      query: {
        prompt: [{ type: "text", content: { text: prompt } }],
      },
    },
    session_id: sessionId,
    type: "query",
    project_id: projectId,
    conversation_id: conversationId,
    context: { agent: { chat_mode: chatMode } },
    local_msg_id: marker,
  };
  const body = integerJson({ message, project_id: projectId }, "device_id", deviceId);
  const response = await fetcher(
    `${CODE_ORIGIN}${PROJECT_API}/${projectId}/chat/message/send`,
    {
      method: "POST",
      redirect: "error",
      headers: apiHeaders(access, "text/event-stream"),
      body,
      signal,
    },
  );
  if (!response.ok) {
    const payload = await readJson(response);
    throw cozeFailure({
      code: payload?.code ?? payload?.error?.code,
      message: payload?.msg ?? payload?.message ?? payload?.error?.message,
      status: response.status,
      fallback: `发送扣子临时推理消息失败（HTTP ${response.status}）。`,
    });
  }
  const type = response.headers.get("content-type") || "";
  if (!type.includes("text/event-stream")) {
    const payload = await readJson(response);
    if (payload) responseData(payload);
    throw new CozeError("扣子扩展模型通道没有返回流式回复。", 502);
  }
  return response;
}

async function deleteConversation({ access, projectId, conversationId, fetcher }) {
  for (const wait of CLEANUP_DELAYS) {
    if (wait) await delay(wait);
    try {
      await requestJson(
        fetcher,
        `${CODE_ORIGIN}${PROJECT_API}/${projectId}/conversation/${conversationId}/delete`,
        {
          method: "POST",
          headers: apiHeaders(access),
          body: "{}",
          signal: AbortSignal.timeout(10_000),
        },
        "清理扣子临时推理会话",
      );
      return;
    } catch {
      // A later attempt uses a fresh timeout signal. Conversation creation is
      // already complete, so the caller's aborted signal must not block cleanup.
    }
  }
}

/**
 * Ask Coze to cancel the running message of one conversation.
 * The call is best effort: a failure never changes what the client sees.
 * @param options - the access token, project, conversation and fetcher.
 * @returns nothing; the promise never rejects.
 */
export async function cancelConversationMessage({
  access, projectId, conversationId, fetcher = fetch,
}) {
  try {
    await fetcher(
      `${CODE_ORIGIN}${PROJECT_API}/${projectId}/chat/message/cancel`,
      {
        method: "POST",
        redirect: "error",
        headers: apiHeaders(access),
        body: JSON.stringify({ conversation_id: conversationId }),
        signal: AbortSignal.timeout(5_000),
      },
    );
  } catch {
    // Cancelling is an optimisation, so a failed request is ignored.
  }
}

function safeError(error, status = 502) {
  if (error instanceof CozeError) return error;
  const message = String(error?.message || "");
  if (error?.name === "AbortError" || /aborted/i.test(message)) {
    return new CozeError("扣子扩展模型请求已取消。", 499);
  }
  if (error?.name === "TimeoutError" || /timeout/i.test(message)) {
    return new CozeError("等待扣子扩展模型回复超时。", 504);
  }
  return new CozeError("扣子扩展模型请求失败。", status);
}

// A cloud tool request means the Coze agent started a platform tool instead
// of answering. That path can idle for minutes, so the turn is cancelled and
// reported as a server fault instead of a client cancellation.
function cloudToolTimeoutError() {
  return new CozeError(
    "扣子云端代理误触发了平台内置工具且长时间未回复，已主动取消，请重试。",
    502,
  );
}

// dangerous_confirm lets the model ask for local writes, but it can also stop
// on a cloud-side approval prompt. An API caller can never click that button,
// so the turn is cancelled instead of waiting forever.
function cloudConfirmError() {
  return new CozeError(
    "扣子云端代理请求了网页端审批确认，已主动取消，请重试或切换到原生工具调用模型。",
    502,
  );
}

// The cloud tool timeout is checked before the abort detection, because the
// abort is the consequence of the cancel and not a client cancellation.
function projectError(cause, stats) {
  if (stats?.cloudConfirmEvents > 0) return cloudConfirmError();
  if (stats?.cloudToolTimedOut) return cloudToolTimeoutError();
  return safeError(cause);
}

function eventError(event) {
  const detail = event?.content?.error;
  if (!detail) return null;
  return cozeFailure({
    code: detail.code,
    message: detail.error_msg || detail.message,
    fallback: "扣子扩展模型请求失败。",
  });
}

// Turn a Coze SSE body into parsed events. Account level failures such as a
// depleted balance arrive as an error event instead of an HTTP error status,
// so the caller has to see them before any reply text is handed to Magpie.
async function* projectEvents(body) {
  if (!body) throw new CozeError("扣子扩展模型没有返回可读取的流。", 502);
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const raw = line.slice(5).trim();
        if (!raw || raw === "[DONE]") continue;
        try {
          yield JSON.parse(raw);
        } catch {
          throw new CozeError("扣子扩展模型返回了无效的流式事件。", 502);
        }
      }
    }
    buffer += decoder.decode();
    for (const line of buffer.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const raw = line.slice(5).trim();
      if (!raw || raw === "[DONE]") continue;
      try {
        yield JSON.parse(raw);
      } catch {
        throw new CozeError("扣子扩展模型返回了无效的流式事件。", 502);
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // A cancelled or already closed stream needs no further release.
    }
  }
}

// Only a short identifier may be recorded, never an argument or a prompt.
const CLOUD_TOOL_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;

function cloudToolNameOf(event) {
  const request = event?.content?.tool_request;
  for (const value of [request?.name, request?.tool_name, request?.function_name]) {
    if (typeof value === "string" && CLOUD_TOOL_NAME.test(value)) return value;
  }
  return "";
}

async function* observeEvents(events, stats, hooks = {}) {
  try {
    for await (const event of events) {
      const type = String(event?.type ?? "");
      if (type) stats.seenEvents[type] = (stats.seenEvents[type] ?? 0) + 1;
      if (type === "tool_request") {
        stats.internalToolRequests += 1;
        stats.dirty = true;
        stats.awaitingPostToolAnswer = true;
        const name = cloudToolNameOf(event);
        if (name && stats.cloudToolNames.length < 10
            && !stats.cloudToolNames.includes(name)) {
          stats.cloudToolNames.push(name);
        }
        hooks.onToolRequest?.();
      }
      // A cloud approval prompt can only be answered by clicking a web page,
      // which an API caller can never do, so the turn is stopped right away.
      if (type && !NORMAL_EVENT_TYPES.has(type) && CLOUD_CONFIRM_EVENT.test(type)) {
        stats.dirty = true;
        stats.cloudConfirmEvents += 1;
        hooks.onCloudConfirm?.();
      }
      if (type === "thinking") {
        stats.thinkingChars += String(event?.content?.thinking ?? "").length;
      }
      if (type === "answer") {
        const text = String(event?.content?.answer ?? "");
        stats.answerChars += text.length;
        if (text.trim()) {
          stats.hasAnswerText = true;
          stats.awaitingPostToolAnswer = false;
          hooks.onAnswer?.();
        }
      }
      if (type === "message_end") {
        stats.awaitingPostToolAnswer = false;
        hooks.onEnd?.();
      }
      if (stats.firstEventAt == null) stats.firstEventAt = Date.now();
      yield event;
    }
  } finally {
    // The end hook also runs when the consumer stops early, so a pending
    // cloud tool timer never outlives its turn.
    stats.awaitingPostToolAnswer = false;
    hooks.onEnd?.();
  }
}

export function usageOf(event) {
  const cost = event?.content?.message_end?.token_cost;
  if (!cost) return undefined;
  // 逐请求积分：`token_cost` 若带 `credit`（单数、本次消耗）就原样带上；
  // 当前实测的 `token_cost` 只有三个 token 键，没有就不写，不按积分余额差估算。
  return withUsageCredit({
    prompt_tokens: Number(cost.input_tokens) || 0,
    completion_tokens: Number(cost.output_tokens) || 0,
    total_tokens: Number(cost.total_tokens) || 0,
  }, cost);
}

function chunk({ id, created, model, delta, finishReason = null, usage }) {
  return "data: " + JSON.stringify({
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  }) + "\n\n";
}

function replyDelta(event) {
  if (event.type === "thinking" && event.content?.thinking) {
    return { reasoning_content: String(event.content.thinking) };
  }
  if (event.type === "answer" && event.content?.answer) {
    return { content: String(event.content.answer) };
  }
  return null;
}

// Platform events that belong to the normal reply flow. Anything else that
// arrives is an internal event the client cannot act on.
const NORMAL_EVENT_TYPES = new Set([
  "message_start", "message_end", "thinking", "answer", "error",
  "message_enqueued", "ack", "context", "setting_changed",
  "conversation_changed", "session_changed", "queue_changed",
  "tool_request", "tool_process", "tool_response",
]);

const CLOUD_CONFIRM_EVENT = /(?:confirm|approv|interrupt|permission|wait_?input)/i;

function hasInternalOnlyEvents(stats) {
  return Object.keys(stats.seenEvents).some(type => !NORMAL_EVENT_TYPES.has(type));
}

// A reasoning-only turn is not a reply. Some models stream a long thinking
// block and then stop with no visible text and no tool call, which used to be
// handed to the client as a successful empty answer.
function emptyVisibleReplyError(stats) {
  if (stats.cloudConfirmEvents > 0) return cloudConfirmError();
  if (stats.cloudToolTimedOut) return cloudToolTimeoutError();
  if (stats.internalToolRequests > 0) {
    return new CozeError(
      "扣子云端代理误触发了平台内置工具，未返回客户端回复，请重试。",
      502,
    );
  }
  if (stats.thinkingChars > 0 || hasInternalOnlyEvents(stats)) {
    return new CozeError(
      "扣子扩展模型仅返回了思考过程或平台内部事件，未输出可见回复或工具调用，"
      + "请重试，或在插件配置页的「对话模式」里选择 dangerous_confirm。",
      502,
    );
  }
  return new CozeError("扣子扩展模型未返回文本。", 502);
}

function openStream(events, {
  model, signal, parser, heartbeatMs = 5_000, stats, report, finalize, result, markTtfb,
}) {
  const id = "chatcmpl-" + randomUUID().replaceAll("-", "");
  const created = Math.floor(Date.now() / 1000);
  const encoder = new TextEncoder();
  let settled = false;
  let stopHeartbeat = () => {};

  const settle = (status, error) => {
    if (settled) return;
    settled = true;
    result.aborted = status === "aborted" || Boolean(signal?.aborted);
    result.error = error ?? null;
    try {
      finalize(result);
    } catch {
      // Pool bookkeeping must never change what the client already received.
    }
    report(status, error);
  };

  const onAbort = () => { void events.return().catch(() => {}); };
  signal?.addEventListener("abort", onAbort, { once: true });
  const body = new ReadableStream({
    async start(controller) {
      let emittedFinish = false;
      let heartbeatTimer;
      let closed = false;
      const clearHeartbeat = () => {
        if (heartbeatTimer) {
          clearTimeout(heartbeatTimer);
          heartbeatTimer = undefined;
        }
      };
      stopHeartbeat = clearHeartbeat;
      const scheduleHeartbeat = () => {
        clearHeartbeat();
        if (closed) return;
        heartbeatTimer = setTimeout(() => {
          heartbeatTimer = undefined;
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
          } catch {
            closed = true;
            return;
          }
          scheduleHeartbeat();
        }, heartbeatMs);
        heartbeatTimer.unref?.();
      };
      const write = (text) => {
        if (closed) return;
        controller.enqueue(encoder.encode(text));
        scheduleHeartbeat();
      };
      const close = () => {
        closed = true;
        clearHeartbeat();
        controller.close();
      };
      try {
        write(chunk({
          id, created, model, delta: { role: "assistant", content: "" },
        }));
        markTtfb?.();
        for await (const event of events) {
          const error = eventError(event);
          if (error) throw error;
          if (event.type === "answer" && parser) {
            for (const parsed of parser.push(String(event.content?.answer ?? ""))) {
              if (parsed.type === "text") {
                result.content += parsed.text;
                write(chunk({
                  id, created, model, delta: { content: parsed.text },
                }));
              } else {
                result.toolCalls.push(parsed.call);
                write(chunk({
                  id, created, model, delta: { tool_calls: [parsed.call] },
                }));
              }
            }
          } else {
            const delta = replyDelta(event);
            if (delta) {
              if (delta.content) result.content += delta.content;
              write(chunk({ id, created, model, delta }));
            }
          }
          if (event.type === "message_end") {
            emittedFinish = true;
            for (const parsed of parser?.flush() ?? []) {
              if (parsed.type === "text") {
                if (!parsed.text) continue;
                result.content += parsed.text;
                write(chunk({
                  id, created, model, delta: { content: parsed.text },
                }));
              } else {
                result.toolCalls.push(parsed.call);
                write(chunk({
                  id, created, model, delta: { tool_calls: [parsed.call] },
                }));
              }
            }
            // A reasoning-only stream has no visible output, so it must not
            // become a successful empty reply with finish_reason "stop".
            if (!result.content.trim() && !result.toolCalls.length) {
              stats.dirty = true;
              throw emptyVisibleReplyError(stats);
            }
            write(chunk({
              id, created, model, delta: {},
              finishReason: result.toolCalls.length ? "tool_calls" : "stop",
              usage: usageOf(event),
            }));
          }
        }
        if (signal?.aborted) {
          throw new CozeError("扣子扩展模型请求已取消。", 499);
        }
        if (!emittedFinish) {
          throw new CozeError("扣子扩展模型在回复完成前断开了连接。", 502);
        }
        if (!result.content.trim() && !result.toolCalls.length) {
          stats.dirty = true;
          throw emptyVisibleReplyError(stats);
        }
        result.completed = true;
        // Do not wait for the conversation delete before [DONE]; the pool
        // finalizer starts it in the background.
        write("data: [DONE]\n\n");
        close();
        settle("ok");
      } catch (cause) {
        const error = projectError(cause, stats);
        const status = error.status === 499 || signal?.aborted ? "aborted" : "error";
        try {
          write("data: " + JSON.stringify(errorBody(error)) + "\n\n");
          write("data: [DONE]\n\n");
          close();
        } catch {
          // The client may already have canceled the response.
        }
        settle(status, error);
      } finally {
        signal?.removeEventListener("abort", onAbort);
        clearHeartbeat();
        try {
          await events.return();
        } catch {
          // Closing a stream that already ended has nothing left to release.
        }
      }
    },
    async cancel() {
      stopHeartbeat();
      try {
        await events.return();
      } catch {
        // The upstream is already gone.
      }
      settle("aborted", new CozeError("扣子扩展模型请求已取消。", 499));
    },
  });
  return new Response(body, {
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
  });
}

async function collectReply(events, model, parser, stats) {
  let content = "";
  let reasoning = "";
  let usage;
  let ended = false;
  const toolCalls = [];
  for await (const event of events) {
    const error = eventError(event);
    if (error) throw error;
    if (event.type === "answer" && parser) {
      for (const parsed of parser.push(String(event.content?.answer ?? ""))) {
        if (parsed.type === "text") {
          content += parsed.text;
        } else {
          toolCalls.push(parsed.call);
        }
      }
    } else {
      const delta = replyDelta(event);
      if (delta?.reasoning_content) {
        reasoning += delta.reasoning_content;
      }
      if (delta?.content) {
        content += delta.content;
      }
    }
    if (event.type === "message_end") {
      ended = true;
      usage = usageOf(event) ?? usage;
      for (const parsed of parser?.flush() ?? []) {
        if (parsed.type === "text") {
          content += parsed.text;
        } else {
          toolCalls.push(parsed.call);
        }
      }
      // Thinking alone is not a reply; a turn with no visible text and no
      // tool call is an upstream failure, not a successful empty answer.
      if (!content.trim() && !toolCalls.length) {
        stats.dirty = true;
        throw emptyVisibleReplyError(stats);
      }
    }
  }
  if (!ended) throw new CozeError("扣子扩展模型在回复完成前断开了连接。", 502);
  if (!content.trim() && !toolCalls.length) {
    stats.dirty = true;
    throw emptyVisibleReplyError(stats);
  }
  const message = { role: "assistant", content: content || (toolCalls.length ? null : "") };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length) {
    message.tool_calls = toolCalls.map(call => ({
      id: call.id, type: call.type, function: call.function,
    }));
  }
  return {
    body: {
      id: "chatcmpl-" + randomUUID().replaceAll("-", ""),
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message, finish_reason: toolCalls.length ? "tool_calls" : "stop" }],
      ...(usage ? { usage } : {}),
    },
    content: content.trim(),
    toolCalls,
  };
}

function firstContentEvent(event) {
  return ["thinking", "answer", "message_end"].includes(event?.type);
}

async function acceptedEvents(events, stats) {
  let hasContent = false;
  for (;;) {
    const { value: event, done } = await events.next();
    if (done) {
      throw new CozeError("扣子扩展模型在回复完成前断开了连接。", 502);
    }
    const error = eventError(event);
    if (error) throw error;
    if (replyDelta(event)) hasContent = true;
    if (event?.type === "message_end" && !hasContent) {
      stats.dirty = true;
      throw emptyVisibleReplyError(stats);
    }
    if (firstContentEvent(event)) return event;
  }
}

const GRACE_TIMEOUT = Symbol("grace-timeout");

async function acceptedEventsWithin(events, graceMs, stats) {
  const started = Date.now();
  let hasContent = false;
  for (;;) {
    const remaining = graceMs - (Date.now() - started);
    if (remaining <= 0) return { early: true, pending: null };
    const pending = events.next();
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(GRACE_TIMEOUT), remaining);
      timer.unref?.();
    });
    let result;
    try {
      result = await Promise.race([pending, timeout]);
    } finally {
      clearTimeout(timer);
    }
    if (result === GRACE_TIMEOUT) return { early: true, pending };
    const { value: event, done } = result;
    if (done) {
      throw new CozeError("扣子扩展模型在回复完成前断开了连接。", 502);
    }
    const error = eventError(event);
    if (error) throw error;
    if (replyDelta(event)) hasContent = true;
    if (event?.type === "message_end" && !hasContent) {
      stats.dirty = true;
      throw emptyVisibleReplyError(stats);
    }
    if (firstContentEvent(event)) return { event };
  }
}

async function* replayEvents(first, events) {
  yield first;
  yield* events;
}

async function* continueEvents(pending, events) {
  if (pending) {
    const first = await pending;
    if (!first.done) yield first.value;
  }
  yield* events;
}

/**
 * Run one project-channel turn, optionally reusing a prefix-matched temporary
 * conversation so a multi-step tool loop only sends the new tool result.
 */
export async function projectReply({
  access,
  projectId,
  model,
  messages,
  toolOptions,
  stream = false,
  signal,
  fetcher = fetch,
  heartbeatMs = 5_000,
  firstEventGraceMs = 1_500,
  reuseSession = true,
  sessionTtlMs = 180_000,
  cloudToolGraceMs,
  chatMode,
}) {
  const started = Date.now();
  const callerFetcher = fetcher;
  const baseTools = toolOptions?.active ? toolOptions : null;
  const mode = resolveChatMode(chatMode, { toolsActive: Boolean(baseTools) });
  const effectiveGraceMs = resolveCloudToolGraceMs(cloudToolGraceMs);
  const stats = {
    seenEvents: {},
    internalToolRequests: 0,
    cloudConfirmEvents: 0,
    thinkingChars: 0,
    answerChars: 0,
    hasAnswerText: false,
    awaitingPostToolAnswer: false,
    cloudToolNames: [],
    dirty: false,
    firstEventAt: null,
    cloudToolTimedOut: false,
  };
  const timings = { setup: 0, ttfb: 0 };
  const result = {
    content: "", toolCalls: [], completed: false, aborted: false, error: null,
  };
  const debug = debugEnabled();
  let reported = false;
  let promptChars = 0;
  let reused = false;
  let fallback = false;
  let finalized = false;
  const report = (status, error) => {
    if (!debug || reported) return;
    reported = true;
    try {
      console.error("[coze-home:project] " + JSON.stringify({
        model,
        stream,
        reused,
        fallback,
        setup_ms: timings.setup,
        ttfb_ms: timings.ttfb,
        first_event_ms: stats.firstEventAt == null ? 0 : stats.firstEventAt - started,
        total_ms: Date.now() - started,
        prompt_chars: promptChars,
        tool_count: toolOptions?.tools?.length ?? 0,
        thinking_chars: stats.thinkingChars,
        answer_chars: stats.answerChars,
        parsed_calls: result.toolCalls.length,
        internal_tool_requests: stats.internalToolRequests,
        cloud_confirm_events: stats.cloudConfirmEvents,
        chat_mode: mode.name,
        nonce_mismatches: parser?.nonceMismatches ?? 0,
        cloud_tool_timed_out: stats.cloudToolTimedOut,
        cloud_tool_names: stats.cloudToolNames,
        seen_events: stats.seenEvents,
        status,
        error_status: error?.status ?? null,
      }));
    } catch {
      // Diagnostics must never affect the reply.
    }
  };

  const key = sessionKey(access, projectId, model, toolOptions, mode.value);
  const leased = reuseSession ? leaseSession(key, messages) : null;
  reused = Boolean(leased);
  let currentLease = leased;
  let conversationId;
  let sessionId;
  let deviceId;
  let tag;
  let effective = null;
  let parser = null;
  let prompt = "";
  let events;
  let accepted;
  let first;
  let created;
  let attempt = 0;
  let turnController = null;
  let detachAbort = () => {};
  let cloudToolTimer = null;

  const clearCloudToolTimer = () => {
    if (!cloudToolTimer) return;
    clearTimeout(cloudToolTimer);
    cloudToolTimer = null;
  };

  // A cloud tool request without a follow-up answer means the Coze agent
  // started a platform tool. That can idle for minutes, so the turn is
  // cancelled and the client gets a server error instead of a long silence.
  const tripCloudToolBreaker = () => {
    clearCloudToolTimer();
    stats.cloudToolTimedOut = true;
    stats.dirty = true;
    void cancelConversationMessage({
      access, projectId, conversationId, fetcher,
    });
    turnController?.abort();
  };

  const armCloudToolTimer = () => {
    if (!effectiveGraceMs) return;
    // A client tool turn that keeps asking for cloud sandbox tools instead of
    // emitting a client tag is stuck in a cloud loop, so it is cut off at
    // once instead of waiting for another grace period.
    if (baseTools && stats.internalToolRequests >= 2) {
      tripCloudToolBreaker();
      return;
    }
    if (cloudToolTimer) return;
    cloudToolTimer = setTimeout(() => {
      cloudToolTimer = null;
      // An answer after the tool request means the turn recovered, so the
      // pending state is what decides whether the guard fires.
      if (!stats.awaitingPostToolAnswer) return;
      tripCloudToolBreaker();
    }, effectiveGraceMs);
    cloudToolTimer.unref?.();
  };

  const finalize = (outcome) => {
    if (finalized) return;
    finalized = true;
    detachAbort();
    clearCloudToolTimer();
    const valid = outcome.completed && !outcome.aborted && !outcome.error
      && !stats.dirty && (outcome.content.trim() || outcome.toolCalls.length);
    if (reuseSession && valid) {
      poolSession({
        key,
        access,
        projectId,
        conversationId,
        sessionId,
        deviceId,
        tag,
        sentInputHashes: messages.map(messageHash),
        expectedAssistant: summarizeAssistant(outcome.content, outcome.toolCalls),
        expiresAt: 0,
        timer: undefined,
        lastUsed: Date.now(),
        fetcher,
      }, sessionTtlMs);
    } else if (conversationId) {
      trackDelete(deleteConversation({
        access, projectId, conversationId, fetcher,
      }));
    }
  };

  for (;;) {
    const usingLease = Boolean(currentLease) && attempt === 0;
    // A reused conversation still talks through this turn's caller fetcher;
    // entry.fetcher only serves background deletes of a pooled session.
    fetcher = callerFetcher;
    // Tags that already appear in the conversation are never executed, so
    // the round tag is generated outside of that set.
    const blockedTags = collectBlockedTags(messages);
    tag = usingLease ? currentLease.entry.tag : createToolTag("coze_tool_call", blockedTags);
    if (blockedTags.has(tag)) tag = createToolTag("coze_tool_call", blockedTags);
    effective = baseTools ? { ...baseTools, tag } : null;
    parser = effective ? createToolCallParser({
      tag,
      allowedNames: effective.tools.map(tool => tool.function.name),
      forcedName: typeof effective.toolChoice === "object"
        ? effective.toolChoice.function.name : "",
      parallelToolCalls: effective.parallelToolCalls !== false,
      toolChoice: effective.toolChoice,
      allowPrefixFallback: true,
      tagPrefix: "coze_tool_call_",
      blockedTags,
    }) : null;
    prompt = usingLease
      ? projectDeltaPrompt(currentLease.deltaMessages, effective)
      : projectPrompt(messages, effective);
    promptChars = prompt.length;
    // Every upstream send runs on its own controller so a cloud tool timeout
    // can interrupt the read without cancelling the whole request.
    turnController = new AbortController();
    const currentController = turnController;
    const forwardAbort = () => currentController.abort();
    detachAbort = () => {
      signal?.removeEventListener("abort", forwardAbort);
      detachAbort = () => {};
    };
    if (signal?.aborted) currentController.abort();
    else signal?.addEventListener("abort", forwardAbort, { once: true });
    if (usingLease) {
      conversationId = currentLease.entry.conversationId;
      sessionId = currentLease.entry.sessionId;
      deviceId = currentLease.entry.deviceId;
    }
    try {
      if (!usingLease) {
        conversationId = undefined;
        created = createConversation({ access, projectId, signal, fetcher }).then((id) => {
          conversationId = id;
          return id;
        });
        const [, device] = await Promise.all([
          created,
          frontierDevice(access, signal, fetcher),
        ]);
        deviceId = device;
        await configureConversation({
          access, projectId, conversationId, model, chatMode: mode.value, signal, fetcher,
        });
        sessionId = await initializeSession({
          access, projectId, conversationId, signal, fetcher,
        });
      }
      const upstream = await sendMessage({
        access, projectId, conversationId, sessionId, prompt, deviceId,
        chatMode: mode.value, signal: turnController.signal, fetcher,
      });
      timings.setup = Date.now() - started;
      events = observeEvents(projectEvents(upstream.body), stats, {
        onToolRequest: armCloudToolTimer,
        onAnswer: clearCloudToolTimer,
        onEnd: clearCloudToolTimer,
        onCloudConfirm: () => {
          if (effectiveGraceMs) tripCloudToolBreaker();
        },
      });
      if (stream) {
        accepted = await acceptedEventsWithin(events, firstEventGraceMs, stats);
      } else {
        first = await acceptedEvents(events, stats);
      }
      break;
    } catch (cause) {
      if (events) {
        try {
          await events.return();
        } catch {
          // The failed attempt has nothing left to release.
        }
        events = undefined;
      }
      clearCloudToolTimer();
      const error = projectError(cause, stats);
      // A cloud tool timeout is a server fault, so the dirty session is
      // destroyed instead of being rebuilt for another long wait.
      const retryable = ![401, 403, 429, 499].includes(Number(error?.status))
        && !stats.cloudToolTimedOut
        && !stats.cloudConfirmEvents;
      if (usingLease && !fallback && !signal?.aborted && retryable) {
        fallback = true;
        reused = false;
        detachAbort();
        discardSession(currentLease.entry);
        currentLease = null;
        attempt += 1;
        conversationId = undefined;
        sessionId = undefined;
        deviceId = undefined;
        // The old conversation may have triggered a cloud tool request.
        // A freshly created session must not inherit that dirty state.
        stats.seenEvents = {};
        stats.internalToolRequests = 0;
        stats.cloudConfirmEvents = 0;
        stats.thinkingChars = 0;
        stats.answerChars = 0;
        stats.hasAnswerText = false;
        stats.awaitingPostToolAnswer = false;
        stats.cloudToolTimedOut = false;
        stats.cloudToolNames = [];
        stats.dirty = false;
        stats.firstEventAt = null;
        continue;
      }
      detachAbort();
      await created?.catch(() => {});
      result.error = error;
      finalize(result);
      report(error.status === 499 || signal?.aborted ? "aborted" : "error", error);
      throw error;
    }
  }

  if (stream) {
    try {
      const source = accepted.early
        ? continueEvents(accepted.pending, events)
        : replayEvents(accepted.event, events);
      return openStream(source, {
        model,
        signal,
        parser,
        heartbeatMs,
        stats,
        report,
        finalize,
        result,
        markTtfb: () => { if (!timings.ttfb) timings.ttfb = Date.now() - started; },
      });
    } catch (cause) {
      clearCloudToolTimer();
      const error = projectError(cause, stats);
      result.error = error;
      finalize(result);
      report(error.status === 499 || signal?.aborted ? "aborted" : "error", error);
      throw error;
    }
  }

  const replay = replayEvents(first, events);
  try {
    const reply = await collectReply(replay, model, parser, stats);
    result.content = reply.content;
    result.toolCalls = reply.toolCalls;
    result.completed = true;
    timings.ttfb = Date.now() - started;
    finalize(result);
    report("ok");
    return Response.json(reply.body);
  } catch (cause) {
    clearCloudToolTimer();
    const error = projectError(cause, stats);
    result.error = error;
    finalize(result);
    report(error.status === 499 || signal?.aborted ? "aborted" : "error", error);
    throw error;
  }
}
