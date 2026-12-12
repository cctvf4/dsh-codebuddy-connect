# dsh-codebuddy

把 [CodeBuddy](https://www.codebuddy.ai/) 的模型清单接成 DeepSeek Harness 的实时供应商。

仓库：<https://github.com/cctvf4/dsh-codebuddy-connect>

把 CodeBuddy 的模型清单接进 **DeepSeek Harness（DSH）**，当做一个会自己更新的供应商。

零依赖 · 不用改 DSH 源码 · 模型清单来自桥接的真实数据，不再手抄。

```text
DSH 模型选择器
   └── CodeBuddy（本插件）
         └── OpenAI 兼容 HTTP → 本地桥接 http://127.0.0.1:18900
               └── CodeBuddy 官方 CLI（codebuddy --serve）+ 官方 OAuth
```

## 为什么写它

手写 `cordis.patch.yml` 挂 CodeBuddy 时，模型 id、倍率、上下文长度、可用性全靠人抄。上游加一个模型要改配置、重启、再核对倍率；下架的模型还留在列表里，选中就报错。这个插件把那层人工维护变成代码：

| 手写配置 | 本插件 |
| --- | --- |
| 模型清单手抄，过期不自知 | 从 `/v1/models` 实时拉取，30 秒缓存，新模型自动出现 |
| 下架模型还在，选中就报错 | 只列真实可用的，下架自动消失 |
| 所有模型都写死 `60000 / 32000` | 用上游真实 `context_length` / `max_output_tokens`（按配置封顶） |
| 名称里混着倍率、限时免费、夜折 | 统一成 `名称 · x0.11` / `名称 · 免费`，按价格排序，可置顶 |
| 桥接没起，一轮对话直接失败 | 按需自动拉起桥接，并补上 node 的 PATH |
| 「常用」「全部」两个分组各维护一份 | 一个供应商 + `pin` 一行配置 |

## 前置条件

1. CodeBuddy CLI 已登录（官方包 `@tencent-ai/codebuddy-code`）。
2. 桥接在跑：一个把 `/v1/chat/completions` 翻译成 CLI 调用的本地服务，默认 `http://127.0.0.1:18900`。
   本插件只依赖它的 OpenAI 兼容接口，不关心内部实现。
3. 桥接能找到 `node`。插件自动启动桥接时会把可用 node 目录塞进 `PATH`。

## 安装

在 DSH profile 目录（`~/.dsh/profiles/<name>`）：

```bash
pnpm add github:cctvf4/dsh-codebuddy-connect   # 从 GitHub 装
pnpm add file:/绝对路径/dsh-codebuddy          # 或从本地目录装
```

把包名加进该 profile `package.json` 的 `dsh.profile.bundles`：

```json
{
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "dsh-codebuddy"]
    }
  }
}
```

机器相关路径写进 profile 的 `cordis.patch.yml`（按 id 覆盖包内默认值）：

```yaml
- id: dsh-codebuddy
  name: dsh-codebuddy
  config:
    bridgeScript: D:\WorkBuddy\_全局资产\cbcli\cb_bridge.py
    pythonPath: C:\Users\you\.workbuddy\binaries\python\envs\default\Scripts\pythonw.exe
```

重启 DSH，模型选择器里会出现 **CodeBuddy** 分组。

> 也可以走插件管理器：`plugin_manager` → `install_bundle`，`target` 指向本目录。

## 配置

全部可选。

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `provider` | `codebuddy` | 供应商 id |
| `providerName` | `CodeBuddy` | 显示名 |
| `bridgeUrl` | `http://127.0.0.1:18900` | 桥接地址 |
| `token` | `''` | 桥接 token（本机回环通常不需要） |
| `mode` | `model` | `model` = 裸模型快路径；`agent` = 桥接端完整 agent |
| `refreshMs` | `30000` | 清单缓存（毫秒） |
| `timeoutMs` | `600000` | 单轮超时（毫秒） |
| `contextWindow` | `60000` | 上游没给时的兜底上下文 |
| `maxOutputTokens` | `16384` | 输出上限封顶 |
| `includeFree` | `true` | 是否列限时免费模型 |
| `maxRate` | `null` | 只列倍率 ≤ 该值的模型 |
| `pin` | `["deepseek-v4.1-flash"]` | 置顶模型 id，按顺序 |
| `modelIds` | `[]` | 白名单（空 = 全部） |
| `exclude` | `[]` | 黑名单，`foo*` 前缀匹配 |
| `autoStart` | `true` | 桥接不通时自动拉起 |
| `bridgeScript` | 环境变量 | `cb_bridge.py` 路径 |
| `pythonPath` | 自动探测 | `pythonw.exe` 路径 |
| `nodePath` | 自动探测 | `node.exe` 路径（喂给桥接 PATH） |

## 环境变量

`CODEBUDDY_BRIDGE_URL` / `CODEBUDDY_BRIDGE_TOKEN` / `CODEBUDDY_BRIDGE_SCRIPT` / `CODEBUDDY_PYTHON` / `CODEBUDDY_NODE`

## 自测（不启动 DSH）

```bash
node test/smoke.mjs list    # 清单
node test/smoke.mjs text    # 纯文本补全
node test/smoke.mjs tools   # 带工具的补全，验证 tool-call
```

## 排错

| 症状 | 原因 | 处理 |
| --- | --- | --- |
| 列表为空 | 桥接不可达 / 未登录 | `curl http://127.0.0.1:18900/v1/status` 看 `warm`、`account` |
| 列表有、对话报「桥接请求失败」 | 桥接活着但拉不起 CLI | 桥接里 node 路径写死旧版本时最常见：配 `nodePath` 或把 node 加进 PATH |
| 选中模型不可用 | 上游下架 | 清单会自动刷新；强刷重启 DSH |

## 发布到 GitHub

已发布：<https://github.com/cctvf4/dsh-codebuddy-connect>，`main` 即可装。

自己复刻：

```bash
git init -b main
git add .
git commit -m "feat: CodeBuddy provider for DeepSeek Harness"
# 先在 GitHub 建空仓库（不要勾 README），再：
git remote add origin https://github.com/<you>/<repo>.git
git push -u origin main
```

用 `gh` 设备码登录时，带 `.github/workflows/` 的提交会被拒（token 缺 `workflow` scope）——要么 `gh auth refresh -s workflow`，要么先不放 workflow。

想让别人 `pnpm add dsh-codebuddy`，再 `npm login && npm publish`。

## 说明

非官方项目，与腾讯 / CodeBuddy 无隶属关系。只调用本机桥接服务，不上传任何数据；登录凭据留在你自己机器上。

MIT License。
