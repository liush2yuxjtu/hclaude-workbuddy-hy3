import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const cliPath = fileURLToPath(
  new URL("../bin/hy3-local-gateway.mjs", import.meta.url),
);
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [cliPath, "mcp"],
});
const client = new Client({ name: "hy3-bridge-smoke-test", version: "0.1.0" });

try {
  await client.connect(transport);

  const tools = await client.listTools();
  if (!tools.tools.some((tool) => tool.name === "ask_hy3")) {
    throw new Error("ask_hy3 was not advertised by the MCP server");
  }

  const result = await client.callTool({
    name: "ask_hy3",
    arguments: { prompt: "只回复 MCP_HY3_OK" },
  });

  if (result.isError) {
    throw new Error(JSON.stringify(result.content));
  }

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} finally {
  await client.close();
}
