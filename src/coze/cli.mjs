import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const maxRecord = 8 * 1024 * 1024;
const directHosts = [
  "coze.cn",
  ".coze.cn",
  "www.coze.cn",
  "api.coze.cn",
  "code.coze.cn",
  "integration.coze.cn",
];

// Magpie inherits the desktop proxy settings. Coze's official endpoints are
// reachable directly, and keeping them outside a stale local proxy prevents
// model refresh and app login from failing before they reach Coze.
//
// Only the CLI child process gets this list. Never rewrite process.env here:
// every plugin shares this host process, so a global NO_PROXY edit would change
// their proxying too and clobber whatever the user configured.
function withDirectCozeNetwork(base) {
  const entries = String(base || "").split(",").map(item => item.trim()).filter(Boolean);
  const missing = directHosts.filter(host => !entries.some(entry =>
    entry === host || entry === host.replace(/^\./, "")
  ));
  if (!missing.length) return entries.join(",");
  return [...entries, ...missing].join(",");
}

export class CozeError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

const secrets = /Bearer\s+\S+|(?:pat|sat|oauth|czu)_[\w.-]+/gi;

// Coze returns the account-level failures users actually hit as ordinary
// request errors, some of them on an HTTP 200 body, so the wording has to be
// inspected to tell a depleted account apart from a broken connection.
const billingWording = /积分|额度|余额|资源点|权益|欠费|充值|quota|credit|balance|billing|insufficient/i;
const reauthWording = /未登录|未授权|认证失败|登录已失效|please log in|not logged|unauthor|login/i;
const permissionWording = /无权限|无访问权限|权限不足|forbidden|permission denied/i;
// Codes Coze uses when the OAuth credential behind a request is no longer valid.
const reauthCodes = new Set(["700012006", "190000007", "1142900206"]);

export function redact(value) {
  return String(value ?? "").replace(secrets, "[已隐藏]").trim();
}

// Build the error Magpie shows for a failed upstream call. The status decides
// how Magpie reacts: 401 asks the user to sign in again, 429 is shown as a
// quota or rate problem, and anything else stays a plain upstream failure.
export function cozeFailure({ code, message, status = 0, fallback = "扣子接口请求失败。" }) {
  const key = String(code ?? "");
  const detail = redact(message) || fallback;
  let error;
  if (status === 403) {
    error = new CozeError(detail, 403);
  } else if (reauthCodes.has(key) || status === 401
      || (reauthWording.test(detail) && !billingWording.test(detail)
        && !permissionWording.test(detail))) {
    error = new CozeError(`扣子登录状态已失效，请在 Magpie 中重新登录扣子直连。（${detail}）`, 401);
    // Magpie drops the stored credential on signIn so the next call reopens
    // the official authorization page instead of retrying a dead token.
    error.signIn = "expired";
  } else if (permissionWording.test(detail)) {
    error = new CozeError(detail, 403);
  } else if (billingWording.test(detail)) {
    error = new CozeError(
      `当前扣子账号的模型额度不足，请充值或改用有额度的账号。（${detail}）`, 429,
    );
  } else if (status === 429) {
    error = new CozeError(`扣子请求过于频繁，请稍后重试。（${detail}）`, 429);
  } else {
    error = new CozeError(detail, status >= 400 && status <= 599 ? status : 502);
  }
  error.message = error.message.slice(0, 320);
  return error;
}

export function errorBody(error) {
  const status = Number(error?.status) || 502;
  const type = status === 401 ? "authentication_error"
    : status === 429 ? "rate_limit_error"
    : status < 500 ? "invalid_request_error" : "upstream_error";
  return { error: { message: error?.message ?? String(error), type, code: status } };
}

function cliFailure(exitCode, stderr) {
  // The JSON formatter writes a pretty-printed diagnostic to stderr. Other
  // stderr lines can contain user input, so never repeat the whole log.
  const start = stderr.lastIndexOf('\n{');
  let detail = {};
  try { detail = JSON.parse(stderr.slice(start < 0 ? 0 : start + 1).trim()); } catch {}
  const code = detail.code ?? "";
  // The CLI exit code is the only status signal here, so read the message too.
  const status = exitCode === 2 || /^E?2\d{3}$/.test(String(code)) ? 401
    : exitCode === 4 || /^E?1\d{3}$/.test(String(code)) ? 400
      : /^E?4\d{3}$/.test(String(code)) ? 429 : 0;
  return cozeFailure({
    code,
    message: typeof detail.desc === "string" ? detail.desc.slice(0, 300)
      : `扣子 CLI 请求失败（${code || exitCode}）。`,
    status,
  });
}

// Regular commands print indented JSON. The session renderer writes one
// compact JSON object per event, followed by an optional indented task record.
export function readRecords(stream, onRecord) {
  return (async () => {
    let partial = "";
    let last;
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      if (!partial && !/^[{[]/.test(line)) continue;
      partial += line + "\n";
      if (partial.length > maxRecord) throw new CozeError("扣子返回的单条事件超过 8 MiB。");
      const trimmed = line.trimEnd();
      const singleLine = partial === line + "\n";
      const closes = singleLine ? /[}\]]$/.test(trimmed)
        : trimmed === "}" || trimmed === "]";
      if (!closes) continue;
      try { last = JSON.parse(partial); }
      catch { throw new CozeError("扣子 CLI 返回了无效的 JSON 事件。"); }
      partial = "";
      onRecord?.(last);
    }
    if (partial) throw new CozeError("扣子的 JSON 事件在传输中断开了。");
    return last;
  })();
}

