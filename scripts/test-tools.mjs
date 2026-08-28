import assert from "node:assert/strict";

import {
  buildExternalToolServer,
  captureExternalToolUseBlocks,
  createToolCallCollector,
  normalizeOpenAiTools,
  streamingToolCalls,
} from "../src/openai-tools.mjs";

const readTool = {
  type: "function",
  function: {
    name: "Read",
    description: "Read a file",
    parameters: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        offset: { type: "integer", minimum: 1 },
        limit: { type: "integer", minimum: 1 },
      },
      required: ["file_path"],
      additionalProperties: false,
    },
  },
};

{
  const normalized = normalizeOpenAiTools([readTool], "auto");
  assert.equal(normalized.tools.length, 1);
  assert.equal(normalized.tools[0].name, "Read");
  assert.equal(normalized.instruction, undefined);
}

{
  const normalized = normalizeOpenAiTools([readTool], "required");
  assert.match(normalized.instruction, /must call/i);
}

{
  const normalized = normalizeOpenAiTools([readTool], {
    type: "function",
    function: { name: "Read" },
  });
  assert.deepEqual(normalized.tools.map((item) => item.name), ["Read"]);
  assert.match(normalized.instruction, /Read/);
}

assert.deepEqual(normalizeOpenAiTools([readTool], "none").tools, []);
assert.throws(
  () => normalizeOpenAiTools([{ type: "function", function: { name: "bad name", parameters: { type: "object" } } }]),
  /valid function name/i,
);
assert.throws(
  () => normalizeOpenAiTools([readTool, readTool]),
  /duplicate/i,
);
assert.throws(
  () => normalizeOpenAiTools([readTool], { type: "function", function: { name: "Missing" } }),
  /unknown tool/i,
);

{
  const collector = createToolCallCollector();
  collector.add("Read", { file_path: "/tmp/probe" });
  captureExternalToolUseBlocks({
    message: {
      content: [{
        type: "tool_use",
        id: "toolu_real",
        name: "mcp__claude_client_tools__Read",
        input: { file_path: "/tmp/probe" },
      }],
    },
  }, collector, new Set(["Read"]));
  assert.deepEqual(collector.list(), [{
    id: "toolu_real",
    type: "function",
    function: {
      name: "Read",
      arguments: '{"file_path":"/tmp/probe"}',
    },
  }]);
  assert.deepEqual(streamingToolCalls(collector.list()), [{
    index: 0,
    id: "toolu_real",
    type: "function",
    function: {
      name: "Read",
      arguments: '{"file_path":"/tmp/probe"}',
    },
  }]);
}

{
  const collector = createToolCallCollector();
  const server = buildExternalToolServer(normalizeOpenAiTools([readTool]).tools, collector);
  assert.equal(server.type, "sdk");
  assert.equal(server.name, "claude_client_tools");
}

process.stdout.write("TOOLS_OK\n");
