import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { CozeError, withCli } from "./cli.mjs";

const oauth = "https://api.coze.cn/api/permission/oauth2";

async function post(path, data, signal) {
  const timeout = AbortSignal.timeout(20_000);
  const response = await fetch(oauth + path, {
    method: "POST", redirect: "error", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data), signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  let result;
  try { result = await response.json(); } catch {
    throw new CozeError(`扣子授权服务返回了无法读取的响应（HTTP ${response.status}）。`);
  }
  if (!response.ok && !result?.error) throw new CozeError(`扣子授权服务返回 HTTP ${response.status}。`);
  return result;
}

function oauthFailure(result) {
  const code = String(result?.error || "invalid_response");
  const messages = {
    access_denied: "你已取消扣子授权。",
    expired_token: "扣子授权链接已过期，请在 Magpie 中重新登录。",
    invalid_grant: "扣子授权已失效，请在 Magpie 中重新登录。",
    invalid_client: "扣子没有接受当前 CLI 的客户端标识。",
  };
  const error = new CozeError(messages[code] || "扣子授权服务未接受请求，请重试。", 401);
  if (["invalid_grant", "expired_token"].includes(code)) error.signIn = "expired";
  return error;
}

function tokens(result, priorRefresh) {
  if (result?.error) throw oauthFailure(result);
  const seconds = Number(result?.expires_in);
  const refresh = result?.refresh_token || priorRefresh;
  if (typeof result?.access_token !== "string" || !result.access_token || typeof refresh !== "string"
      || !refresh || !Number.isFinite(seconds) || seconds <= 0) throw oauthFailure({});
  // Coze's token endpoint returns Unix seconds. Some deployments use a lifetime.
  const expires = seconds >= 1_000_000_000 ? seconds * 1000 : Date.now() + seconds * 1000;
  if (expires <= Date.now()) throw oauthFailure({ error: "expired_token" });
  return { access: result.access_token, refresh, expires };
}

async function cliClientId(signal) {
  const info = await withCli(null, run => run(["config", "get", "clientId"], { signal }));
  if (info?.key !== "clientId" || typeof info.value !== "string" || !info.value.endsWith(".app.coze")) {
    throw new CozeError("无法读取官方扣子 CLI 的 OAuth 客户端标识。");
  }
  return info.value;
}

async function accountProfile(access, signal) {
  const timeout = AbortSignal.timeout(8_000);
  const opts = { signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
  try {
    const info = await withCli(access, run => run(["auth", "status"], opts));
    return info?.user ?? {};
  } catch {
    signal?.throwIfAborted();
    return {};
  }
}

export async function authorize(_inputs, { signal } = {}, {
  request = post, client = cliClientId, profile = accountProfile,
  pause = (ms, abort) => delay(ms, undefined, { signal: abort }),
} = {}) {
  const clientId = await client(signal);
  const code = await request("/device/code", { client_id: clientId }, signal);
  if (code?.error || !code?.device_code || !code?.verification_uri || !code?.user_code) throw oauthFailure(code);
  const url = new URL(code.verification_uri);
  if (url.protocol !== "https:" || url.username || url.password || url.port
      || !(url.hostname === "coze.cn" || url.hostname.endsWith(".coze.cn"))) {
    throw new CozeError("扣子返回的授权网址无效。");
  }
  url.searchParams.set("user_code", String(code.user_code));
  const lifetime = Number(code.expires_in ?? 300);
  if (!Number.isFinite(lifetime) || lifetime <= 0) throw oauthFailure(code);
  const until = Date.now() + lifetime * 1000;
  let interval = Math.max(1, Number(code.interval) || 5) * 1000;
  return {
    url: url.href, method: "auto",
    instructions: "请在扣子官网确认 Coze CLI 授权。确认后会自动登录 Magpie，可以关闭授权页。",
    async callback(_code, context = {}) {
      const abort = signal && context.signal && signal !== context.signal
        ? AbortSignal.any([signal, context.signal])
        : context.signal ?? signal;
      for (;;) {
        abort?.throwIfAborted();
        if (Date.now() >= until) throw oauthFailure({ error: "expired_token" });
        await pause(Math.max(0, Math.min(interval, until - Date.now())), abort);
        const result = await request("/token", {
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          client_id: clientId, device_code: code.device_code,
        }, abort);
        if (result?.error === "slow_down") { interval += 5_000; continue; }
        if (result?.error === "authorization_pending") continue;
        const credential = tokens(result);
        const user = await profile(credential.access, abort);
        const id = user?.user_id ?? user?.id;
        return {
          type: "success", ...credential, clientId,
          cozeAccount: id ? String(id) : randomUUID(),
          ...(id ? { accountId: String(id) } : {}),
          ...(user?.name || user?.user_name ? { name: user.name || user.user_name } : {}),
        };
      }
    },
  };
}

export async function refresh(auth, _provider, request = post) {
  if (!auth?.refresh || !auth.clientId) throw oauthFailure({ error: "invalid_grant" });
  return tokens(await request("/token", {
    grant_type: "refresh_token", refresh_token: auth.refresh, client_id: auth.clientId,
  }), auth.refresh);
}
