# REGISTRY_PR.md — magpie 社区 registry 条目与 PR 材料

> 目标：维护 `magpie-community/plugins` 的 `registry.json` 中
> `magpie-providers-hub` 条目。当前在途 PR：**#1956**。
>
> **现状（2026-12-04 实测线上 `registry.json`）**：条目为 **11 条 providers**，
> 没有 `hub-today` / `hub-today-intl`，也没有 `hub-marvis`。
> 本次随包发布为 **13 条**，只新增 Today 国内/国际两条。
>
> **Marvis 拆出本条 PR**：源码与 QQ/微信浏览器登录保留在本仓库，
> 但暂不进 npm 包、不登记 registry；新域名 `yybadaccess.3g.qq.com` 与借用的
> QQ/微信 OAuth app id 需 maintainer 单独确认。进程内存读取与「导入本机登录态」
> 已删除，不会随单独 PR 带回。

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

## 一、registry.json 的条目（13 条随包渠道）

> ⚠️ 这段不要手抄。它由 `package.json` 的 `files` 与 `tools/registry-entry.mjs`
> 的 `SHIPPED_IDS` / `SUMMARY` 生成：
>
> ```bash
> node tools/registry-entry.mjs          # 打印条目片段
> node tools/registry-entry.mjs --check  # 校验条数、files 一致性、摘要规则
> ```
>
> 当前实跑结果：**13 条渠道，`summary.zh` 641 字，`summary.en` 1395 字符**。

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
    "hub-monkeycode",
    "hub-monkeycode-intl",
    "hub-qiniu",
    "hub-today",
    "hub-today-intl"
  ],
  "community": true,
  "summary": {
    "en": "Thirteen providers in one install: AStudio, Accio, LobsterAI, MagiCrew (CN + Intl), AutoClaw (Intl + CN), Loomy, MonkeyCode (CN + Intl), Qiniu MaaS and Today (CN + Intl). One provider per channel (hub-<channel>): each has its own sign-in, metering, on/off switch and failover. AStudio: Spark + DeepSeek with daily check-in credits; the standalone astudio plugin uses Responses; both draw on one points pool. Accio: 15 models priced by multiplier. LobsterAI: DeepSeek/GLM/Kimi, image input. MagiCrew: credit packs banded by expiry. AutoClaw: reads the desktop app login or takes a pasted token; importing rotates the one-time refresh token and signs the AutoClaw desktop app out; web OAuth and SMS are not supported here (use opencode-autoclaw-auth), and both read one account's balance. Loomy: WeChat QR or SMS; opencode-loomy-auth has SMS and pasted session only; both read one balance. MonkeyCode: sign-in swaps the key, three quota tiers. Qiniu MaaS: sk- API key for inference; optional AK/SK is used only for read-only usage. Today: paste a session cookie; requests remain in your Today main conversation and may be saved to memory; no tool calls, one account serializes model switching and replies. The international site offers email OTP upstream, but this plugin does not implement it and uses cookies only. Third-party adapter of iJetLi/dsh-providers-hub (MIT); no DSH needed at runtime.",
    "zh": "十三条供应商一起装：AStudio（讯飞）、Accio（阿里）、LobsterAI（有道龙虾）、超级麦吉 MagiCrew（国内+国际）、AutoClaw（国内+国际）、Loomy（讯飞）、MonkeyCode（国内+国际）、七牛云 MaaS、Today（国内+国际）。一渠道一供应商（hub-渠道），各自登录、额度、开关与故障转移。AStudio：星火与 DeepSeek，签到送积分；独立 astudio 插件走 Responses，共用积分池。Accio：15 模型按倍率计费。LobsterAI：DeepSeek/GLM/Kimi，可看图。MagiCrew：积分按到期日分档。AutoClaw：读桌面登录态或贴 token；导入会轮换一次性 refresh_token，桌面客户端会被登出、需重登；不支持网页 OAuth 与短信（用 opencode-autoclaw-auth）；共用同一积分。Loomy：微信扫码或短信；opencode-loomy-auth 只有短信与粘贴 session；共用同一积分。MonkeyCode：登录换 Key，三档额度。七牛云：sk- API Key 调模型，AK/SK 仅用于只读用量。Today：贴会话 Cookie；请求留在你的 Today 主对话，也可能被记进记忆；不支持工具调用，同账号串行；国际站上游有邮箱验证码，本插件尚未实现，仍只用 Cookie。第三方适配 iJetLi/dsh-providers-hub（MIT）。"
  }
}
```

### 摘要规则

旧版 `summary.zh` 有一千多字，卡片只露出前两行，尾部「为七牛唯一入口……」
会让用户误以为这是七牛专用插件。现在由 `assertSummary()` 守住：

1. 第一句必须是**十三条渠道的总览**，`OVERVIEW_NAMES` 逐项检查；
2. 之后每渠道一句要点，写清登录方式、额度形态和真实能力边界；
3. `summary.zh` ≤ **700 字**，`summary.en` ≤ **1400 字符**；
4. 不以七牛收尾；
5. **不在摘要里写绿标 / 防冒名说明**：绿标由 registry 的 `community: true`
   决定，摘要的有限位置应留给渠道说明。仓库 README 仍可保留作者与来源提示。

### 只登记随包发售的渠道

`providers` 必须与用户从 npm 包实际加载到的渠道一一对应，否则 magpie 里会出现
空供应商。当前分类：

- **随包并登记（13 条）**：`SHIPPED_IDS`；
- **注册但不随包、不登记**：`hub-baizhi`、`hub-marvis`；
- **源码在、注册点未接回、不登记**：`hub-qwenwork-intl`；
- **私有渠道**：当前没有；机制仍保留给未来的 `PRIVATE_IDS`。

`index.mjs` 与 `src/aggregate.mjs` 对 baizhi / marvis 都是
`existsSync + 动态 import`：发布包没有对应文件时安全跳过，不会因为少一个文件
导致整个插件入口加载失败。

## 二、PR #1956 的更新口径

本次是「**补登 2 个 provider + 修正摘要 + 修复 Today 复审问题**」。
线上 11 条 → 13 条，只新增：

- `hub-today`：Today 国内站 `todayai.cn`；
- `hub-today-intl`：Today 国际站 `today.ai`。

npm 版本要求：**0.13.10 起**（0.13.9 虽有 Today，但不含本次锁与切模型修复；
0.13.10 同时不再把 Marvis 打入发布包）。

**Title**

```
registry: magpie-providers-hub 补登 Today 双渠道（13 providers）
```

**Body**

```markdown
更新 `magpie-providers-hub` 条目：补登 `hub-today` / `hub-today-intl`，providers 从 11 条变为 13 条，并按复审意见修正摘要与 Today 实现。

