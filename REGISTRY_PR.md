# REGISTRY_PR.md — magpie 社区 registry 条目与 PR 材料

> 目标：维护 `magpie-community/plugins` 的 `registry.json` 中
> `magpie-providers-hub` 条目。
>
> **线上现状（2026-12-11 实测 `registry.json` @ main `25a50e3f`）**：条目为
> **14 条 providers** —— #1956 合入 13 条、#2020 合入 `hub-qwenwork-intl` 到 14 条；
> **没有 `hub-marvis`**。
>
> **已提交 PR #2321（14 → 15）**：新增 `coze`（扣子 Coze，`coze.cn`），本仓第一条
> **provider id 不戴 `hub-` 前缀**的渠道（用户拍板裸写 `coze`）。
> 分支 `Gyl1219/plugins:registry/coze`，commit `f9dc6f31`，base `main`；
> diff 只有 `registry.json`（+3 −2），改后 `summary.zh` 698 字 / `summary.en` 1362 字符。
>
> **硬前置（已满足）**：npm **0.13.21** 已发布（`latest`，67 文件，shasum
> `0c8aaf500726ab646d8565141ce47e7678a744b3`），tarball 内含 `package/src/coze.mjs`
> 与 8 个 `package/src/coze/*.mjs`。先合 registry 再发版会让用户装到空的 `coze` 供应商。
>
> **#1999（Marvis）**：仍是独立在途 PR，未登记；`coze` 在 PR #2321 在途。
> 所以 registry 侧仍是 14 条，而**本仓随包 18 条**（含未登记的 `hub-marvis`、`coze`、`hub-quwork`、`hub-doubao`）。
> 下文凡写「16 条」/「17 条」，指当时的随包渠道数（历史原文不改写）；当前随包已 18 条，
> registry 的实际计数以 `providers` 数组为准。
>
> 历史口径（#1999 的 14 条、qwenwork-intl 的 15 条）保留在下文，不改写。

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

Marvis 单独说明（#1999 的审核材料，原样保留）：

| 项 | 状态 |
|---|---|
| 进程内存读取 / C# 或 PowerShell 注入脚本 | **已删除**（不再有 `ReadProcessMemory`、`-ExecutionPolicy Bypass`） |
| 导入桌面客户端登录态 | **已删除**（不读本机 `%APPDATA%` 登录文件、不复制 refresh_token） |
| 登录方式 | 只有 QQ / 微信两条：在隔离 Chromium profile 里走 OAuth，取静态槽位 token |
| 签到 | 无签到端点，`checkin()` 恒 `inactive` |
| 待 maintainer 确认 | 域名 `yybadaccess.3g.qq.com` 与 QQ/微信 OAuth app id 的借用是否可接受 |

## 一、registry.json 的条目（20 条随包渠道）

> ⚠️ 这段不要手抄。它由 `package.json` 的 `files` 与 `tools/registry-entry.mjs`
> 的 `SHIPPED_IDS` / `SUMMARY` 生成：
>
> ```bash
> node tools/registry-entry.mjs          # 打印条目片段
> node tools/registry-entry.mjs --check  # 校验条数、files 一致性、摘要规则
> ```
>
> 当前实跑结果：**20 条渠道，`summary.zh` 699 字，`summary.en` 1381 字符**。

