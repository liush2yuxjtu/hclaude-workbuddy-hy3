# hclaude WorkBuddy HY3

让真实 Claude Code 通过本地 CLIProxyAPI 和官方 CodeBuddy Agent SDK 使用 WorkBuddy HY3，并保留 Claude Code 的本地工具闭环。

> 已验证环境：macOS arm64、Claude Code 2.1.247、CLIProxyAPI 7.2.143、`@tencent-ai/agent-sdk` 0.3.247。
>
> WorkBuddy 免费方案按 credits 计量，不是无限调用。请遵守 WorkBuddy 服务条款。

## 架构

```text
真实 Claude Code
  -> CLIProxyAPI :8788（Anthropic Messages -> OpenAI Chat Completions）
  -> 本仓库 gateway :8787
  -> request-scoped SDK MCP tools
  -> 官方 CodeBuddy Agent SDK / bundled CLI
  -> WorkBuddy HY3
```

工具流程：

```text
Claude Code 发送 tools
-> gateway 临时注册为 SDK MCP tools
-> HY3 选择工具
-> gateway 返回 OpenAI tool_calls
-> CPA 转为 Anthropic tool_use
-> Claude Code 在本机执行 Read/Edit/Bash/MCP
-> tool_result 回传 HY3
```

gateway 不执行 Claude 工具，也不获取 Claude Code 的文件权限。

## 为什么需要 gateway

CLIProxyAPI 原版没有 WorkBuddy CLI provider。WorkBuddy 的桌面登录态也不是 OpenAI/Anthropic API。

本仓库负责：

- 通过官方 `@tencent-ai/agent-sdk` 调用 HY3；
- 把 OpenAI function tools 映射为 request-scoped MCP；
- 返回流式和非流式 `tool_calls`；
- 保留 assistant tool call 和 tool result 历史；
- 每次请求从 WorkBuddy 桌面 auth 文件读取当前 access token，只通过官方 `CODEBUDDY_AUTH_TOKEN` 内存环境交给 bundled CLI；
- 删除跨 provider 无意义的 Claude 客户端身份块和 `<system-reminder>` 元数据，避免它们进入 HY3 用户提示。

## 已验证

```text
CLAUDE_CPA_HY3_TOOL_OK
turns=2
sentinelMatched=true

HCLAUDE_FULL_CONFIG_TEXT_AND_READ_OK
INTERACTIVE_REQUEST_REPLAY_PASS
BYPASS_READ_OK
permission_denials=[]

npm test: passed
npm audit: 0 vulnerabilities
```

失败基线是 gateway 对 Claude tools 返回 HTTP 400。修复后，同一份真实交互请求重放返回 HTTP 200。

## 前置条件

- macOS；
- WorkBuddy 已安装并登录；
- Node.js 20+；
- Claude Code；
- 官方 [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) 7.2.143；
- 本机 WorkBuddy auth 文件：
  `~/Library/Application Support/CodeBuddyExtension/Data/Public/auth/workbuddy-desktop.info`。

## 安装 gateway

```bash
git clone https://github.com/liush2yuxjtu/hclaude-workbuddy-hy3.git
cd hclaude-workbuddy-hy3
npm ci
npm test
npm audit --omit=dev
```

启动前设置本地入口 token：

```bash
export CODEBUDDY_DESKTOP_AUTH_FILE="$HOME/Library/Application Support/CodeBuddyExtension/Data/Public/auth/workbuddy-desktop.info"
export CODEBUDDY_DESKTOP_ENVIRONMENT=internal
export CODEBUDDY_MODELS=hy3,hy3-x
export CODEBUDDY_PROXY_HOST=127.0.0.1
export CODEBUDDY_PROXY_PORT=8787
export CODEBUDDY_PROXY_TOKEN='replace-with-a-random-local-token'
node src/openai-proxy.mjs
```

不要把 WorkBuddy access token 写进配置。gateway 会按请求读取桌面 auth 文件，并只传给 SDK 子进程。

## 配置 CPA

CPA 使用 OpenAI-compatible provider，不使用 CLIProxyAPIPlus 的原生 WorkBuddy 内部 API provider。

```yaml
host: "127.0.0.1"
port: 8788
api-keys:
  - "replace-with-a-random-cpa-client-key"
remote-management:
  allow-remote: false
  secret-key: ""
  disable-control-panel: true
disable-claude-cloak-mode: true
claude-code:
  disable-cloaking-model-list: true
openai-compatibility:
  - name: "hy3-local"
    base-url: "http://127.0.0.1:8787/v1"
    request-retry: 0
    api-key-entries:
      - api-key: "same-as-CODEBUDDY_PROXY_TOKEN"
    models:
      - name: "hy3"
        alias: "claude-sonnet-4-6"
        display-name: "HY3 via WorkBuddy Agent SDK"
```

`claude-sonnet-4-6` 只是 Claude Code 客户端兼容别名，上游始终是 `hy3`。

## 配置 hclaude

参考 [`deploy/macos/hclaude`](deploy/macos/hclaude)。它：

- 启动真实 Claude Code；
- 使用短 system prompt，避免 14K/27K 默认提示触发 WorkBuddy 渠道过滤；
- 保留 non-bare 的插件、MCP、hooks 和工具发现；
- 强制 `--dangerously-skip-permissions`，拒绝任何冲突权限参数。

```bash
hclaude
hclaude -p "hi"
```

**安全警告：** bypassPermissions 会跳过所有工具确认，允许模型直接读取、修改、删除文件并执行命令。

## macOS 常驻模板

[`deploy/macos`](deploy/macos) 包含：

- `run-gateway`
- `run-cpa`
- `hclaude`
- `hy3ctl`
- `hclaude-system.txt`
- LaunchAgent `.plist.in` 模板

完整步骤见 [`docs/macos-setup.md`](docs/macos-setup.md)。

## 测试

离线测试：

```bash
npm test
```

真实 Claude + CPA + HY3 + Read E2E：

```bash
HY3_CPA_BIN=/path/to/cli-proxy-api npm run test:e2e
```

E2E 会创建随机文件 sentinel，要求 Claude Code 调用 Read，并验证至少两轮工具闭环。

## 安全设计

- gateway 和 CPA 只监听 `127.0.0.1`；
- 两层使用不同 Bearer token；
- token 文件权限应为 `0600`；
- CPA management API 关闭；
- CPA cloak 关闭；
- 不使用 CLIProxyAPIPlus 的 CodeBuddy OAuth/internal API executor；
- 日志和测试输出不打印 WorkBuddy token；
- `hclaude` bypass 模式风险必须由使用者自行承担。

## 回滚

部署前保存 wrapper、LaunchAgent 和 gateway commit。推荐使用两个本地 tag：

```text
local-baseline-<timestamp>
local-hy3-cpa-feature-<timestamp>
```

停止 CPA 并恢复旧 `hclaude` wrapper，即可回到原 CodeBuddy CLI 或纯文本 gateway 路线。示例见 [`docs/macos-setup.md`](docs/macos-setup.md)。

## 来源与许可

本仓库基于 MIT 项目 [Embracecactus/hy3-local-gateway](https://github.com/Embracecactus/hy3-local-gateway)，保留其 Git 历史和 LICENSE。

CLIProxyAPI、Claude Code、WorkBuddy 和各模型商标归各自所有。本项目是社区集成，不隶属于腾讯、Anthropic 或 CLIProxyAPI。

原项目 README 保存在 [`docs/upstream-hy3-local-gateway.md`](docs/upstream-hy3-local-gateway.md)。
