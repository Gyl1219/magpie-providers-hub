# 与原项目的关系

**原项目：** [iJetLi/dsh-providers-hub](https://github.com/iJetLi/dsh-providers-hub) ｜ **作者：** [JetLi](https://github.com/iJetLi)

**本仓库是原项目的第三方 Magpie 适配版本，不是原项目官方发布。**

## 来自原项目

- 账号渠道（各渠道的登录协议与凭据形态）
- EAC 授权流程
- 本地服务与管理界面

这些功能的主要实现归**原作者及其上游贡献者**所有。

## 本仓库新增

- **Magpie 供应商接口**：把渠道适配为 OpenCode v1 插件（`config` / `auth` / `provider`）
- **自动服务管理**：登录所需的本地载体页服务按需起停
- **浏览器管理入口**：登录页通过系统浏览器打开
- **兼容测试**：`node --test`（签名三处坑、前缀分派、未登录回落、单渠道失败隔离）

## 不是「同步」，是「适配」

本仓库**不 fork、不镜像**原项目，也不包含其源码：

- 不跟踪原项目的 commit；协议细节以**公开 Web 端点的实测行为**为准
- 各渠道凭据独立于原项目存储（`~/.config/magpie/<channel>-credential.json`）
- 不读取原项目的凭据库、不依赖原项目桌面版是否运行

唯一例外是 `coze` 渠道：它不是从原项目移植的，而是 vendor 了另一个独立 MIT 包
`magpie-coze-home@0.9.2` 的实现（`src/coze/`，许可与署名见
[NOTICE.md](./NOTICE.md) 与 [LICENSES/magpie-coze-home-MIT.txt](./LICENSES/magpie-coze-home-MIT.txt)）。

另一条不是从原项目移植的是 `doubao`（豆包）渠道：它移植自 codearts
（gitee `iJetLi/deepseek-harness-codearts`，MIT）的 `src/doubao*.ts`，按本仓 hub 渠道契约
重写为 `src/doubao.mjs` + `src/doubao-tools.mjs`，并随包内置其官方 bdms 签名 SDK
（`src/assets/doubao-bdms-sdk.173db50026.js`，sha256 钉扎）；与 `qurwork`（QuWork）同源项目，
但豆包与 QuWork 是两个不同产品。

因此这里没有 `UPSTREAM_SYNC.md` —— 没有要同步的上游代码树。

## 无法独立实现的部分

原项目的 `aggregate` / `jet-hub-auto` 是**池路由**（hub 内部把请求分派给其它渠道），
不是真实渠道。独立实现它等于重写整个调度层，故不在本仓库范围内；
那部分仍需依赖原项目 Hub 网关的桥接插件。
