import { CozeError } from "./cli.mjs";
import { inference } from "./inference.mjs";
import {
  directModels, hasModelRoutes, isNativeOnly, resolveProject, routeOfModel, upstreamModelId,
} from "./models.mjs";
import { projectReply } from "./project-chat.mjs";
import { normalizeTools } from "./tool-protocol.mjs";

const ROLES = ["system", "developer", "user", "assistant", "tool", "function"];

function textContent(content) {
  if (typeof content === "string") return content;
  if (content === null || content === undefined) return "";
  if (!Array.isArray(content)) return null;
  if (content.every(part => part?.type === "text" && typeof part.text === "string")) {
    return content.map(part => part.text).join("");
  }
  // A multimodal array is passed on as it is, so the direct channel can send
  // images and files to the models that accept them.
  return content;
}

function toolArguments(value) {
  if (value === undefined || value === null) return "{}";
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return "{}";
    try { JSON.parse(trimmed); } catch { return "{}"; }
    return trimmed;
  }
  if (typeof value === "object") return JSON.stringify(value);
  return "{}";
}

function normalizeToolCalls(calls) {
  if (!Array.isArray(calls)) return [];
  const normalized = [];
  for (const call of calls) {
    const name = typeof call?.function?.name === "string" ? call.function.name.trim() : "";
    if (!name) continue;
    normalized.push({
      id: typeof call.id === "string" && call.id ? call.id : `call_${normalized.length}`,
      type: "function",
      function: { name, arguments: toolArguments(call.function?.arguments) },
    });
  }
  return normalized;
}

/**
 * Normalize one request message, keeping the tool calls and tool results a
 * multi-turn tool conversation needs.
 * @param message - the raw request message.
 * @returns the normalized message.
 */
function normalizeMessage(message) {
  const role = message?.role;
  if (!ROLES.includes(role)) {
    throw new CozeError("扣子直连只接受 system、developer、user、assistant、tool 角色的消息。", 400);
  }
  const content = textContent(message.content);
  if (content === null) {
    throw new CozeError("消息内容需要使用字符串或内容片段数组。", 400);
  }
  if (role === "assistant") {
    const toolCalls = normalizeToolCalls(message.tool_calls);
    const legacy = message.function_call
      ? normalizeToolCalls([{
        id: `call_${message.function_call.name ?? 0}`,
        function: {
          name: message.function_call.name,
          arguments: message.function_call.arguments,
        },
      }])
      : [];
    const calls = toolCalls.length ? toolCalls : legacy;
    return {
      role,
      ...(calls.length > 0 && content === "" ? { content: null } : { content }),
      ...(calls.length ? { tool_calls: calls } : {}),
    };
  }
  if (role === "tool" || role === "function") {
    const text = content === "" ? "" : content;
    return {
      role: "tool",
      content: text,
      ...(typeof message.tool_call_id === "string" && message.tool_call_id
        ? { tool_call_id: message.tool_call_id } : {}),
      ...(typeof message.name === "string" && message.name ? { name: message.name } : {}),
    };
  }
  return { role, content };
}

/**
 * Read the conversation of one request.
 * @param body - request body.
 * @returns the normalized messages.
 */
export function messagesOf(body) {
  if (typeof body.model !== "string" || !body.model.trim()) throw new CozeError("请选择扣子直连供应商中的模型。", 400);
  if (body.n != null && body.n !== 1) throw new CozeError("扣子每轮生成一个回复。", 400);
  if (!Array.isArray(body.messages) || !body.messages.length) throw new CozeError("messages 至少需要一条消息。", 400);
  const messages = body.messages.map(normalizeMessage);
  const last = messages.at(-1);
  if (!["user", "tool", "function"].includes(last.role)) {
    throw new CozeError("对话末尾需要一条用户消息或一条工具结果。", 400);
  }
  const size = messages.reduce((total, message) =>
    total
    + (typeof message.content === "string" ? message.content.length : JSON.stringify(message.content).length)
    + (message.tool_calls ? JSON.stringify(message.tool_calls).length : 0), 0);
  if (size > 1_048_576) throw new CozeError("这条消息超过 1,048,576 字符上限。", 413);
  return messages;
}

/**
 * Read the conversation and the tool declarations of one request.
 * @param body - request body.
 * @returns the normalized messages and the tool options.
 */
export function requestOf(body) {
  const messages = messagesOf(body);
  return { messages, toolOptions: normalizeTools(body) };
}

export async function directReply({
  access,
  body,
  signal,
  options = {},
  project = resolveProject,
  invoke = inference,
  extended = projectReply,
  route = routeOfModel,
}) {
  const projectId = await project(access, signal, options);
  const { messages, toolOptions } = requestOf(body);
  const payload = {
    ...body,
    messages,
    tools: toolOptions.tools,
    tool_choice: toolOptions.toolChoice,
    parallel_tool_calls: toolOptions.parallelToolCalls,
  };
  if (route === routeOfModel && invoke === inference
      && extended === projectReply && !hasModelRoutes(access)) {
    try {
      await directModels(access, signal, { projectId, ...options });
    } catch (error) {
      if (error?.status === 401) throw error;
    }
  }
  const modelRoute = route(body.model, access);
  if (modelRoute === "project" && isNativeOnly()) {
    throw new CozeError(
      `当前已启用 COZE_NATIVE_ONLY（仅原生模型模式），模型 ${body.model} 属于云端桥接通道，`
      + "无法在当前模式下使用。请切换到原生工具调用通道模型，或取消 COZE_NATIVE_ONLY。",
      400,
    );
  }
  if (modelRoute === "project") {
    return extended({
      access,
      projectId,
      model: body.model,
      messages,
      toolOptions,
      stream: body.stream === true,
      chatMode: options?.cozeChatMode,
      signal,
    });
  }
  // A merged alias keeps the client-visible ID but calls the native model that
  // actually serves it, and asks inference to echo the client ID back.
  return invoke({
    access,
    projectId,
    body: {
      ...payload,
      model: upstreamModelId(body.model, access),
      responseModel: body.model,
    },
    signal,
  });
}
