import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";

import { askCodeBuddy, listCodeBuddyModels } from "./codebuddy.js";
import { askHy3 } from "./hy3.js";

function createServer() {
  const server = new McpServer(
    {
      name: "codebuddy-local-gateway",
      version: "0.2.0",
    },
    {
      instructions:
        "Use ask_codebuddy to delegate an independent task to a model available through the locally authenticated CodeBuddy account. Use list_codebuddy_models to discover model IDs. The bridge cannot read or edit files, so include all necessary context in the prompt.",
    },
  );

  server.registerTool(
    "list_codebuddy_models",
    {
      title: "List local CodeBuddy models",
      description:
        "List model IDs available to the current machine's authenticated CodeBuddy account.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (_args, context) => {
      try {
        const models = await listCodeBuddyModels({ signal: context.signal });
        return {
          content: [
            {
              type: "text",
              text: models
                .map(
                  (model) =>
                    `${model.id}\t${model.displayName}${model.description ? `\t${model.description}` : ""}`,
                )
                .join("\n"),
            },
          ],
          structuredContent: { models },
        };
      } catch (error) {
        return toolError("CodeBuddy model discovery", error);
      }
    },
  );

  server.registerTool(
    "ask_codebuddy",
    {
      title: "Ask a local CodeBuddy model",
      description:
        "Delegate a self-contained task to a selected model through the current machine's CodeBuddy login. Include all relevant code or context in the prompt.",
      inputSchema: delegationInputSchema({ includeModel: true }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ prompt, model, systemPrompt }, context) => {
      try {
        const result = await askCodeBuddy({
          prompt,
          model,
          systemPrompt,
          signal: context.signal,
        });
        return toolSuccess(result);
      } catch (error) {
        return toolError(`CodeBuddy ${model}`, error);
      }
    },
  );

  server.registerTool(
    "ask_hy3",
    {
      title: "Ask local CodeBuddy Hy3",
      description:
        "Delegate a self-contained reasoning, coding, review, or second-opinion task to Hy3 through the current machine's CodeBuddy login. Include relevant code or context in the prompt.",
      inputSchema: delegationInputSchema({ includeModel: false }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ prompt, systemPrompt }, context) => {
      try {
        const result = await askHy3({
          prompt,
          systemPrompt,
          signal: context.signal,
        });
        return toolSuccess(result);
      } catch (error) {
        return toolError("Hy3 bridge", error);
      }
    },
  );

  return server;
}

const transport = new StdioServerTransport();
await createServer().connect(transport);
console.error("codebuddy-local-gateway MCP server is ready on stdio");

function delegationInputSchema({ includeModel }) {
  return z.object({
    prompt: z
      .string()
      .min(1)
      .max(100_000)
      .describe("The complete task and all context the selected model needs."),
    ...(includeModel
      ? {
          model: z
            .string()
            .min(1)
            .max(200)
            .default("hy3")
            .describe(
              "A CodeBuddy model ID returned by list_codebuddy_models. Defaults to hy3.",
            ),
        }
      : {}),
    systemPrompt: z
      .string()
      .max(20_000)
      .optional()
      .describe("Optional role or output-format instructions for the model."),
  });
}

function toolSuccess(result) {
  return {
    content: [{ type: "text", text: result.answer }],
    structuredContent: result,
  };
}

function toolError(label, error) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: "text", text: `${label} error: ${message}` }],
    isError: true,
  };
}
