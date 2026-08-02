import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

import { askHy3 } from "./hy3.js";

const host = process.env.HY3_PROXY_HOST || "127.0.0.1";
const port = parsePositiveInteger(process.env.HY3_PROXY_PORT, 8787);
const requestTimeoutMs = parsePositiveInteger(
  process.env.HY3_PROXY_TIMEOUT_MS,
  300_000,
);
const maxBodyBytes = parsePositiveInteger(
  process.env.HY3_PROXY_MAX_BODY_BYTES,
  2 * 1024 * 1024,
);
const proxyToken = process.env.HY3_PROXY_TOKEN || "";

if (!isLoopback(host) && !proxyToken) {
  console.error(
    "Refusing to listen on a non-loopback address without HY3_PROXY_TOKEN.",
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
        service: "codebuddy-hy3-local-proxy",
        model: "hy3",
      });
    }

    if (request.method === "GET" && url.pathname === "/v1/models") {
      return sendJson(response, 200, {
        object: "list",
        data: [
          {
            id: "hy3",
            object: "model",
            created: 0,
            owned_by: "codebuddy-local",
          },
        ],
      });
    }

    if (
      request.method === "POST" &&
      url.pathname === "/v1/chat/completions"
    ) {
      const body = await readJsonBody(request);
      return await handleChatCompletion(body, request, response, requestId);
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

    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof Error ? error.message : String(error);
    sendError(
      response,
      status,
      message,
      status >= 500 ? "server_error" : "invalid_request_error",
      status >= 500 ? "hy3_bridge_error" : "invalid_request",
    );
  }
});

server.requestTimeout = requestTimeoutMs + 10_000;
server.headersTimeout = 15_000;

server.listen(port, host, () => {
  console.error(
    `CodeBuddy Hy3 OpenAI-compatible proxy listening on http://${host}:${port}/v1`,
  );
  if (!proxyToken) {
    console.error(
      "HY3_PROXY_TOKEN is not set; only local processes can reach the loopback listener.",
    );
  }
});

async function handleChatCompletion(body, request, response, requestId) {
  validateChatRequest(body);

  const { prompt, systemPrompt } = convertMessages(body.messages, body.response_format);
  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), requestTimeoutMs);

  response.on("close", () => {
    if (!response.writableEnded) {
      abortController.abort();
    }
  });

  let result;
  try {
    result = await askHy3({
      prompt,
      systemPrompt,
      effort: normalizeEffort(body.reasoning_effort),
      abortController,
    });
  } finally {
    clearTimeout(timeout);
  }

  if (abortController.signal.aborted) {
    throw new HttpError(499, "Request was cancelled or timed out");
  }

  const created = Math.floor(Date.now() / 1000);
  const usage = toOpenAiUsage(result.usage);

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
      model: "hy3",
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: "" },
          finish_reason: null,
        },
      ],
    });
    writeSse(response, {
      id: requestId,
      object: "chat.completion.chunk",
      created,
      model: "hy3",
      choices: [
        {
          index: 0,
          delta: { content: result.answer },
          finish_reason: null,
        },
      ],
    });
    writeSse(response, {
      id: requestId,
      object: "chat.completion.chunk",
      created,
      model: "hy3",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      ...(body.stream_options?.include_usage ? { usage } : {}),
    });
    response.end("data: [DONE]\n\n");
    return;
  }

  return sendJson(response, 200, {
    id: requestId,
    object: "chat.completion",
    created,
    model: "hy3",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: result.answer,
        },
        finish_reason: "stop",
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
  if (body.model !== undefined && body.model !== "hy3") {
    throw new HttpError(400, `Unsupported model: ${body.model}`);
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new HttpError(400, "messages must be a non-empty array");
  }
  if (body.n !== undefined && body.n !== 1) {
    throw new HttpError(400, "Only n=1 is supported");
  }
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    throw new HttpError(
      400,
      "External tool/function calling cannot be transparently forwarded through the CodeBuddy Agent SDK. Use the MCP ask_hy3 bridge for agent delegation.",
    );
  }
  if (
    body.tool_choice !== undefined &&
    body.tool_choice !== "none" &&
    body.tool_choice !== null
  ) {
    throw new HttpError(400, "tool_choice is unsupported by this local proxy");
  }
}

function convertMessages(messages, responseFormat) {
  const systemParts = [];
  const conversation = [];

  for (const [index, message] of messages.entries()) {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      throw new HttpError(400, `messages[${index}] must be an object`);
    }
    if (typeof message.role !== "string") {
      throw new HttpError(400, `messages[${index}].role must be a string`);
    }

    const content = textContent(message.content, `messages[${index}].content`);
    if (message.role === "system" || message.role === "developer") {
      systemParts.push(content);
    } else if (["user", "assistant", "tool"].includes(message.role)) {
      conversation.push({
        role: message.role,
        ...(message.name ? { name: String(message.name) } : {}),
        content,
      });
    } else {
      throw new HttpError(400, `Unsupported message role: ${message.role}`);
    }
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

function isLoopback(value) {
  return ["127.0.0.1", "::1", "localhost"].includes(value);
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