// Under Bun the CLI must run on a real Node >= 22.13. A GUI app's PATH often
// has no Node at all, so check the version up front and say exactly what is
// missing instead of failing later with a generic spawn error.
function assertNodeRuntime(node) {
  let out;
  try {
    out = execFileSync(node, ["--version"], { encoding: "utf8", timeout: 10_000 }).trim();
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new CozeError("找不到 Node.js：扣子登录需要 Node.js 22.13 或更新版本，请先安装并确保在 PATH 中，再重试。");
    }
    throw new CozeError("无法运行 Node.js 检查版本：扣子登录需要 Node.js 22.13 或更新版本。");
  }
  const m = /^v?(\d+)\.(\d+)/.exec(out);
  const major = m ? Number(m[1]) : 0;
  const minor = m ? Number(m[2]) : 0;
  if (major < 22 || (major === 22 && minor < 13)) {
    throw new CozeError(`扣子登录需要 Node.js 22.13 或更新版本，当前是 ${out || "未知版本"}。请升级 Node.js 后重试。`);
  }
}

async function runCli(directory, env, args, { input = "", signal, onRecord } = {}) {
  signal?.throwIfAborted();
  // The CLI is vendored under vendor/coze-cli (MIT, ByteDance) so we control
  // its dependency set and never pull the unpinned `skills@latest` at install.
  const bin = fileURLToPath(new URL("../../vendor/coze-cli/bin/main", import.meta.url));
  // Under Bun (magpie's plugin host) process.execPath is bun, but @coze/cli only
  // runs on Node >= 22.13. A GUI app's PATH often has no `node`, so prefer the
  // Node the host exports and only fall back to PATH when nothing better exists.
  const node = process.versions.bun ? "node" : process.execPath;
  if (process.versions.bun) assertNodeRuntime(node);
  const child = spawn(node, [bin, ...args, "--format", "json", "--no-color"], {
    cwd: directory, env, windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"],
  });
  const stop = () => child.kill();
  signal?.addEventListener("abort", stop, { once: true });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (part) => { stderr = (stderr + part).slice(-8192); });
  const closed = new Promise((resolve) => {
    child.once("close", resolve);
    child.once("error", () => resolve(-1));
  });
  const spawned = new Promise((resolve, reject) => {
    child.once("error", (error) => reject(new CozeError(
      error.code === "ENOENT"
        ? "找不到可用的 Node.js（扣子 CLI 需要 22.13 或更新版本）。请安装 Node.js 后重试。"
        : "无法启动扣子 CLI。"
    )));
    child.once("spawn", resolve);
  });
  // EPIPE can arrive when the CLI exits on validation before consuming stdin.
  child.stdin.on("error", () => {});
  child.stdin.end(input, "utf8");
  try {
    const [record, exitCode] = await Promise.all([readRecords(child.stdout, onRecord), closed, spawned]);
    signal?.throwIfAborted();
    if (exitCode !== 0) throw cliFailure(exitCode, stderr);
    return record;
  } finally {
    signal?.removeEventListener("abort", stop);
    if (child.exitCode === null && child.signalCode === null) stop();
    await closed;
  }
}

export async function withCli(access, fn) {
  const directory = await mkdtemp(join(tmpdir(), "magpie-coze-"));
  try {
    // CLI expands @file only inside its working tree. Keep that directory
    // empty, separate from its temporary profile, even for long user prompts.
    const work = join(directory, "input");
    const profile = join(directory, "profile");
    await Promise.all([mkdir(work, { mode: 0o700 }), mkdir(profile, { mode: 0o700 })]);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(PATH|PATHEXT|SystemRoot|WINDIR|COMSPEC|TMP|TEMP|TMPDIR|LANG|LC_ALL|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|NODE_USE_ENV_PROXY)$/i.test(key)
    ));
    Object.assign(env, {
      HOME: profile, USERPROFILE: profile, COZE_CONFIG_FILE: join(profile, "config.json"),
      CI: "1", COZE_CLI_NO_UPDATE_NOTIFIER: "1", COZE_CLI_NO_SKILL_NOTIFIER: "1",
      COZE_DISABLE_TELEMETRY: "true", NO_COLOR: "1",
      ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
    });
    // Scope the direct-host bypass to this child only (see withDirectCozeNetwork).
    const noProxy = withDirectCozeNetwork(env.NO_PROXY || env.no_proxy || "");
    if (noProxy) { env.NO_PROXY = noProxy; env.no_proxy = noProxy; }
    if (access) env.COZE_API_TOKEN = access;
    return await fn((args, options) => runCli(work, env, args, options));
  } finally {
    // Only this call's private mkdtemp directory is ever removed.
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
  }
}