```json
{
  "package": "magpie-providers-hub",
  "name": "Providers Hub",
  "providers": [
    "coze",
    "hub-accio",
    "hub-astudio",
    "hub-autoclaw",
    "hub-autoclaw-cn",
    "hub-codely",
    "hub-doubao",
    "hub-lobsterai",
    "hub-loomy",
    "hub-magicrew",
    "hub-magicrew-intl",
    "hub-marvis",
    "hub-modelscope",
    "hub-monkeycode",
    "hub-monkeycode-intl",
    "hub-qiniu",
    "hub-quwork",
    "hub-qwenwork-intl",
    "hub-today",
    "hub-today-intl"
  ],
  "community": true,
  "summary": {
    "en": "Twenty providers in one install: AStudio, Accio, LobsterAI, MagiCrew (CN + Intl), AutoClaw (Intl + CN), Loomy, MonkeyCode (CN + Intl), Qiniu MaaS, Tencent Marvis, Today (CN + Intl), QwenWork (Intl), Coze, QuWork, Doubao, ModelScope, Codely. Per channel: own sign-in, metering, failover. AStudio: Spark + DeepSeek, daily points. Accio: 15 models by multiplier. LobsterAI: DeepSeek/GLM/Kimi, image input. MagiCrew: points banded by expiry. AutoClaw: desktop login or pasted token; import rotates refresh token, signs out desktop; no web OAuth/SMS; one balance. Loomy: WeChat QR or SMS. MonkeyCode: sign-in swaps key, three quota tiers. Qiniu MaaS: sk- key for inference; AK/SK for usage. Marvis: QQ/WeChat OAuth in an isolated profile; no memory/sign-in import, no check-in. Today: paste a session cookie; requests stay in your chat, may enter memory; no tool calls, one account at a time; Intl OTP missing. QwenWork: device-flow sign-in, three tiers. Coze: device-code sign-in via the CLI; native tool and cloud-bridge channels; credits expire. QuWork: browser sign-in reads session, sk- token for inference. Doubao: paste a Cookie; catalog/chat/quota/check-in; tools by prompt. ModelScope: paste an ms- key; OpenAI-compatible; Magicube balance. Codely: device-code sign-in; points per bucket; minted sk- key, signed inference. Third-party adapter of iJetLi/dsh-providers-hub (MIT).",
    "zh": "二十条供应商一起装：AStudio（讯飞）、Accio（阿里）、LobsterAI、超级麦吉 MagiCrew（国内+国际）、AutoClaw（国内+国际）、Loomy（讯飞）、MonkeyCode（国内+国际）、七牛云 MaaS、腾讯 Marvis、Today（国内+国际）、千问办公 QwenWork、扣子 Coze、QuWork、豆包 Doubao、ModelScope（魔搭）、Codely（团结引擎）。各自登录与额度。AStudio：星火/DeepSeek，签到送积分。Accio：15 模型倍率。LobsterAI：DeepSeek/GLM/Kimi，可看图。MagiCrew：积分按到期分档。AutoClaw：读桌面态或贴 token；导入需重登；无网页 OAuth 与短信；同一积分。Loomy：微信扫码或短信。MonkeyCode：登录换 Key，三档额度。七牛云：sk- Key 调模型，AK/SK 读量。Marvis：QQ/微信隔离浏览器 OAuth；无签到。Today：贴 Cookie；留主对话、可能进记忆；不支持工具；同账号串行；国际站验证码缺。千问办公：设备流登录，三档模型。扣子 Coze：CLI 设备码登录；原生工具与云桥两通道；积分过期作废。QuWork：浏览器登录读会话，sk- token 推理。豆包：贴 Cookie，目录/对话/额度/签到，工具走提示词。ModelScope：贴 ms- Key，OpenAI 兼容，魔粒额。Codely：设备码登录；积分按桶；换发 sk- 键签名推理。适配自 iJetLi/dsh-providers-hub（MIT）。"
  }
}
```

### 摘要规则

`assertSummary()` 守住以下几条：

 1. 第一句必须是**二十条渠道的总览**，`OVERVIEW_NAMES` 逐项检查；
2. 之后每渠道一句要点，写清登录方式、额度形态和真实能力边界；
3. `summary.zh` ≤ **700 字**，`summary.en` ≤ **1400 字符**；
4. 不以七牛收尾；
5. **不在摘要里写绿标 / 防冒名说明**：绿标由 registry 的 `community: true`
   决定，摘要的有限位置应留给渠道说明。仓库 README 仍可保留作者与来源提示。

### 只登记随包发售的渠道

`providers` 必须与用户从 npm 包实际加载到的渠道一一对应，否则 magpie 里会出现
空供应商。当前分类：

