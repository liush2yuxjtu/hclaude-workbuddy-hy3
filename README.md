# Hy3 Local Gateway

> 非官方社区项目，与腾讯、CodeBuddy 或 Hy3 官方团队无隶属或关联关系。

这个项目通过本机已经登录的 CodeBuddy 会话提供两种 Hy3 接入方式，不需要
TokenHub API Key：

1. **MCP 桥接**：把 Hy3 作为 `ask_hy3` 子 Agent 工具提供给 Codex 等 MCP Host。
2. **OpenAI 兼容反代**：通过本机 HTTP 接口提供 Chat Completions 子集。

两种入口共用 [src/hy3.js](src/hy3.js)，固定选择 `hy3`，不复制或导出
CodeBuddy 登录凭据。

## 环境要求

- Node.js 20 或更高版本。
- 使用当前系统用户运行过 `codebuddy` 并完成登录。
- 在 CodeBuddy 的 `/model` 菜单中可以使用 `hy3`。

推荐直接从 GitHub 全局安装：

```bash
npm install --global github:Embracecactus/hy3-local-gateway
```

安装后会得到一个与源码目录无关的命令：

```bash
hy3-local-gateway --help
```

如果需要参与开发，也可以克隆仓库后安装并链接本地命令：

```bash
npm install
npm link
```

## 功能一：MCP 桥接

MCP Server 通过 stdio 提供 `ask_hy3` 工具。Hy3 在这个入口中不能读取文件、
执行命令或修改项目，调用方需要把必要上下文放进 prompt。

Codex 全局注册：

```bash
codex mcp add hy3-local -- hy3-local-gateway mcp
```

查看注册状态：

```bash
codex mcp get hy3-local
```

重启 Codex 后可以直接请求：

```text
先读取相关代码，再调用 ask_hy3，把必要代码交给 Hy3 做一次独立审查。
```

其他 MCP Host 使用相同的 stdio 配置：

```json
{
  "command": "hy3-local-gateway",
  "args": ["mcp"]
}
```

手动启动或测试：

```bash
hy3-local-gateway mcp

# 在源码仓库中开发时也可以使用：
npm run start:mcp
npm run test:mcp
```

## 功能二：OpenAI Chat Completions 反代

启动：

```bash
hy3-local-gateway proxy

# 在源码仓库中开发时也可以使用：
npm run start:proxy
```

默认地址：

```text
Base URL: http://127.0.0.1:8787/v1
Model: hy3
API Key: 任意占位字符串
```

默认只监听回环地址，不要求调用方提供 API Key。这里的“任意占位字符串”只是
为了满足某些客户端的必填校验，不参与上游 CodeBuddy 认证。

### 接口

- `GET /health`
- `GET /v1/models`
- `POST /v1/chat/completions`

普通请求：

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H 'Authorization: Bearer local-placeholder' \
  -H 'Content-Type: application/json' \
  --data-binary '{
    "model": "hy3",
    "messages": [
      {"role": "user", "content": "只回复 hello"}
    ]
  }'
```

流式请求：

```bash
curl -N http://127.0.0.1:8787/v1/chat/completions \
  -H 'Content-Type: application/json' \
  --data-binary '{
    "model": "hy3",
    "messages": [{"role": "user", "content": "介绍一下你自己"}],
    "stream": true,
    "stream_options": {"include_usage": true}
  }'
```

Python OpenAI SDK：

```python
from openai import OpenAI

client = OpenAI(
    api_key="local-placeholder",
    base_url="http://127.0.0.1:8787/v1",
)

response = client.chat.completions.create(
    model="hy3",
    messages=[{"role": "user", "content": "你好"}],
)

print(response.choices[0].message.content)
```

### 反代配置

可以用环境变量覆盖默认值：

```bash
HY3_PROXY_PORT=9000 hy3-local-gateway proxy
```

设置本地访问令牌：

```bash
HY3_PROXY_TOKEN='请换成随机长字符串' hy3-local-gateway proxy
```

设置令牌后，请求必须携带：

```text
Authorization: Bearer 请换成随机长字符串
```

其他配置：

| 环境变量 | 默认值 | 说明 |
| --- | ---: | --- |
| `HY3_PROXY_HOST` | `127.0.0.1` | 监听地址 |
| `HY3_PROXY_PORT` | `8787` | 监听端口 |
| `HY3_PROXY_TOKEN` | 空 | 入站 Bearer Token |
| `HY3_PROXY_TIMEOUT_MS` | `300000` | 单次 Hy3 调用超时 |
| `HY3_PROXY_MAX_BODY_BYTES` | `2097152` | 最大请求体大小 |

如果监听地址不是回环地址，程序会强制要求配置 `HY3_PROXY_TOKEN`。不建议将该服务
直接暴露到公网。

## 兼容范围与限制

反代实现的是 Chat Completions 的实用子集：

- 支持文本 `system`、`developer`、`user`、`assistant`、`tool` 历史消息。
- 支持普通 JSON 响应。
- 支持 SSE 响应格式，但当前是**缓冲式流式**：等待 Hy3 完成后一次发送正文，
  不是逐 token 输出。
- 支持 `reasoning_effort` 的 `low`、`medium`、`high`、`xhigh`。
- 支持 `response_format: {"type": "text"}` 和 `json_object`。
- 不支持图片、音频等非文本内容。
- 不支持外部 `tools` / Function Calling；这类请求会返回明确的 HTTP 400。
- 不提供 OpenAI Responses API。

因此：

- 需要把 Hy3 作为独立评审或推理子 Agent 时，优先使用 MCP。
- 只需要 OpenAI 兼容文本对话的客户端，可以使用本地反代。
- 依赖 Function Calling 的完整编码 Agent，不能把这个反代当成透明的底层模型。

## 验证命令

```bash
npm run check
npm run test:hy3
npm run test:mcp
```

所有 Hy3 调用都会消耗当前登录 CodeBuddy 账号对应的额度。