**Today 修复（回应 review）**

- 账号锁改为显式等待队列；排队等锁支持 abort，锁有持有上限，`release()` 幂等。
- 流式响应无论正常结束、出错、开始前取消、读首块后取消，还是 Response 被直接丢弃，都会释放账号锁；不再依赖生成器是否真正启动。
- `PUT /v1/pricing/model-option` 失败不再吞掉后继续发消息：直接返回错误，避免回复实际由服务端默认模型作答却标成请求模型。
- 新增回归测试覆盖三种流取消、排队 abort、锁硬上限和切模型 500 时不发送 `/v1/messages`。

**摘要修正**

- 删除开头的绿标 / 防冒名句；绿标由 `community: true` 决定。
- 删除「七牛签到 / check-in credits」：`hub-qiniu` 的 checkin 恒为 inactive，`sk-` 只用于推理，可选 AK/SK 仅用于只读用量。
- Today 明确写：请求留在用户自己的 Today 主对话，也可能被记进记忆；不支持工具调用；同账号串行。国际站上游虽有邮箱验证码，但本插件尚未实现，仍只支持粘贴会话 Cookie，摘要不宣称已支持 OTP。
- 移除 Marvis；本条目只含 13 条随包渠道。

**Marvis 另行处理**

Marvis 已从 npm `files` 与本 registry 条目移除，源码保留为本机按需渠道。进程内存读取 / 本机登录态导入已删除，仅保留 QQ/微信隔离浏览器登录与 refresh。新域名和 OAuth app id 待 maintainer 确认后单独提 PR。

