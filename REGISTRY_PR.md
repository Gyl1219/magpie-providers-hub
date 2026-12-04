# REGISTRY_PR.md — magpie 社区 registry 条目与 PR 材料

> 目标：维护 `magpie-community/plugins` 的 `registry.json` 中
> `magpie-providers-hub` 条目。
>
> **现状（2026-12-04 实测线上 `registry.json`）**：条目为 **13 条 providers**
> （PR #1956 已由 yetone 合并，含 `hub-today` / `hub-today-intl`），
> 没有 `hub-marvis`。
>
> **本条 PR 只做一件事**：补登 `hub-marvis`，providers 13 → **14**。
> 不改 Today、不改摘要里的既有渠道说明（除总览句加一个名字）。
>
> Marvis 之所以单独拆一条 PR：复审对 `yybadaccess.3g.qq.com` 新域名与借用的
> QQ/微信 OAuth app id 有疑问，需要 maintainer 单独确认，不能拖住另外 13 条已合渠道。
> 进程内存读取（`ReadProcessMemory`）、PowerShell `-ExecutionPolicy Bypass`、
> 「导入本机登录态」已从源码删除，本条 PR 不会带回。

## 〇、审核红线（先自查）

本仓库按 PR #502 的审核标准整改，并有 `tests/no-host-writes.test.mjs` 持续看守：

| 项 | 状态 |
|---|---|
| 自注册（写 magpie 市场缓存） | **已移出发布包** → `tools/register-local.mjs`（仓库内手工工具，不进 npm） |
| 加载探针：市场缓存 mtime/内容零变化 | 通过（审核同款探针） |
| 登录用 Chromium 一次性 profile | 放系统临时目录，不写 `~/.cache/magpie` |
| `child_process` 用途 | 仅登录时拉起浏览器 / AutoClaw 本机凭据探测；模块加载与请求转发时不跑 |
| 凭据落点 | **magpie 账号槽 + 本进程内存**；不写 `~/.config/magpie/<channel>-credential.json` |
| 只读引用 | magpie 模型缓存（只读，作目录兜底） |

Marvis 单独说明（本条 PR 的审核重点）：

| 项 | 状态 |
|---|---|
| 进程内存读取 / C# 或 PowerShell 注入脚本 | **已删除**（不再有 `ReadProcessMemory`、`-ExecutionPolicy Bypass`） |
| 导入桌面客户端登录态 | **已删除**（不读本机 `%APPDATA%` 登录文件、不复制 refresh_token） |
| 登录方式 | 只有 QQ / 微信两条：在隔离 Chromium profile 里走 OAuth，取静态槽位 token |
| 签到 | 无签到端点，`checkin()` 恒 `inactive` |
| 待 maintainer 确认 | 域名 `yybadaccess.3g.qq.com` 与 QQ/微信 OAuth app id 的借用是否可接受 |

## 一、registry.json 的条目（14 条随包渠道）

> ⚠️ 这段不要手抄。它由 `package.json` 的 `files` 与 `tools/registry-entry.mjs`
> 的 `SHIPPED_IDS` / `SUMMARY` 生成：
>
> ```bash
> node tools/registry-entry.mjs          # 打印条目片段
> node tools/registry-entry.mjs --check  # 校验条数、files 一致性、摘要规则
> ```
>
> 当前实跑结果：**14 条渠道，`summary.zh` 699 字，`summary.en` 1342 字符**。

