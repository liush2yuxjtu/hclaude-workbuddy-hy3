# Claude Code + CPA + HY3

Summary: Keep the current WorkBuddy SDK gateway as the authenticated upstream, add request-scoped external tool bridging, place a dedicated loopback CLIProxyAPI instance in front for Anthropic-to-OpenAI translation, then switch `hclaude` to the real Claude Code binary only after text and `Read` tool E2E pass.

Context:

- Current gateway text calls pass through the official `@tencent-ai/agent-sdk`, but rejects every OpenAI `tools` request.
- Real Claude Code sends Anthropic Messages with tools. CPA can translate this to OpenAI Chat Completions and back.
- Original CLIProxyAPI is mature and already installed locally; its native WorkBuddy provider is not used.
- Existing service on `127.0.0.1:8787`, `hy3ctl`, and current `hclaude` remain untouched until staging passes.
- Reversible baseline: commit `00aba81aad17e4f187ae005b412fdb88a2e4d4a9`; external-file backup path is recorded in `../CURRENT_BACKUP`.

System Impact:

- WorkBuddy authentication remains owned by the official CodeBuddy CLI/Agent SDK.
- Gateway becomes the source of truth for external tool schemas and captured tool calls.
- CPA owns protocol translation only; it has a dedicated loopback port, dedicated client key, no management API, and Claude cloak mode disabled.
- Claude Code executes tools locally. Gateway never executes Claude tools or gains filesystem access.
- A rollback script restores the prior command wrappers and gateway launcher, then unloads the dedicated CPA service. Git tags preserve both source states.

Approach:

1. Add a red-capable Claude/CPA/tool E2E harness.
2. Convert OpenAI function schemas to Zod with Zod 4 `fromJSONSchema`, expose them as request-scoped SDK MCP tools, capture calls, and return OpenAI `tool_calls`.
3. Preserve assistant tool-call history and tool results when creating the next SDK prompt.
4. Add deterministic unit/proxy tests before live E2E.
5. Install a pinned official CLIProxyAPI release into the HY3 stack, then create a separate LaunchAgent on `127.0.0.1:8788`.
6. Switch `hclaude` atomically to the actual `claude` binary after E2E passes.

Changes:

- `src/codebuddy.js`: request-scoped MCP tool definitions, tool-call capture, abort/result handling.
- `src/openai-proxy.mjs`: validate/normalize tools, preserve tool-call conversation history, emit non-streaming and SSE `tool_calls`.
- `scripts/test-tools.mjs`: schema, collector, prompt-history, response-shape regression checks.
- `scripts/test-claude-cpa-e2e.mjs`: real Claude Code text and `Read` tool flow through temporary CPA and gateway.
- `package.json` / `package-lock.json`: current Agent SDK and test command.
- `~/.local/share/hy3-stack/cpa/`, `~/.config/hy3-stack/cpa-*`, LaunchAgent: dedicated CPA runtime.
- `~/.local/bin/hclaude`, `hy3ctl`, stack README: real Claude route, health, rollback.

Verification:

- `npm test`
- `npm audit --omit=dev --audit-level=moderate`
- Baseline E2E must fail on unsupported tools before implementation.
- Final E2E must show actual Claude Code using client alias `claude-sonnet-4-6` mapped to upstream `hy3`, invoke `Read`, receive tool result, and return the sentinel.
- `hy3ctl health`, unauthorized gateway/CPA requests return 401, both listeners bind only `127.0.0.1`.
- Restart both LaunchAgents and repeat text plus tool E2E.
- Run rollback, verify old `hclaude` and text gateway, then re-apply the new stack and verify again.

Result:

- Red baseline: HTTP 400 on unsupported external tools.
- Green E2E: `CLAUDE_CPA_HY3_TOOL_OK`, two turns, random file sentinel matched.
- Active services: gateway `127.0.0.1:8787`, CPA `127.0.0.1:8788`; both reject unauthenticated model requests with 401.
- Active command: `hclaude --version` reports Claude Code 2.1.247; `hy3ctl claude-live` and `hy3ctl claude-tools` pass.
- Rollback and reapply were both executed successfully; post-reapply Claude text and `Read` checks pass.
