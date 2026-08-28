# macOS setup

此文档把仓库部署为两个 loopback LaunchAgent：gateway `:8787` 和 CPA `:8788`。

## 1. 安装目录

```bash
mkdir -p "$HOME/.local/share/hy3-stack" \
git clone https://github.com/liush2yuxjtu/hclaude-workbuddy-hy3.git \
  "$HOME/.local/share/hy3-stack/gateway"
cd "$HOME/.local/share/hy3-stack/gateway"
npm ci
npm test
```

## 2. 安装官方 CPA

从 [router-for-me/CLIProxyAPI releases](https://github.com/router-for-me/CLIProxyAPI/releases) 下载适合系统的官方二进制，核对 release SHA256 后放到：

```text
~/.local/share/hy3-stack/cpa/cli-proxy-api
```

不要使用 CLIProxyAPIPlus 的原生 WorkBuddy provider。本方案只使用 `openai-compatibility`。

## 3. 创建本地 token

```bash
mkdir -p "$HOME/.config/hy3-stack" "$HOME/.config/hy3-stack/cpa-auth"
chmod 700 "$HOME/.config/hy3-stack" "$HOME/.config/hy3-stack/cpa-auth"
umask 077
openssl rand -hex 32 > "$HOME/.config/hy3-stack/gateway.token"
printf 'sk-hy3-cpa-%s\n' "$(openssl rand -hex 32)" > "$HOME/.config/hy3-stack/cpa.token"
cp deploy/macos/hclaude-system.txt "$HOME/.config/hy3-stack/hclaude-system.txt"
chmod 600 "$HOME/.config/hy3-stack/"*.token "$HOME/.config/hy3-stack/hclaude-system.txt"
```

## 4. 安装命令与服务脚本

```bash
mkdir -p "$HOME/.local/share/hy3-stack/bin" "$HOME/.local/bin" "$HOME/Library/Logs/hy3-stack"
cp deploy/macos/run-gateway deploy/macos/run-cpa "$HOME/.local/share/hy3-stack/bin/"
cp deploy/macos/hclaude deploy/macos/hy3ctl "$HOME/.local/bin/"
chmod 700 "$HOME/.local/share/hy3-stack/bin/"* "$HOME/.local/bin/hclaude" "$HOME/.local/bin/hy3ctl"
```

确认 `~/.local/bin` 在 `PATH` 中。

## 5. 生成 LaunchAgent

选择自己的 label，避免与现有服务冲突。下面示例沿用模板 label：

```bash
sed "s|__HOME__|$HOME|g" deploy/macos/com.example.hy3-gateway.plist.in \
  > "$HOME/Library/LaunchAgents/com.example.hy3-gateway.plist"
sed "s|__HOME__|$HOME|g" deploy/macos/com.example.hy3-cpa.plist.in \
  > "$HOME/Library/LaunchAgents/com.example.hy3-cpa.plist"
chmod 600 "$HOME/Library/LaunchAgents/com.example.hy3-"*.plist
plutil -lint "$HOME/Library/LaunchAgents/com.example.hy3-"*.plist
```

模板 `hy3ctl` 与 plist 默认都使用 `com.example.hy3-*` label。若改名，必须同步修改两处。

加载：

```bash
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.example.hy3-gateway.plist"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.example.hy3-cpa.plist"
```

## 6. 验证

```bash
hy3ctl health
hclaude --version
hclaude -p "hi"
hy3ctl claude-tools
```

预期：

```text
Claude Code 2.1.247 或更高
HCLAUDE_TOOLS_OK
```

## bypassPermissions

公开模板中的 `hclaude` 强制：

```text
--dangerously-skip-permissions
```

并拒绝其他权限模式。该设置会让 Claude Code 无确认地读取、修改、删除文件并执行命令。只在你明确接受风险的机器和目录使用。

## 回滚

部署前复制这些文件：

```text
~/.local/bin/hclaude
~/.local/bin/hy3ctl
~/.local/share/hy3-stack/bin/run-gateway
~/Library/LaunchAgents/<gateway-label>.plist
```

停止 CPA：

```bash
launchctl bootout "gui/$(id -u)/<cpa-label>"
```

恢复旧 wrapper 和 gateway launcher，再重启 gateway。gateway 的 Git 基线与功能版本建议分别打本地 tag；不要删除功能 commit。

## 常见故障

### `Illegal API invocation from an unapproved channel`

确认使用当前版本 gateway。它会过滤：

- Claude 客户端身份 system blocks；
- 作为 user content 注入的完整 `<system-reminder>` blocks。

真实用户输入和 tool result 不会被删除。

### `CLI process stdout closed unexpectedly`

不要用过旧 WorkBuddy app CLI 承载 SDK MCP。当前 gateway 使用 Agent SDK bundled CLI，并从桌面 auth 文件向其传入内存 token。

### Claude Code 显示 `Sonnet 4.6`

这是 CPA 客户端别名。检查 CPA 配置中的上游 model 仍为 `hy3`。
