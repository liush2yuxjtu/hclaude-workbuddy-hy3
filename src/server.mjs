import { readFileSync } from "node:fs";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";

import {
  askCodeBuddy,
  listCodeBuddyModels,
  imageTotalMaxBytes,
  maxImageStringLength,
} from "./codebuddy.js";
import { askHy3 } from "./hy3.js";

const PACKAGE_VERSION = readPackageVersion();

function readPackageVersion() {
  try {
    const metadata = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    );
    return typeof metadata.version === "string" ? metadata.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function createServer() {
  const server = new McpServer(
    {
      name: "codebuddy-local-gateway",
      version: PACKAGE_VERSION,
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
    async ({ prompt, model, systemPrompt, images }, context) => {
      try {
        const result = await askCodeBuddy({
          prompt,
          model,
          systemPrompt,
          images,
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
    async ({ prompt, systemPrompt, images }, context) => {
      try {
        const result = await askHy3({
          prompt,
          systemPrompt,
          images,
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

// The stdio read buffer must fit an entire request in memory. Scale it from
// the total image byte budget (base64 inflation plus headroom for the prompt
// and JSON overhead); read at startup so a CODEBUDDY_IMAGE_TOTAL_MAX_BYTES
// override is honored.
const maxBufferSize =
  Math.ceil((imageTotalMaxBytes() * 4) / 3) + 2 * 1024 * 1024;
const transport = new StdioServerTransport(
  process.stdin,
  process.stdout,
  { maxBufferSize },
);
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
    images: z
      .array(z.string().min(1).max(maxImageStringLength()))
      .max(8)
      .optional()
      .describe(
        "Optional images to attach to the prompt. Each may be an http(s) URL, a data URL (JPEG/PNG/GIF/WebP), or a local file path (only when CODEBUDDY_ALLOW_LOCAL_IMAGE_PATHS=1; JPEG/PNG/GIF/WebP). Inline and local images are capped at the decoded byte limit per image (default 5 MiB) and a total decoded limit across images (default 16 MiB); URL image sizes are enforced by the model backend.",
      ),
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
