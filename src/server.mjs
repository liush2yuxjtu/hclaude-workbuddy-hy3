import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod/v4";

import { askHy3 } from "./hy3.js";

function createServer() {
  const server = new McpServer(
    {
      name: "codebuddy-hy3-local",
      version: "0.1.0",
    },
    {
      instructions:
        "Use ask_hy3 to delegate an independent reasoning or review task to the locally authenticated CodeBuddy Hy3 model. The bridge cannot read or edit files, so include all necessary context in the prompt.",
    },
  );

  server.registerTool(
    "ask_hy3",
    {
      title: "Ask local CodeBuddy Hy3",
      description:
        "Delegate a self-contained reasoning, coding, review, or second-opinion task to Hy3 through the current machine's CodeBuddy login. Include relevant code or context in the prompt.",
      inputSchema: z.object({
        prompt: z
          .string()
          .min(1)
          .max(100_000)
          .describe("The complete task and all context Hy3 needs."),
        systemPrompt: z
          .string()
          .max(20_000)
          .optional()
          .describe("Optional role or output-format instructions for Hy3."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ prompt, systemPrompt }) => {
      try {
        const result = await askHy3({ prompt, systemPrompt });
        return {
          content: [{ type: "text", text: result.answer }],
          structuredContent: result,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Hy3 bridge error: ${message}` }],
          isError: true,
        };
      }
    },
  );

  return server;
}

serveStdio(createServer);
console.error("codebuddy-hy3-local MCP server is ready on stdio");
