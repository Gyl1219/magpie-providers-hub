import { CozeError, cozeFailure, redact } from "./cli.mjs";
import { normalizeTools } from "./tool-protocol.mjs";

const origin = "https://integration.coze.cn";
const cataloguePath = "/api/v1/integration/llm/models/list";
const chatPath = "/api/v3/chat/completions";

function failure(data, status) {
  const code = data?.error?.code ?? data?.code;
  const detail = data?.error?.message ?? data?.msg ?? data?.message;
  if (String(code) === "ErrNotFound" || /model not found/i.test(String(detail))) {
    return new CozeError("当前扣子项目不能使用所选模型，请刷新模型列表。", 400);
  }
  return cozeFailure({
    code,
    message: typeof detail === "string" ? redact(detail).slice(0, 240) : "",
    status,
    fallback: "扣子模型服务请求失败。",
  });
}

function projectHeaders(projectId) {
  return {
    "X-Coze-Project-Id": projectId,
    "X-Coze-Runtime-Platform": "local",
    "X-Coze-Project-Env": "DEV",
  };
}

async function readJson(response) {
  try { return await response.json(); } catch { return null; }
}

export async function readInferenceModels({ access, projectId, signal, fetcher = fetch }) {
  const response = await fetcher(origin + cataloguePath, {
    method: "POST", redirect: "error",
    headers: { ...projectHeaders(projectId), Authorization: "Bearer " + access, "Content-Type": "application/json" },
    body: "{}", signal,
  });
  const data = await readJson(response);
  if (!response.ok || !data || (data.code != null && Number(data.code) !== 0)) throw failure(data, response.status);
  if (!Array.isArray(data.data?.model_info_list)) throw new CozeError("扣子返回的直连模型目录无法识别。", 502);
  return data.data.model_info_list;
}

/**
 * Build the request body for the direct channel.
 * @param body - the request body.
 * @param stream - whether the client asked for a stream.
 * @param toolOptions - the normalized tool declarations.
 * @returns the upstream request body.
 */
export function directBody(body, stream, toolOptions = normalizeTools(body)) {
  const allowed = [
    "messages", "temperature", "top_p", "frequency_penalty", "presence_penalty",
    "max_tokens", "max_completion_tokens", "response_format", "reasoning_effort",
    "thinking_type", "stop",
  ];
  const out = { model: body.model, stream };
  for (const key of allowed) if (body[key] !== undefined) out[key] = body[key];
  if (toolOptions.active) {
    out.tools = toolOptions.tools;
    out.tool_choice = toolOptions.toolChoice;
    if (toolOptions.parallelToolCalls === false) out.parallel_tool_calls = false;
  }
  out.messages = normalizeDeveloperRoles(out.messages ?? []);
  return out;
}

// Some gateways reject the `developer` role, so it travels as `system`. A
// developer message that Codex inserts in the middle of the conversation
// would become a trailing system message that some models answer instead of
// the user, so such a message is merged into the leading system message.
function normalizeDeveloperRoles(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const out = [];
  const merged = [];
  let headSystem = -1;
  let conversationStarted = false;
  for (const message of list) {
    const role = message?.role;
    if (role === "system" && headSystem < 0) headSystem = out.length;
    if (role === "user" || role === "assistant" || role === "tool") {
      conversationStarted = true;
    }
    if (role !== "developer") {
      out.push(message);
      continue;
    }
    if (!conversationStarted) {
      // A leading developer message keeps its place as a system message.
      out.push({ ...message, role: "system" });
      if (headSystem < 0) headSystem = out.length - 1;
      continue;
    }
    if (typeof message.content === "string") {
      merged.push(message.content);
      continue;
    }
    // A multimodal developer message keeps its place so no data is lost.
    out.push({ ...message, role: "system" });
  }
  if (merged.length) {
    const text = merged.join("\n\n");
    const head = headSystem >= 0 ? out[headSystem] : null;
    if (head && typeof head.content === "string") {
      out[headSystem] = { ...head, content: `${head.content}\n\n${text}` };
    } else {
      out.unshift({ role: "system", content: text });
    }
  }
  return out;
}

function parseEvent(block) {
  const data = block.split(/\r?\n/).find(line => line.startsWith("data:"))?.slice(5).trim();
  if (!data || data === "[DONE]") return null;
  try { return JSON.parse(data); } catch { throw new CozeError("扣子直连模型返回了无效的流式事件。", 502); }
}

