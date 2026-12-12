# dsh-codebuddy

把 [CodeBuddy](https://www.codebuddy.ai/) 的模型清单接进 **DeepSeek Harness（DSH）**，当作一个实时更新的供应商。

DSH 插件 · 零依赖 · 不需要改 DSH 源码。

仓库：<https://github.com/cctvf4/dsh-codebuddy-connect>

```text
DSH 模型选择器
   └── CodeBuddy 供应商（本插件）
         └── OpenAI 兼容 HTTP → 本地桥接 http://127.0.0.1:18900
               └── CodeBuddy 官方 CLI（codebuddy --serve），官方 OAuth 登录
```

## 它解决什么问题

手写 `cordis.patch.yml` 挂 CodeBuddy 时，模型 id、倍率、上下文长度、可用性全靠人抄；上游加一个模型就要改配置、重启、再对一遍倍率。这个插件把这层变成代码：

| 手动配置 | 本插件 |
| --- | --- |
| 模型清单手抄，过期了不知道 | 每次从 `/v1/models` 拉，30 秒缓存，自动出现新模型 |
| 下架模型还留在列表里，选了报错 | 只列当前真实可用的，下架的自动消失 |
| 所有模型都写 `contextWindow: 60000 / maxTokens: 32000` | 用上游真实 `context_length` / `max_output_tokens`（仍按配置封顶） |
| 名称里混着倍率、限时免费、夜间折扣 | 统一成 `名称 · x0.11` / `名称 · 免费`，按价格排序，可 pin 默认项 |
| 桥接没起 → 一轮对话直接报错 | 按需自动拉起桥接（可选），并给它补上 node 的 PATH |
| 两个供应商分组（「常用」「全部」）维护两份清单 | 一个供应商 + `pin` 一行配置 |

## 前置条件

1. **CodeBuddy CLI 已登录**（官方包 `@tencent-ai/codebuddy-code`）。
2. **桥接在跑**：一个把 `/v1/chat/completions` 翻译成 CLI 调用的本地服务，默认 `http://127.0.0.1:18900`。
   本插件只依赖它的 OpenAI 兼容接口，不关心它内部怎么实现。
3. 桥接需要能找到 `node`（CLI 是 Node 程序）。插件自动启动桥接时会把可用的 node 目录塞进 `PATH`。

## 安装

### 从 GitHub 安装（推荐）

在 DSH 的 profile 目录（`~/.dsh/profiles/<name>`）执行：

```bash
pnpm add github:cctvf4/dsh-codebuddy-connect
```

### 从本地目录安装

```bash
pnpm add file:/absolute/path/to/dsh-codebuddy
```

然后把包名加进该 profile `package.json` 的 `dsh.profile.bundles`：

```json
{
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "dsh-codebuddy"]
    }
  }
}
```

包内的 `cordis.patch.yml` 会插入插件条目；机器相关的路径写进 profile 的 `cordis.patch.yml`（同 id 覆盖即可）：

```yaml
- id: dsh-codebuddy
  name: dsh-codebuddy
  config:
    bridgeScript: D:\WorkBuddy\_全局资产\cbcli\cb_bridge.py
    pythonPath: C:\Users\you\.workbuddy\binaries\python\envs\default\Scripts\pythonw.exe
```

重启 DSH。模型选择器里会出现 **CodeBuddy** 分组。

> 也可以用插件管理器安装：`plugin_manager` → `install_bundle`，`target` 指向本目录。

## 配置

全部字段可选，写在 profile 的 `cordis.patch.yml` 里。

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `provider` | `codebuddy` | 供应商 id（显示与配置里用） |
| `providerName` | `CodeBuddy` | 供应商显示名 |
| `bridgeUrl` | `http://127.0.0.1:18900` | 桥接地址 |
| `token` | `''` | 桥接鉴权 token（本机回环通常不需要） |
| `mode` | `model` | `model` = 裸模型快路径；`agent` = 桥接端完整 agent（整单委派） |
| `refreshMs` | `30000` | 模型清单缓存时间 |
| `timeoutMs` | `600000` | 单轮请求超时（毫秒） |
| `contextWindow` | `60000` | 上游未给上下文时的兜底 |
| `maxOutputTokens` | `16384` | 输出上限封顶 |
| `includeFree` | `true` | 是否列出限时免费模型 |
| `maxRate` | `null` | 只列倍率 ≤ 该值的模型，如 `0.3` |
| `pin` | `["deepseek-v4.1-flash"]` | 置顶的模型 id，按数组顺序 |
| `modelIds` | `[]` | 只列这些 id（空 = 全部） |
| `exclude` | `[]` | 排除的 id；`foo*` 前缀匹配 |
| `autoStart` | `true` | 桥接不通时自动拉起 |
| `bridgeScript` | env `CODEBUDDY_BRIDGE_SCRIPT` | `cb_bridge.py` 绝对路径 |
| `pythonPath` | 自动探测 | `pythonw.exe` 绝对路径 |
| `nodePath` | 自动探测 | `node.exe` 绝对路径（喂给桥接的 PATH） |

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `CODEBUDDY_BRIDGE_URL` | 覆盖桥接地址 |
| `CODEBUDDY_BRIDGE_TOKEN` | 桥接 token |
| `CODEBUDDY_BRIDGE_SCRIPT` | 桥接脚本路径 |
| `CODEBUDDY_PYTHON` | Python 解释器 |
| `CODEBUDDY_NODE` | node.exe |

## 自测（不启动 DSH）

```bash
node test/smoke.mjs list    # 拉清单，看插件会暴露哪些模型
node test/smoke.mjs text    # 一轮纯文本补全
node test/smoke.mjs tools   # 一轮带工具的补全，验证 tool-call 块
```

## 排错

| 症状 | 原因 | 处理 |
| --- | --- | --- |
| 列表为空 | 桥接不可达 / 未登录 | `curl http://127.0.0.1:18900/v1/status`，看 `warm` 与 `account` |
| 列表有但对话报「桥接请求失败」 | 桥接活着，但拉不起 CLI | 桥接的 node 路径写死了旧版本时最常见：设 `nodePath`，或把 node 加进 PATH |
| 模型选不了 | 上游把它下架了 | 清单会自动刷新；强刷重启 DSH |

## 发布到 GitHub

仓库已在这个地址：<https://github.com/cctvf4/dsh-codebuddy-connect>，`main` 分支就是可装版本。

自己复刻一份的话：

```bash
git init -b main
git add .
git commit -m "feat: CodeBuddy provider for DeepSeek Harness"
# 先在 GitHub 建空仓库（不要勾 README），再：
git remote add origin https://github.com/<you>/<repo>.git
git push -u origin main
```

注意：用 `gh` 的设备码登录推带 `.github/workflows/` 的提交，会因 token 缺 `workflow` scope 被拒；要么 `gh auth refresh -s workflow`，要么先不放 workflow 文件。

可选：想让人 `pnpm add dsh-codebuddy` 就用 `npm publish`（先 `npm login`，包名没被占的话）。

## 说明

非官方项目，与腾讯 / CodeBuddy 无隶属关系。插件只调用你本机的桥接服务，不收集、不上传任何数据；桥接与 CLI 的登录凭据都在你自己的机器上。

MIT License。
