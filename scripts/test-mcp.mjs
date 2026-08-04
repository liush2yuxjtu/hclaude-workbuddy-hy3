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
    CODEBUDDY_IMAGE_MAX_BYTES: String(8 * 1024 * 1024),
  },
});
const client = new Client({
  name: "codebuddy-bridge-smoke-test",
  version: "0.3.0",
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

  // Multi-image transport and configured-limit test: each 6 MiB payload is
  // above the default per-image limit but below the configured 8 MiB limit,
  // and the combined request is larger than the SDK's default 10 MiB stdio
  // buffer. It must reach image validation and fail on the deliberately wrong
  // PNG signature instead of schema validation or a dropped connection.
  {
    const bigImage = `data:image/png;base64,${Buffer.alloc(
      6 * 1024 * 1024,
      0x41,
    ).toString("base64")}`;
    const withTimeout = (promise, ms) => {
      let timer;
      return Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`no server response within ${ms} ms`)),
            ms,
          );
        }),
      ]).finally(() => clearTimeout(timer));
    };
    let result;
    try {
      result = await withTimeout(
        client.callTool({
          name: "ask_hy3",
          arguments: {
            prompt: "describe these images",
            images: [bigImage, bigImage],
          },
        }),
        15_000,
      );
    } catch (error) {
      const message = String(error?.message ?? error);
      if (/Connection closed|closed|ECONNRESET|EPIPE/i.test(message)) {
        throw new Error(
          `Transport dropped the large multi-image message: ${message.slice(0, 200)}`,
        );
      }
      throw error;
    }
    const errorText = result.content
      .filter((item) => item.type === "text")
      .map((item) => item.text)
      .join("\n");
    if (!result.isError) {
      throw new Error(
        `Expected ask_hy3 to reject invalid images, got: ${errorText.slice(0, 200)}`,
      );
    }
    if (/Connection closed|ECONNRESET|EPIPE/i.test(errorText)) {
      throw new Error(
        `Transport dropped the large multi-image message: ${errorText.slice(0, 200)}`,
      );
    }
    if (!errorText.includes("Invalid image")) {
      throw new Error(
        `Expected image validation error, got: ${errorText.slice(0, 200)}`,
      );
    }
    if (/Too big|expected string to have <=/i.test(errorText)) {
      throw new Error(
        `Configured per-image limit was not reflected in the MCP schema: ${errorText.slice(0, 200)}`,
      );
    }
  }

  process.stdout.write(
    `${useGlobalCommand ? "MCP_GLOBAL_PROTOCOL_OK" : "MCP_PROTOCOL_OK"}\n`,
  );
} finally {
  await client.close();
}