// Coze reports an unusable account or model inside an HTTP 200 stream, so the
// first event is buffered and checked before Magpie is told the request
// succeeded. Otherwise the failure reaches the client as an empty reply.
async function withDone(response) {
  if (!response.body) {
    throw new CozeError("扣子直连模型没有返回可读取的回复。", 502);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const chunks = [];
  let head = "";
  let ended = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      head += decoder.decode();
      ended = true;
      break;
    }
    chunks.push(value);
    head += decoder.decode(value, { stream: true });
    if (/\r?\n\r?\n/.test(head)) break;
  }
  const blocks = head.split(/\r?\n\r?\n/);
  if (!ended) blocks.pop();
  const events = blocks.map(parseEvent).filter(Boolean);
  const rejected = events.find(event => event.error);
  if (rejected) {
    await reader.cancel().catch(() => {});
    throw failure(rejected, response.status);
  }
  if (!events.length && ended) {
    await reader.cancel().catch(() => {});
    throw new CozeError("扣子直连模型没有返回可读取的回复。", 502);
  }
  let tail = head.slice(-256);
  const body = new ReadableStream({
    async start(controller) {
      try {
        for (const chunk of chunks) controller.enqueue(chunk);
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          tail = (tail + decoder.decode(value, { stream: true })).slice(-256);
          controller.enqueue(value);
        }
        tail += decoder.decode();
        if (!/data:\s*\[DONE\]\s*$/.test(tail)) {
          controller.enqueue(encoder.encode((tail.endsWith("\n\n") ? "" : "\n\n") + "data: [DONE]\n\n"));
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) { return reader.cancel(reason); },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } });
}

// Merge the tool call deltas of one turn, which arrive split by index.
function mergeToolCalls(target, deltas) {
  for (const delta of deltas ?? []) {
    const index = Number.isInteger(delta?.index) ? delta.index : target.size;
    const entry = target.get(index) ?? {
      index, id: "", type: "function", function: { name: "", arguments: "" },
    };
    if (typeof delta.id === "string" && delta.id) entry.id = delta.id;
    if (typeof delta.type === "string" && delta.type) entry.type = delta.type;
    if (typeof delta.function?.name === "string") entry.function.name += delta.function.name;
    if (typeof delta.function?.arguments === "string") entry.function.arguments += delta.function.arguments;
    target.set(index, entry);
  }
}

export async function inference({ access, projectId, body, signal, fetcher = fetch }) {
  const stream = body.stream === true;
  const toolOptions = normalizeTools(body);
  const response = await fetcher(origin + chatPath, {
    method: "POST", redirect: "error",
    headers: {
      ...projectHeaders(projectId), Authorization: "Bearer " + access, "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify(directBody(body, true, toolOptions)), signal,
  });
  if (!response.ok) throw failure(await readJson(response), response.status);
  if (stream) return withDone(response);

  const text = await response.text();
  let content = "";
  let reasoning = "";
  let finish = null;
  let usage;
  let done = false;
  const toolCalls = new Map();
  for (const block of text.split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue;
    if (block.split(/\r?\n/).some(line =>
      line.startsWith("data:") && line.slice(5).trim() === "[DONE]"
    )) done = true;
    const event = parseEvent(block);
    if (event?.error) throw failure(event, 502);
    const choice = event?.choices?.[0];
    if (choice) {
      content += choice.delta?.content ?? "";
      reasoning += choice.delta?.reasoning_content ?? "";
      mergeToolCalls(toolCalls, choice.delta?.tool_calls);
      finish = choice.finish_reason ?? finish;
    }
    usage = event?.usage ?? usage;
  }
  if (!done && !finish) throw new CozeError("扣子直连模型在本轮完成前断开了连接。", 502);
  const calls = [...toolCalls.values()].sort((left, right) => left.index - right.index);
  if (!content && !reasoning && !calls.length) {
    throw new CozeError("扣子直连模型未返回文本。", 502);
  }
  const message = { role: "assistant", content: content || (calls.length ? null : "") };
  if (reasoning) message.reasoning_content = reasoning;
  if (calls.length) {
    message.tool_calls = calls.map(call => ({
      id: call.id || `call_${call.index}`,
      type: call.type,
      function: { name: call.function.name, arguments: call.function.arguments || "{}" },
    }));
    finish = finish || "tool_calls";
  }
  return Response.json({
    id: "coze-direct", object: "chat.completion", created: Math.floor(Date.now() / 1000),
    model: body.responseModel ?? body.model,
    choices: [{ index: 0, message, finish_reason: finish || "stop" }],
    ...(usage ? { usage } : {}),
  });
}
