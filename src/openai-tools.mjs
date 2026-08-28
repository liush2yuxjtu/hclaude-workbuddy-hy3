import { randomUUID } from "node:crypto";

import { createSdkMcpServer, tool } from "@tencent-ai/agent-sdk";
import { z } from "zod";

export const EXTERNAL_TOOL_SERVER_NAME = "claude_client_tools";
const MAX_EXTERNAL_TOOLS = 128;
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/u;

export function normalizeOpenAiTools(rawTools, rawChoice) {
  if (rawTools === undefined || rawTools === null) {
    return { tools: [], instruction: undefined };
  }
  if (!Array.isArray(rawTools)) {
    throw new TypeError("tools must be an array");
  }
  if (rawTools.length > MAX_EXTERNAL_TOOLS) {
    throw new TypeError(`tools cannot contain more than ${MAX_EXTERNAL_TOOLS} entries`);
  }

  const names = new Set();
  const tools = rawTools.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || entry.type !== "function") {
      throw new TypeError(`tools[${index}] must be an OpenAI function tool`);
    }
    const definition = entry.function;
    const name = definition?.name;
    if (typeof name !== "string" || !TOOL_NAME.test(name)) {
      throw new TypeError(`tools[${index}].function.name must be a valid function name`);
    }
    if (names.has(name)) {
      throw new TypeError(`Duplicate tool name: ${name}`);
    }
    names.add(name);

    const description = definition.description === undefined
      ? `External Claude Code tool: ${name}`
      : String(definition.description);
    const parameters = definition.parameters ?? {
      type: "object",
      properties: {},
      additionalProperties: false,
    };
    if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) {
      throw new TypeError(`tools[${index}].function.parameters must be a JSON Schema object`);
    }

    return {
      name,
      description,
      parameters,
      inputShape: jsonSchemaShape(parameters, name),
    };
  });

  if (rawChoice === undefined || rawChoice === null || rawChoice === "auto") {
    return { tools, instruction: undefined };
  }
  if (rawChoice === "none" || rawChoice?.type === "none") {
    return { tools: [], instruction: undefined };
  }
  if (rawChoice === "required" || rawChoice?.type === "any") {
    return {
      tools,
      instruction: "You must call at least one available external tool before answering.",
    };
  }
  if (rawChoice?.type === "auto") {
    return { tools, instruction: undefined };
  }

  let selectedName;
  if (rawChoice?.type === "function") {
    selectedName = rawChoice.function?.name;
  } else if (rawChoice?.type === "tool") {
    selectedName = rawChoice.name;
  }
  if (typeof selectedName === "string") {
    const selected = tools.find((item) => item.name === selectedName);
    if (!selected) {
      throw new TypeError(`tool_choice references unknown tool: ${selectedName}`);
    }
    return {
      tools: [selected],
      instruction: `You must call the external tool ${selectedName} before answering.`,
    };
  }

  throw new TypeError("tool_choice must be auto, none, required, or a named function tool");
}

export function createToolCallCollector() {
  const calls = [];
  const byFingerprint = new Map();

  return {
    add(name, args = {}, id) {
      const argumentsJson = JSON.stringify(args ?? {});
      const fingerprint = `${name}\0${argumentsJson}`;
      const existing = byFingerprint.get(fingerprint);
      if (existing) {
        if (id && existing.generated) {
          existing.id = id;
          existing.generated = false;
        }
        return existing;
      }
      const call = {
        id: id || `call_${randomUUID().replaceAll("-", "")}`,
        type: "function",
        function: { name, arguments: argumentsJson },
        generated: !id,
      };
      calls.push(call);
      byFingerprint.set(fingerprint, call);
      return call;
    },
    hasCalls() {
      return calls.length > 0;
    },
    list() {
      return calls.map(({ generated: _generated, ...call }) => ({
        ...call,
        function: { ...call.function },
      }));
    },
  };
}

export function buildExternalToolServer(definitions, collector) {
  if (!definitions?.length) return undefined;
  const sdkTools = definitions.map((definition) => tool(
    definition.name,
    definition.description,
    definition.inputShape,
    async (args) => {
      collector.add(definition.name, args || {});
      return {
        content: [{
          type: "text",
          text: "Tool call captured. The Claude Code client will execute it and return the result in the next request.",
        }],
      };
    },
  ));

  return createSdkMcpServer({
    name: EXTERNAL_TOOL_SERVER_NAME,
    version: "1.0.0",
    tools: sdkTools,
  });
}

export function captureExternalToolUseBlocks(message, collector, externalNames) {
  const blocks = message?.message?.content;
  if (!Array.isArray(blocks)) return;
  for (const block of blocks) {
    if (block?.type !== "tool_use" || typeof block.name !== "string") continue;
    const name = externalToolName(block.name, externalNames);
    if (name) collector.add(name, block.input || {}, block.id);
  }
}

export function streamingToolCalls(calls) {
  return calls.map((call, index) => ({ index, ...call }));
}

function jsonSchemaShape(schema, name) {
  try {
    const parsed = z.fromJSONSchema(schema);
    if (!(parsed instanceof z.ZodObject)) {
      throw new TypeError("root schema must describe an object");
    }
    return parsed.shape;
  } catch (error) {
    throw new TypeError(`Unsupported parameters schema for tool ${name}: ${error.message}`);
  }
}

function externalToolName(rawName, externalNames) {
  if (externalNames.has(rawName)) return rawName;
  const prefix = `mcp__${EXTERNAL_TOOL_SERVER_NAME}__`;
  if (rawName.startsWith(prefix)) {
    const name = rawName.slice(prefix.length);
    if (externalNames.has(name)) return name;
  }
  return undefined;
}
