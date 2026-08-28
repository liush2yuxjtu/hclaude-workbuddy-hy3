import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

import {
  askCodeBuddy,
  CodeBuddyCancelledError,
  CodeBuddyTimeoutError,
  listCodeBuddyModels,
} from "./codebuddy.js";
import {
  stripClientIdentityParts,
  stripSystemReminderParts,
} from "./openai-content.mjs";
import {
  normalizeOpenAiTools,
  streamingToolCalls,
} from "./openai-tools.mjs";

const host = readProxySetting("HOST") || "127.0.0.1";
const port = parsePositiveInteger(readProxySetting("PORT"), 8787);
const requestTimeoutMs = parsePositiveInteger(
  readProxySetting("TIMEOUT_MS"),
  300_000,
);
const maxBodyBytes = parsePositiveInteger(
  readProxySetting("MAX_BODY_BYTES"),
  2 * 1024 * 1024,
);
const proxyToken = readProxySetting("TOKEN") || "";

if (!isLoopback(host) && !proxyToken) {
  console.error(
    "Refusing to listen on a non-loopback address without CODEBUDDY_PROXY_TOKEN.",
  );
  process.exit(1);
}

const server = createServer(async (request, response) => {
  const requestId = `chatcmpl-${randomUUID().replaceAll("-", "")}`;

  try {
    setSecurityHeaders(response);

    if (!isAuthorized(request)) {
      return sendError(
        response,
        401,
        "Invalid or missing bearer token",
        "authentication_error",
        "invalid_api_key",
      );
    }

    const url = new URL(request.url || "/", `http://${host}:${port}`);

    if (request.method === "GET" && url.pathname === "/health") {
      return sendJson(response, 200, {
        status: "ok",
        service: "codebuddy-local-gateway",
        default_model: "hy3",
      });
    }

    if (request.method === "GET" && url.pathname === "/v1/models") {
      const models = await listCodeBuddyModels();
      return sendJson(response, 200, {
        object: "list",
        data: models.map((model) => ({
          id: model.id,
          object: "model",
          created: 0,
          owned_by: "codebuddy-local",
          name: model.displayName,
          ...(model.description ? { description: model.description } : {}),
        })),
      });
    }

    if (
      request.method === "POST" &&
      url.pathname === "/v1/chat/completions"
    ) {
      const body = await readJsonBody(request);
      return await handleChatCompletion(body, response, requestId);
    }

    return sendError(
      response,
      404,
      `Route not found: ${request.method} ${url.pathname}`,
      "invalid_request_error",
      "not_found",
    );
  } catch (error) {
    if (response.headersSent || response.writableEnded) {
      response.destroy();
      return;
    }

    let status = 500;
    if (error instanceof HttpError) {
      status = error.status;
    } else if (error instanceof CodeBuddyTimeoutError) {
      status = 504;
    } else if (error instanceof CodeBuddyCancelledError) {
      status = 499;
    }
    const message = error instanceof Error ? error.message : String(error);
    sendError(
      response,
      status,
      message,
      status >= 500 ? "server_error" : "invalid_request_error",
      status >= 500 ? "codebuddy_bridge_error" : "invalid_request",
    );
  }
});

server.requestTimeout = requestTimeoutMs + 10_000;
server.headersTimeout = 15_000;

server.listen(port, host, () => {
  console.error(
    `CodeBuddy OpenAI-compatible proxy listening on http://${host}:${port}/v1`,
  );
  if (!proxyToken) {
    console.error(
      "CODEBUDDY_PROXY_TOKEN is not set; only local processes can reach the loopback listener.",
    );
  }
});