```json
{
  "package": "magpie-providers-hub",
  "name": "Providers Hub",
  "providers": [
    "hub-accio",
    "hub-astudio",
    "hub-autoclaw",
    "hub-autoclaw-cn",
    "hub-lobsterai",
    "hub-loomy",
    "hub-magicrew",
    "hub-magicrew-intl",
    "hub-marvis",
    "hub-monkeycode",
    "hub-monkeycode-intl",
    "hub-qiniu",
    "hub-today",
    "hub-today-intl"
  ],
  "community": true,
  "summary": {
    "en": "Fourteen providers in one install: AStudio, Accio, LobsterAI, MagiCrew (CN + Intl), AutoClaw (Intl + CN), Loomy, MonkeyCode (CN + Intl), Qiniu MaaS, Tencent Marvis, Today (CN + Intl). One provider per channel (hub-<channel>): own sign-in, metering, switch and failover. AStudio: Spark + DeepSeek, daily check-in points; the standalone astudio plugin uses Responses, same points pool. Accio: 15 models billed by multiplier. LobsterAI: DeepSeek/GLM/Kimi, image input. MagiCrew: points banded by expiry. AutoClaw: reads the desktop login or a pasted token; import rotates the one-time refresh token and signs the desktop app out; no web OAuth or SMS here (use opencode-autoclaw-auth); one balance. Loomy: WeChat QR or SMS; opencode-loomy-auth has SMS and pasted session only; one balance. MonkeyCode: sign-in swaps the key, three quota tiers. Qiniu MaaS: sk- API key for inference, optional AK/SK for read-only usage. Marvis: QQ / WeChat OAuth in an isolated browser profile; no process-memory reading, no import of stored sign-in; no check-in endpoint. Today: paste a session cookie; requests stay in your Today main conversation and may be saved to memory; no tool calls, one account serialized. Intl site has email OTP upstream, unimplemented here: cookie only. Third-party adapter of iJetLi/dsh-providers-hub (MIT); no DSH needed at runtime.",
    "zh": "十四条供应商一起装：AStudio（讯飞）、Accio（阿里）、LobsterAI（有道龙虾）、超级麦吉 MagiCrew（国内+国际）、AutoClaw（国内+国际）、Loomy（讯飞）、MonkeyCode（国内+国际）、七牛云 MaaS、腾讯 Marvis、Today（国内+国际）。一渠道一供应商（hub-渠道），各自登录、额度、开关与故障转移。AStudio：星火与 DeepSeek，签到送积分；独立 astudio 插件走 Responses，共用积分池。Accio：15 模型按倍率计费。LobsterAI：DeepSeek/GLM/Kimi，可看图。MagiCrew：积分按到期日分档。AutoClaw：读桌面登录态或贴 token；导入会轮换一次性 refresh_token，桌面客户端会被登出、需重登；不支持网页 OAuth 与短信（用 opencode-autoclaw-auth）；共用同一积分。Loomy：微信扫码或短信；opencode-loomy-auth 只有短信与粘贴 session；共用同一积分。MonkeyCode：登录换 Key，三档额度。七牛云：sk- API Key 调模型，AK/SK 仅用于只读用量。Marvis：QQ / 微信在隔离浏览器里 OAuth，不读进程内存、不导入登录态；无签到端点。Today：贴会话 Cookie；请求留在你的 Today 主对话，也可能被记进记忆；不支持工具调用，同账号串行；国际站上游有邮箱验证码，本插件尚未实现，仍只用 Cookie。第三方适配 iJetLi/dsh-providers-hub（MIT）。"
  }
}
```

### 摘要规则

`assertSummary()` 守住以下几条：

1. 第一句必须是**十四条渠道的总览**，`OVERVIEW_NAMES` 逐项检查；
2. 之后每渠道一句要点，写清登录方式、额度形态和真实能力边界；
3. `summary.zh` ≤ **700 字**，`summary.en` ≤ **1400 字符**；
4. 不以七牛收尾；
5. **不在摘要里写绿标 / 防冒名说明**：绿标由 registry 的 `community: true`
   决定，摘要的有限位置应留给渠道说明。仓库 README 仍可保留作者与来源提示。

### 只登记随包发售的渠道

`providers` 必须与用户从 npm 包实际加载到的渠道一一对应，否则 magpie 里会出现
空供应商。当前分类：

- **随包并登记（14 条）**：`SHIPPED_IDS`（含 `hub-marvis`）；
- **注册但不随包、不登记**：`hub-baizhi`；
- **源码在、注册点未接回、不登记**：`hub-qwenwork-intl`；
- **私有渠道**：当前没有；机制仍保留给未来的 `PRIVATE_IDS`。

`index.mjs` 与 `src/aggregate.mjs` 对 baizhi 是 `existsSync + 动态 import`：
发布包没有对应文件时安全跳过，不会因为少一个文件导致整个插件入口加载失败。
Marvis 现在随包，所以它在发布目录里一定存在。

## 二、本条 PR 的更新口径

线上 13 条 → 14 条，只新增 `hub-marvis`（腾讯 Marvis，`marvis.qq.com`）：

- 登录：QQ / 微信，在隔离浏览器 profile 里走 OAuth，**不读进程内存、不导入本机登录态**；
- 额度：上游按请求计费口径展示，无签到端点（`checkin()` 恒 `inactive`）；
- 域名 `yybadaccess.3g.qq.com` 与 OAuth app id 待 maintainer 确认；如不接受，
  可先只合另外 13 条（已由 #1956 合并），本条 PR 单独关闭即可，不影响既有渠道。

npm 版本要求：**0.13.12 起**。0.13.11 及更早的包内没有 `src/marvis.mjs`，
若 registry 先列出 `hub-marvis` 而用户装到旧包，会出现空供应商。

**Title**

```
registry: magpie-providers-hub 补登 Marvis（14 providers）
```

**Body**