**验证**

- `node --test --import ./tests/setup.mjs tests/*.test.mjs` 全绿；
- `node tools/registry-entry.mjs --check` 与 `node tools/check-registry-doc.mjs` 通过；
- `npm pack` 后确认包内没有 `src/marvis.mjs`，且缺少该文件时入口可正常 import、其余 13 条渠道均可注册；
- 不写宿主文件，`tests/no-host-writes.test.mjs` 持续覆盖。

来源：[Gyl1219/magpie-providers-hub](https://github.com/Gyl1219/magpie-providers-hub)，是 [iJetLi/dsh-providers-hub](https://github.com/iJetLi/dsh-providers-hub) 的第三方适配（MIT；署名见 README、UPSTREAM.md、NOTICE.md）。

13 条渠道 —— 一渠道一个 id（`hub-<渠道>`），各自登录、额度、开关与故障转移：

`hub-astudio` `hub-accio` `hub-lobsterai` `hub-magicrew` `hub-magicrew-intl`
`hub-autoclaw` `hub-autoclaw-cn` `hub-loomy` `hub-monkeycode`
`hub-monkeycode-intl` `hub-qiniu` `hub-today` `hub-today-intl`
```

## 三、在途 / 已关闭 PR 的关系

| PR | 内容 | 处理 |
|---|---|---|
| #1112 | 只加 `hub-marvis`（11 → 12） | 已关闭并指向 #1956；Marvis 现拆为单独后续 PR |
| #1448 | 防冒名判据 + 登记 `hub-qwenwork-intl` | 已关闭；摘要不再写防冒名句，qwenwork-intl 未接回注册点，不登记 |
| #1758 | 加 Today 双渠道（11 → 13） | 已关闭并由 #1956 吸收 |
| #1956 | 原为 14 条（含 Marvis） | 更新为 13 条，只新增 Today 双渠道，并回应锁 / 模型切换复审 |

## 四、合并后验证

```bash
magpie plugin add magpie-providers-hub
# 发现页确认 community 绿标；插件应出现 13 个 provider。
# Today 国内/国际分别登录 Cookie，验证模型目录、对话、取消后同账号可继续请求。
```

npm 包发布后需直查官方 registry 确认版本传播完成；不能只看 publish CI 日志里的
`+ magpie-providers-hub@x.y.z`。

## 五、本文件的自检

```bash
cd magpie-providers-hub

node tools/registry-entry.mjs --check
# registry 条目校验通过：13 条渠道，summary.zh 641 字，summary.en 1395 字符

node tools/check-registry-doc.mjs
# REGISTRY_PR.md 与代码一致：13 条渠道，summary.zh 641 字，summary.en 1395 字符

npm test
```

`tests/registry-doc.test.mjs` 把上述一致性检查搬进 `npm test`：

1. `package.json` 的 `files` 实推集合 == `SHIPPED_IDS`；
2. `PROVIDER_IDS` == 随包 + 本机按需 + 私有，未接回渠道不得混入；
3. `SUMMARY` 通过摘要规则；
4. 本文件 JSON 与代码常量逐项一致；
5. 反向注入（改摘要、删 provider、加私有 id、写徽标文案）必须被报错，防止门禁永远通过。

两个工具都在 `tools/`，不进 npm 包，也不写任何宿主文件。