async function handleChatCompletion(body, response, requestId) {
  validateChatRequest(body);

  const selectedModel = body.model || "hy3";
  let externalTools;
  let toolInstruction;
  try {
    ({ tools: externalTools, instruction: toolInstruction } =
      normalizeOpenAiTools(body.tools, body.tool_choice));
  } catch (error) {
    throw new HttpError(400, error.message);
  }
  const { prompt, systemPrompt } = convertMessages(
    body.messages,
    body.response_format,
    toolInstruction,
  );
  const abortController = new AbortController();

  response.on("close", () => {
    if (!response.writableEnded) {
      abortController.abort();
    }
  });

  let result;
  try {
    result = await askCodeBuddy({
      prompt,
      model: selectedModel,
      systemPrompt,
      effort: normalizeEffort(body.reasoning_effort),
      externalTools,
      signal: abortController.signal,
      timeoutMs: requestTimeoutMs,
    });
  } catch (error) {
    if (error instanceof CodeBuddyTimeoutError) {
      throw new HttpError(504, error.message);
    }
    if (error instanceof CodeBuddyCancelledError) {
      throw new HttpError(499, error.message);
    }
    throw error;
  }

  const created = Math.floor(Date.now() / 1000);
  const usage = toOpenAiUsage(result.usage);
  const responseModel = result.model || selectedModel;
  const toolCalls = result.toolCalls || [];
  const finishReason = toolCalls.length > 0 ? "tool_calls" : "stop";

  if (body.stream === true) {
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    writeSse(response, {
      id: requestId,
      object: "chat.completion.chunk",
      created,
      model: responseModel,
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: "" },
          finish_reason: null,
        },
      ],
    });
    if (toolCalls.length > 0) {
      writeSse(response, {
        id: requestId,
        object: "chat.completion.chunk",
        created,
        model: responseModel,
        choices: [
          {
            index: 0,
            delta: { tool_calls: streamingToolCalls(toolCalls) },
            finish_reason: null,
          },
        ],
      });
    } else {
      writeSse(response, {
        id: requestId,
        object: "chat.completion.chunk",
        created,
        model: responseModel,
        choices: [
          {
            index: 0,
            delta: { content: result.answer },
            finish_reason: null,
          },
        ],
      });
    }
    writeSse(response, {
      id: requestId,
      object: "chat.completion.chunk",
      created,
      model: responseModel,
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      ...(body.stream_options?.include_usage ? { usage } : {}),
    });
    response.end("data: [DONE]\n\n");
    return;
  }

  return sendJson(response, 200, {
    id: requestId,
    object: "chat.completion",
    created,
    model: responseModel,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: toolCalls.length > 0 ? null : result.answer,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: finishReason,
      },
    ],
    usage,
    system_fingerprint: "codebuddy-local-agent-sdk",
  });
}

function validateChatRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "Request body must be a JSON object");
  }
  if (
    body.model !== undefined &&
    (typeof body.model !== "string" ||
      !body.model.trim() ||
      body.model.length > 200 ||
      /[\r\n\0]/u.test(body.model))
  ) {
    throw new HttpError(400, "model must be a valid CodeBuddy model ID");
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new HttpError(400, "messages must be a non-empty array");
  }
  if (body.n !== undefined && body.n !== 1) {
    throw new HttpError(400, "Only n=1 is supported");
  }
}