```markdown
更新 `magpie-providers-hub` 条目：补登 `hub-marvis`，providers 从 13 条变为 14 条。其余 13 条已在 #1956 合入，本条只做 Marvis 一件事。

**为什么单独一条 PR**

#1956 复审对 Marvis 的新域名 `yybadaccess.3g.qq.com` 与借用的 QQ/微信 OAuth app id 有疑问。把 Marvis 拆出来，另外 13 条先合，Marvis 等 maintainer 明确后再进——不让一个待确认项拖住已通过复审的渠道。

**Marvis 的安全面（回应 review）**

- 已删除进程内存读取：不再有 `ReadProcessMemory`、C# 扫描脚本、PowerShell `-ExecutionPolicy Bypass`。
- 已删除「导入本机登录态」：不读桌面客户端的登录文件，不复制 refresh_token。
- 只保留 QQ / 微信两条登录：在隔离 Chromium profile 里走 OAuth，回调后写 magpie 账号槽 + 本进程内存。
- 无签到端点，`checkin()` 恒 `inactive`，摘要不宣称有签到。
- 待确认：`yybadaccess.3g.qq.com` 域名与 OAuth app id 的借用是否可接受。若不可接受，本条 PR 可直接关闭，既有 13 条不受影响。

**摘要修正**

- 总览句 13 → 14 条，并加入 `Marvis`；English 同步为 `Fourteen providers`。
- Marvis 一句只写真实能力边界：QQ/微信隔离浏览器 OAuth、不读进程内存、不导入登录态、无签到端点。
- 其余渠道文案不变，仍不含绿标 / 防冒名开头（绿标由 `community: true` 决定）。

**验证**

- `node --test --import ./tests/setup.mjs tests/*.test.mjs` 全绿；
- `node tools/registry-entry.mjs --check` 与 `node tools/check-registry-doc.mjs` 通过（14 条，`summary.zh` 699 字，`summary.en` 1342 字符）;
- `npm pack` 后确认包内有 `src/marvis.mjs`、无 `src/baizhi.mjs`，解包 import 后恰好 14 个 provider；
- 不写宿主文件，`tests/no-host-writes.test.mjs` 持续覆盖。

来源：[Gyl1219/magpie-providers-hub](https://github.com/Gyl1219/magpie-providers-hub)，是 [iJetLi/dsh-providers-hub](https://github.com/iJetLi/dsh-providers-hub) 的第三方适配（MIT；署名见 README、UPSTREAM.md、NOTICE.md）。

14 条渠道 —— 一渠道一个 id（`hub-<渠道>`），各自登录、额度、开关与故障转移：

`hub-astudio` `hub-accio` `hub-lobsterai` `hub-magicrew` `hub-magicrew-intl`
`hub-autoclaw` `hub-autoclaw-cn` `hub-loomy` `hub-monkeycode`
`hub-monkeycode-intl` `hub-qiniu` `hub-marvis` `hub-today` `hub-today-intl`
```

## 三、在途 / 已关闭 PR 的关系

| PR | 内容 | 处理 |
|---|---|---|
| #1112 | 只加 `hub-marvis`（11 → 12） | 已关闭；本条 PR 是它的接续，但要求 npm 先发含 Marvis 的版本 |
| #1448 | 防冒名判据 + 登记 `hub-qwenwork-intl` | 已关闭；摘要不再写防冒名句，qwenwork-intl 未接回注册点，不登记 |
| #1758 | 加 Today 双渠道（11 → 13） | 已关闭并由 #1956 吸收 |
| #1956 | Today 双渠道 + 摘要修正 + Today 锁/切模型修复 | **已合并**（merge commit `a5e002d9e61108016099e54931ab80d8f78186f7`），条目为 13 条 |
| 本条 | 补登 `hub-marvis`（13 → 14） | 待开；npm 0.13.12 起 |

## 四、合并后验证

```bash
magpie plugin add magpie-providers-hub
# 发现页确认 community 绿标；插件应出现 14 个 provider。
# Marvis 用 QQ / 微信登录一次，确认模型目录、对话与额度展示。
```

npm 包发布后需直查官方 registry 确认版本传播完成；不能只看 publish CI 日志里的
`+ magpie-providers-hub@x.y.z`。

## 五、本文件的自检

```bash
cd magpie-providers-hub

node tools/registry-entry.mjs --check
# registry 条目校验通过：14 条渠道，summary.zh 699 字，summary.en 1342 字符

node tools/check-registry-doc.mjs
# REGISTRY_PR.md 与代码一致：14 条渠道，summary.zh 699 字，summary.en 1342 字符

npm test
```

`tests/registry-doc.test.mjs` 把上述一致性检查搬进 `npm test`：

1. `package.json` 的 `files` 实推集合 == `SHIPPED_IDS`；
2. 只复制 `files` 的发布目录能加载，且 `HubMarvisPlugin` 存在、`HubBaizhiPlugin` 不存在；
3. `PROVIDER_IDS` == 随包 + 本机按需 + 私有，未接回渠道不得混入；
4. `SUMMARY` 通过摘要规则；
5. 本文件 JSON 与代码常量逐项一致；
6. 反向注入（改摘要、删 provider、加私有 id、写徽标文案）必须被报错，防止门禁永远通过。

两个工具都在 `tools/`，不进 npm 包，也不写任何宿主文件。