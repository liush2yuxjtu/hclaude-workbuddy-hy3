import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const cliPath = fileURLToPath(
  new URL("../bin/hy3-local-gateway.mjs", import.meta.url),
);
const useGlobalCommand = process.argv.includes("--global-command");
const transport = new StdioClientTransport({
  command: useGlobalCommand ? "hy3-local-gateway" : process.execPath,
  args: useGlobalCommand ? ["mcp"] : [cliPath, "mcp"],
  ...(useGlobalCommand ? { cwd: tmpdir() } : {}),
  env: {
    CODEBUDDY_MODELS: "hy3,test-local-model",
  },
});
const client = new Client({
  name: "codebuddy-bridge-smoke-test",
  version: "0.2.0",
});

try {
  await client.connect(transport);

  const tools = await client.listTools();
  for (const expected of [
    "ask_codebuddy",
    "ask_hy3",
    "list_codebuddy_models",
  ]) {
    if (!tools.tools.some((tool) => tool.name === expected)) {
      throw new Error(`${expected} was not advertised by the MCP server`);
    }
  }

  const result = await client.callTool({
    name: "list_codebuddy_models",
    arguments: {},
  });

  if (result.isError) {
    throw new Error(JSON.stringify(result.content));
  }

  const text = result.content
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
  if (!text.includes("hy3") || !text.includes("test-local-model")) {
    throw new Error(`Unexpected model list: ${text}`);
  }
  process.stdout.write(
    `${useGlobalCommand ? "MCP_GLOBAL_PROTOCOL_OK" : "MCP_PROTOCOL_OK"}\n`,
  );
} finally {
  await client.close();
}