- **随包并登记（20 条）**：`SHIPPED_IDS`（含 `hub-marvis`、`hub-qwenwork-intl`、`hub-quwork`、`hub-doubao`、`hub-modelscope`、`hub-codely`）；
- **注册但不随包、不登记**：`hub-baizhi`；
- **源码在、注册点未接回、不登记**：当前没有（`hub-qwenwork-intl` 已接回）；
- **私有渠道**：当前没有；机制仍保留给未来的 `PRIVATE_IDS`。

`index.mjs` 与 `src/aggregate.mjs` 对 baizhi 是 `existsSync + 动态 import`：
发布包没有对应文件时安全跳过，不会因为少一个文件导致整个插件入口加载失败。
Marvis 与 qwenwork-intl 现在都随包，所以它们在发布目录里一定存在；
`src/qwenwork-intl.mjs` 静态 import 了 `src/qwenwork-intl-cosy.mjs`，两个文件必须同时在
`files` 里，否则发布包 import 会悬空（`tests/package-files.test.mjs` 会核）。

## 二、本条（16 条）的更新口径

在 15 条之上再新增 `coze`（扣子 Coze，`coze.cn`）。这是本仓第一条**裸 provider id**：

- **命名**：渠道 id `coze`、providerId 裸写 `coze`、显示名「扣子 Coze」。
  `hub-` 前缀是本仓自定约定（为了不与社区独立包抢 provider id），不是 magpie 强制；
  用户拍板这条不戴前缀。magpie 核心只硬校验 `id == Slug(id)`（小写字母/数字/连字符），
  裸 `coze` 合法。第三方 npm 包 `magpie-coze-home` 占用的是 `coze-home`，不冲突。
- **账号槽隔离**：`src/shared.mjs` 的 `OWN_BARE_PROVIDER_IDS = ['coze']` **精确匹配**
  （`key === 'coze'` 或 `'coze#'` 前缀），绝不 `startsWith('coze')` —— 否则会吞掉
  `coze-home` 的槽，违反 PR #502 审核第 3 条（不碰别人的凭据）。
- **登录**：官方 Coze CLI 的 OAuth 客户端 + 设备码。`coze config get clientId` 取
  `*.app.coze` 客户端标识（扣子只给官方 CLI 发了授权，自造 client_id 一律
  `invalid_client`），然后 `POST /api/permission/oauth2/device/code` 取 device_code，
  用户在浏览器确认、插件轮询 `/token`。因此本渠道有**唯一一条运行时依赖**
  `@coze/cli@0.3.11`（MIT），它同时被用来列 project（云端桥接通道要 project_id）。
- **续期**：`POST /api/permission/oauth2/token`（`grant_type=refresh_token`）；
  refresh_token 会轮换，换完立刻通过 `persist` 写回。
- **两条通道**：`integration`（原生工具调用通道，`https://integration.coze.cn/api/v3/chat/completions`，
  目录取 `/api/v1/integration/llm/models/list`）与 `project`（云端桥接通道，走
  `code.coze.cn` 的 project 接口）；按目录登记的通道分流。
- **额度**：`/api/marketplace/trade/credit/*` 读积分余额与批次，批次按
  `expired_at` 过期即作废（窗口字段用 `runsOutAt`，不用 `resetsAt`）；无签到端点，
  `checkin()` 恒 `inactive`。
- **来源**：移植自 npm 包 `magpie-coze-home@0.9.2`（作者 jinghong993，MIT）。
  原包 LICENSE 全文随包（`LICENSES/magpie-coze-home-MIT.txt`），署名见 NOTICE.md。
  社区 registry 里没有扣子 provider（195 条条目里 coze / 扣子 / jinghong 命中 0），
  因此这是**新增未登记渠道**，不触发 #614 的「写清差异」硬要求。
- **前置**：npm **0.13.21 起**。`files` 必须带上 `src/coze.mjs` 与 `src/coze/*.mjs`
  （8 个 vendor 文件；上游的 `provider.mjs` 是它自己的 magpie 插件形态，不 vendor），
  否则发布包 import 悬空。