function convertMessages(messages, responseFormat, toolInstruction) {
  const systemParts = [];
  const conversation = [];

  for (const [index, message] of messages.entries()) {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      throw new HttpError(400, `messages[${index}] must be an object`);
    }
    if (typeof message.role !== "string") {
      throw new HttpError(400, `messages[${index}].role must be a string`);
    }

    if (message.role === "system" || message.role === "developer") {
      const content = textContent(
        stripClientIdentityParts(message.content),
        `messages[${index}].content`,
      );
      if (content) systemParts.push(content);
    } else if (message.role === "user") {
      conversation.push({
        role: "user",
        content: textContent(
          stripSystemReminderParts(message.content),
          `messages[${index}].content`,
        ),
      });
    } else if (message.role === "assistant") {
      const content = message.content === null || message.content === undefined
        ? ""
        : textContent(message.content, `messages[${index}].content`);
      const toolCalls = normalizeHistoryToolCalls(message.tool_calls, index);
      if (!content && toolCalls.length === 0) {
        throw new HttpError(
          400,
          `messages[${index}] assistant message must have content or tool_calls`,
        );
      }
      conversation.push({
        role: "assistant",
        ...(content ? { content } : {}),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
    } else if (message.role === "tool") {
      if (typeof message.tool_call_id !== "string" || !message.tool_call_id) {
        throw new HttpError(
          400,
          `messages[${index}].tool_call_id must be a non-empty string`,
        );
      }
      conversation.push({
        role: "tool",
        tool_call_id: message.tool_call_id,
        ...(message.name ? { name: String(message.name) } : {}),
        content: textContent(message.content, `messages[${index}].content`),
      });
    } else {
      throw new HttpError(400, `Unsupported message role: ${message.role}`);
    }
  }

  if (toolInstruction) {
    systemParts.push(toolInstruction);
  }

  if (responseFormat?.type === "json_object") {
    systemParts.push("Return a single valid JSON object and no surrounding prose.");
  } else if (
    responseFormat !== undefined &&
    responseFormat?.type !== "text"
  ) {
    throw new HttpError(
      400,
      "Only response_format types text and json_object are supported",
    );
  }

  if (conversation.length === 0) {
    throw new HttpError(400, "At least one non-system message is required");
  }

  const prompt =
    conversation.length === 1 && conversation[0].role === "user"
      ? conversation[0].content
      : [
          "Continue this conversation and output only the next assistant message.",
          JSON.stringify(conversation),
        ].join("\n\n");

  return {
    prompt,
    systemPrompt: systemParts.join("\n\n") || undefined,
  };
}

function normalizeHistoryToolCalls(rawCalls, messageIndex) {
  if (rawCalls === undefined || rawCalls === null) return [];
  if (!Array.isArray(rawCalls)) {
    throw new HttpError(
      400,
      `messages[${messageIndex}].tool_calls must be an array`,
    );
  }

  return rawCalls.map((call, callIndex) => {
    const id = call?.id;
    const name = call?.function?.name;
    const rawArguments = call?.function?.arguments ?? "{}";
    if (typeof id !== "string" || !id) {
      throw new HttpError(
        400,
        `messages[${messageIndex}].tool_calls[${callIndex}].id must be a non-empty string`,
      );
    }
    if (typeof name !== "string" || !name) {
      throw new HttpError(
        400,
        `messages[${messageIndex}].tool_calls[${callIndex}].function.name must be a non-empty string`,
      );
    }
    if (
      typeof rawArguments !== "string" &&
      (!rawArguments ||
        typeof rawArguments !== "object" ||
        Array.isArray(rawArguments))
    ) {
      throw new HttpError(
        400,
        `messages[${messageIndex}].tool_calls[${callIndex}].function.arguments must be JSON text or an object`,
      );
    }
    const argumentsJson = typeof rawArguments === "string"
      ? rawArguments
      : JSON.stringify(rawArguments);
    try {
      JSON.parse(argumentsJson);
    } catch {
      throw new HttpError(
        400,
        `messages[${messageIndex}].tool_calls[${callIndex}].function.arguments must contain valid JSON`,
      );
    }
    return {
      id,
      type: "function",
      function: { name, arguments: argumentsJson },
    };
  });
}

function textContent(content, fieldName) {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    throw new HttpError(400, `${fieldName} must be text or an array of text parts`);
  }

  return content
    .map((part, index) => {
      if (
        part &&
        typeof part === "object" &&
        ["text", "input_text", "output_text"].includes(part.type) &&
        typeof part.text === "string"
      ) {
        return part.text;
      }
      throw new HttpError(
        400,
        `${fieldName}[${index}] is not a supported text content part`,
      );
    })
    .join("\n");
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;

  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBodyBytes) {
      throw new HttpError(413, `Request body exceeds ${maxBodyBytes} bytes`);
    }
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Request body is not valid JSON");
  }
}

function normalizeEffort(value) {
  return ["low", "medium", "high", "xhigh"].includes(value)
    ? value
    : undefined;
}

function toOpenAiUsage(usage) {
  const promptTokens = usage?.input_tokens || 0;
  const completionTokens = usage?.output_tokens || 0;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    prompt_tokens_details: {
      cached_tokens: usage?.cache_read_input_tokens || 0,
    },
  };
}

function writeSse(response, payload) {
  response.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function sendJson(response, status, body) {
  const data = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(data),
  });
  response.end(data);
}

function sendError(response, status, message, type, code) {
  return sendJson(response, status, {
    error: {
      message,
      type,
      param: null,
      code,
    },
  });
}

function setSecurityHeaders(response) {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Cache-Control", "no-store");
}

function isAuthorized(request) {
  if (!proxyToken) {
    return true;
  }

  const authorization = request.headers.authorization || "";
  const suppliedToken = authorization.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : request.headers["x-api-key"] || "";

  const supplied = Buffer.from(String(suppliedToken));
  const expected = Buffer.from(proxyToken);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function parsePositiveInteger(value, fallback) {
  if (value === undefined || value === "") {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    console.error(`Invalid positive integer: ${value}`);
    process.exit(1);
  }
  return parsed;
}

function readProxySetting(suffix) {
  return (
    process.env[`CODEBUDDY_PROXY_${suffix}`] ??
    process.env[`HY3_PROXY_${suffix}`]
  );
}

function isLoopback(value) {
  return ["127.0.0.1", "::1", "localhost"].includes(value);
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