### 历史：本条（15 条，qwenwork-intl）的更新口径

在 #1999 的 14 条基础上再新增 `hub-qwenwork-intl`（千问办公国际版，`qwenwork.ai`）：

- 登录：包装器设备流 —— 插件打开浏览器，用户在浏览器里完成登录，插件轮询
  `deviceToken/poll` 取票；不接收粘贴回调；
- 续期：`POST /api/v1/deviceToken/refresh`，只认包装器 client 与 `qwenwork://`
  （换成 issuer 的对会 400 `INVALID_REFRESH_REQUEST`）；
- 额度：`account-context` 读 credits；无签到端点（`checkin()` 恒 `inactive`）；
- 模型：国际站三档 `qwork-auto` / `qwork-advanced` / `qwork-ultimate`
  （真机目录 `max_input_tokens` 180000）；
- 对话：上游回 **COSY 信封 SSE**（无论 `stream` 真假），插件解包后流式重编
  `chat.completion.chunk`、非流式聚合成 `chat.completion`；信封内错误冒泡，
  模型不可用 → 400 `invalid_request` 且不带摘号头；
- 前置：npm **0.13.15 起**。必须在本仓接回 5 处注册点、`files` 带上
  `src/qwenwork-intl.mjs` 与 `src/qwenwork-intl-cosy.mjs`、并 bump 发版之后才合。

### #1999（Marvis 单条补登，14 条）的历史口径

以下为 #1999 的原文，不改写：

线上 13 条 → 14 条，只新增 `hub-marvis`（腾讯 Marvis，`marvis.qq.com`）：

- 登录：QQ / 微信，在隔离浏览器 profile 里走 OAuth，**不读进程内存、不导入本机登录态**；
- 额度：上游按请求计费口径展示，无签到端点（`checkin()` 恒 `inactive`）；
- 域名 `yybadaccess.3g.qq.com` 与 OAuth app id 待 maintainer 确认；如不接受，
  可先只合另外 13 条（已由 #1956 合并），本条 PR 单独关闭即可，不影响既有渠道。

npm 版本要求：**0.13.13 起**。0.13.12 仍有免费 scene 旁路并会读本机 svid，不要用；0.13.11 及更早的包内没有 `src/marvis.mjs`，
若 registry 先列出 `hub-marvis` 而用户装到旧包，会出现空供应商。

### #1999 复审（yetone）五条的处置

| # | 要求 | 处置 |
|---|---|---|
| 1 | 删掉免费 scene 旁路（`MARVIS_SCENE` 覆盖 + 描述 memory 免费的注释） | 已删。`Marvis-Scene` 固定 `preload_summary`，无环境变量覆盖；源码守卫测试禁止回退 |
| 2 | 删掉读 Marvis 客户端 device id（`reg query HKCU\SOFTWARE\Tencent\Marvis\Env /v svid`） | 已删。登录兜底改用每次随机的 `newDeviceGuid()`；源码守卫测试禁止出现 `svid` / `deviceGuid` |
| 3 | 提供一条真机成功请求（日期、模型、脱敏状态与回复） | **无法提供**：4100404 是上游 QIMEI/uskey 设备身份门禁，第三方进程过不去（见下节） |
| 4 | 要么在 README 与 registry 摘要都写清会改写身份句，要么别改 prompt | 已披露：README「marvis」节、NOTICE、registry 摘要 zh/en 都写明「把 system/developer 里点名他厂的身份句换成中性中文句（上游拦英文身份句），user 消息不动」 |
| 5 | 修好的 Marvis 必须与这条 registry 改动同名版本 | 本条 PR 要求 **npm 0.13.13 起**；0.13.13 即修复版（scene 钉死、不读 svid、披露身份句改写） |

### 4100404 的结论（给 reviewer）

上游 `iJetLi/dsh-providers-hub` 的 `docs/agent-notes/providers-marvis.md` 记录 2026-11-18 的 24 格实测：不带 system、删掉整个 `Ual-Access-MarvisExt`、换账号，全部 `403 4100404`；真品 `uskey` 是 524 字符 / 解码 392 字节 / 前缀恒 `CsDVDCER` / 约 60 秒 TTL，由 QIMEI SDK 在 agent 进程内生成，第三方进程无法离线复刻。本仓与上游公开实现的请求头字段逐项一致，都过不去；上游 `src/marvis.ts` 自 2026-11-09 `5aad8696` 之后没有 marvis 修复。上游维护者也说过「Marvis 用多了触发风控，只能静置冷却」（`iJetLi/dsh-providers-hub#198`）。因此这条渠道目前对第三方插件实质不可用，不是本仓能修的 bug。

### 本条（16 条）的 Title / Body：扣子 Coze

**实际提交**：PR #2321 —— <https://github.com/magpie-community/plugins/pull/2321>，
head `Gyl1219:registry/coze` @ `f9dc6f31`，base `main` @ `25a50e3f`。

提交时的标题与正文按**线上实际计数**写（14 → 15），与本仓「随包 16 条」不同：
本仓随包 16 条里 `hub-marvis` 未登记（#1999 在途），registry 只列已登记渠道。
下文的模板保留为「16 条」版本，供 marvis 合并后再用一次。

**实际提交的 Title**

```
registry: magpie-providers-hub 登记扣子 Coze（14 → 15 providers）
```

**实际提交的 Body 要点**（全文见 PR #2321）

- 前置：npm 0.13.21 已发布，67 文件，shasum `0c8aaf50…`，tarball 含 `src/coze.mjs` 与 8 个 `src/coze/*.mjs`，`dependencies` 只有 `@coze/cli@0.3.11`；
- 为什么裸 id：核心只校验 `id == Slug(id)`；第三方包占的是 `coze-home`；账号槽**精确匹配**，绝不 `startsWith('coze')`；
- 能力边界：官方 CLI 设备码登录、`integration` / `project` 双通道、14 条兜底目录、积分批次按 `expired_at` 作废、无签到；
- 来源：`magpie-coze-home@0.9.2`（MIT），LICENSE 随包；
- 未重复登记：195 条条目里 coze / 扣子 / jinghong 命中 0；与 `doubao-work` 不是同一服务；
- 验证边界如实写明：608 条单测全绿，但登录 / 目录 / 对话 / 额度**未真机跑通**（需已授权官方 CLI 的扣子账号）；
- 与 #1999 的关系：`hub-marvis` 不在本条 providers 里，本条不改它的状态。

**模板（16 条版，marvis 合并后可用）**

**Title**

```
registry: magpie-providers-hub 登记扣子 Coze（16 providers）
```

**Body**

```markdown
更新 `magpie-providers-hub` 条目：登记 `coze`（扣子 Coze），providers 从 15 条变为 16 条。

**为什么是裸 id**

渠道 id 与 provider id 都写 `coze`，不带本仓惯用的 `hub-` 前缀。`hub-` 是本仓自定约定
（避免与社区独立包抢 provider id），magpie 核心只要求 `id == Slug(id)`。npm 上的第三方包
`magpie-coze-home` 用的是 `coze-home`，两者不冲突；本仓的账号槽识别对裸 `coze` 做
**精确匹配**，不会读到 `coze-home` 的凭据。

**渠道能力边界**

- 登录：官方 Coze CLI 的 OAuth 客户端 + 设备码（`coze config get clientId` → `/device/code` → 轮询 `/token`）；需要运行时依赖 `@coze/cli@0.3.11`。
- 两条通道：`integration`（原生工具调用）与 `project`（云端桥接），按目录登记的通道分流。
- 模型：远端目录拉到就用远端（含 14 条兜底表：GLM / Kimi / DeepSeek / Doubao / Qwen / MiniMax）。
- 额度：`trade/credit/*` 读积分余额与批次，批次过期即作废；无签到端点，`checkin()` 恒 `inactive`。
- 来源：移植自 `magpie-coze-home@0.9.2`（MIT），LICENSE 全文随包。

**摘要修正**

- 总览句 15 → 16 条，加入 `Coze`；English 同步为 `Sixteen providers`。
- 其余渠道文案不变，仍不含绿标 / 防冒名开头（绿标由 `community: true` 决定）。

**前置与验证**

- 必须等 npm **0.13.21 起**的包发布后再合本 PR；
- `node --test --import ./tests/setup.mjs tests/*.test.mjs` 全绿；
- `node tools/registry-entry.mjs --check` 与 `node tools/check-registry-doc.mjs` 通过（16 条，`summary.zh` 655 字，`summary.en` 1380 字符）；
- `npm pack` 后确认包内有 `src/coze.mjs` 与 `src/coze/*.mjs`、无 `src/baizhi.mjs`，解包 import 后恰好 16 个 provider；
- 不写宿主文件，`tests/no-host-writes.test.mjs` 持续覆盖。

来源：[Gyl1219/magpie-providers-hub](https://github.com/Gyl1219/magpie-providers-hub)，是 [iJetLi/dsh-providers-hub](https://github.com/iJetLi/dsh-providers-hub) 的第三方适配（MIT；署名见 README、UPSTREAM.md、NOTICE.md）。

16 条渠道 —— 一渠道一个 id（`hub-<渠道>`，扣子为裸 `coze`），各自登录、额度、开关与故障转移：

`hub-astudio` `hub-accio` `hub-lobsterai` `hub-magicrew` `hub-magicrew-intl`
`hub-autoclaw` `hub-autoclaw-cn` `hub-loomy` `hub-monkeycode`
`hub-monkeycode-intl` `hub-qiniu` `hub-marvis` `hub-today` `hub-today-intl`
`hub-qwenwork-intl` `coze`
```

### 本条（15 条，qwenwork-intl）的 Title / Body（历史）

**Title**

```
registry: magpie-providers-hub 登记千问办公国际版（15 providers）
```

**Body**

```markdown
更新 `magpie-providers-hub` 条目：在 #1999（Marvis，13 → 14）之后，再登记 `hub-qwenwork-intl`，providers 从 14 条变为 15 条。

**为什么现在才登记**

`hub-qwenwork-intl` 的源码早就在仓库里，但此前 chat 未真机验证、注册点按 B 案撤回。本版已把 COSY 信封解包、非流式聚合、信封内错误冒泡修到真机可用，并把 5 处注册点接回、两个源文件放进 `files`。npm 0.13.15 起随包。

**渠道能力边界**

- 登录：包装器设备流，用户在浏览器里完成登录，插件轮询 `deviceToken/poll` 取票；不接收粘贴回调。
- 续期：`POST /api/v1/deviceToken/refresh`，只认包装器 client 与 `qwenwork://`（换成 issuer 的对会 400）。
- 模型：国际站三档 `qwork-auto` / `qwork-advanced` / `qwork-ultimate`，真机目录 `max_input_tokens` 180000。
- 对话：上游回 COSY 信封 SSE（无论 `stream` 真假），插件解包后输出标准 `chat.completion.chunk` SSE / `chat.completion` JSON。
- 无签到端点，`checkin()` 恒 `inactive`。

**摘要修正**

- 总览句 14 → 15 条，并加入 `QwenWork`；English 同步为 `Fifteen providers`。
- 千问办公一句只写真实边界：设备流登录、三档模型。
- 其余渠道文案不变，仍不含绿标 / 防冒名开头（绿标由 `community: true` 决定）。

**前置与验证**

- 必须等 npm **0.13.15 起**的包发布后再合本 PR；
- `node --test --import ./tests/setup.mjs tests/*.test.mjs` 全绿（确切数字见提 PR 时的实跑输出）；
- `node tools/registry-entry.mjs --check` 与 `node tools/check-registry-doc.mjs` 通过（15 条，`summary.zh` 689 字，`summary.en` 1379 字符）；
- `npm pack` 后确认包内有 `src/qwenwork-intl.mjs` / `src/qwenwork-intl-cosy.mjs`、无 `src/baizhi.mjs`，解包 import 后恰好 15 个 provider；
- 不写宿主文件，`tests/no-host-writes.test.mjs` 持续覆盖。

来源：[Gyl1219/magpie-providers-hub](https://github.com/Gyl1219/magpie-providers-hub)，是 [iJetLi/dsh-providers-hub](https://github.com/iJetLi/dsh-providers-hub) 的第三方适配（MIT；署名见 README、UPSTREAM.md、NOTICE.md）。

15 条渠道 —— 一渠道一个 id（`hub-<渠道>`），各自登录、额度、开关与故障转移：

`hub-astudio` `hub-accio` `hub-lobsterai` `hub-magicrew` `hub-magicrew-intl`
`hub-autoclaw` `hub-autoclaw-cn` `hub-loomy` `hub-monkeycode`
`hub-monkeycode-intl` `hub-qiniu` `hub-marvis` `hub-today` `hub-today-intl`
`hub-qwenwork-intl`
```

### #1999 的 Title / Body（历史，保留原文）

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
- `node tools/registry-entry.mjs --check` 与 `node tools/check-registry-doc.mjs` 通过（14 条，`summary.zh` 700 字，`summary.en` 1394 字符）;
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
| #1448 | 防冒名判据 + 登记 `hub-qwenwork-intl` | 已关闭；摘要不再写防冒名句。当时 qwenwork-intl 未接回注册点，故未登记；本条在其接回后补上 |
| #1758 | 加 Today 双渠道（11 → 13） | 已关闭并由 #1956 吸收 |
| #1956 | Today 双渠道 + 摘要修正 + Today 锁/切模型修复 | **已合并**（merge commit `a5e002d9e61108016099e54931ab80d8f78186f7`），条目为 13 条 |
| #1999 | 补登 `hub-marvis`（13 → 14） | 在途；npm 0.13.13 起；仍等域名与 OAuth app id 确认 |
| 本条（15 条） | 登记 `hub-qwenwork-intl`（14 → 15） | 待 #1999 合并后提交；npm 0.13.15 起 |
| 本条（16 条） | 登记 `coze`（扣子 Coze，15 → 16） | 待 0.13.21 发布后提交 |

## 四、合并后验证

```bash
magpie plugin add magpie-providers-hub
# 发现页确认 community 绿标；插件应出现 16 个 provider。
# Marvis 用 QQ / 微信登录一次，确认模型目录、对话与额度展示。
# qwenwork-intl 走一次设备流登录，确认目录三档、流式/非流式对话与额度展示。
# coze 走一次设备码登录（需装 @coze/cli），确认目录 14 条与积分批次额度。
```

npm 包发布后需直查官方 registry 确认版本传播完成；不能只看 publish CI 日志里的
`+ magpie-providers-hub@x.y.z`。

## 五、本文件的自检

```bash
cd magpie-providers-hub

node tools/registry-entry.mjs --check
# registry 条目校验通过：18 条渠道，summary.zh 699 字，summary.en 1377 字符

node tools/check-registry-doc.mjs
# REGISTRY_PR.md 与代码一致：18 条渠道，summary.zh 699 字，summary.en 1377 字符

npm test
```

`tests/registry-doc.test.mjs` 把上述一致性检查搬进 `npm test`：

1. `package.json` 的 `files` 实推集合 == `SHIPPED_IDS`；
2. 只复制 `files` 的发布目录能加载，且 `HubMarvisPlugin` / `HubQwenworkIntlPlugin` / `HubCozePlugin` 存在、
   `HubBaizhiPlugin` 不存在；
3. `PROVIDER_IDS` == 随包 + 本机按需 + 私有，未接回渠道不得混入；
4. `SUMMARY` 通过摘要规则；
5. 本文件 JSON 与代码常量逐项一致；
6. 反向注入（改摘要、删 provider、加私有 id、写徽标文案）必须被报错，防止门禁永远通过。

两个工具都在 `tools/`，不进 npm 包，也不写任何宿主文件。
