import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";

import {
  query,
  unstable_v2_createSession as createSession,
} from "@tencent-ai/agent-sdk";

import { readDesktopAuthEnv } from "./codebuddy-auth.mjs";
import {
  buildExternalToolServer,
  captureExternalToolUseBlocks,
  createToolCallCollector,
  EXTERNAL_TOOL_SERVER_NAME,
} from "./openai-tools.mjs";

const DEFAULT_MODEL = "hy3";
const DEFAULT_QUERY_TIMEOUT_MS = 300_000;
const DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS = 60_000;
const DEFAULT_MODEL_CACHE_TTL_MS = 300_000;

const DELEGATION_PROMPT = [
  "You are acting as a delegated reasoning sub-agent.",
  "Answer the request directly and return only information useful to the parent agent.",
].join(" ");

const SAFETY_PROMPT = [
  "Non-negotiable bridge constraints:",
  "you have no built-in local tools in this bridge; only explicitly provided external tools may inspect files, run commands, or modify a project.",
].join(" ");

const EXTERNAL_TOOL_PROMPT = [
  "External tools are executed by the calling Claude Code client.",
  "When a tool is needed, call it and stop so the client can return its result in the next request.",
].join(" ");

let modelCache;
let modelCacheExpiresAt = 0;
let modelDiscoveryPromise;

export class CodeBuddyTimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = "CodeBuddyTimeoutError";
  }
}

export class CodeBuddyCancelledError extends Error {
  constructor(message = "CodeBuddy request was cancelled") {
    super(message);
    this.name = "CodeBuddyCancelledError";
  }
}

export async function askCodeBuddy({
  prompt,
  model = DEFAULT_MODEL,
  systemPrompt,
  effort,
  images,
  externalTools = [],
  signal,
  abortController,
  timeoutMs = readPositiveInteger(
    process.env.CODEBUDDY_QUERY_TIMEOUT_MS,
    DEFAULT_QUERY_TIMEOUT_MS,
  ),
}) {
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new TypeError("prompt must be a non-empty string");
  }

  const selectedModel = normalizeModelId(model);
  const sdkEnv = readDesktopAuthEnv();
  const abort = createAbortScope({
    signal: signal || abortController?.signal,
    timeoutMs,
    timeoutMessage: `CodeBuddy model ${selectedModel} timed out after ${timeoutMs} ms`,
  });
  const textParts = [];
  const toolCollector = createToolCallCollector();
  const externalToolNames = new Set(externalTools.map((item) => item.name));
  const externalToolServer = buildExternalToolServer(externalTools, toolCollector);
  let resultMessage;
  let responseModel = selectedModel;
  let responseUsage;
  const capturedToolResult = () => ({
    answer: "",
    toolCalls: toolCollector.list(),
    model: responseModel,
    requestedModel: selectedModel,
    durationMs: normalizeDuration(
      resultMessage?.subtype === "success"
        ? resultMessage.duration_ms
        : undefined,
    ),
    usage:
      resultMessage?.subtype === "success"
        ? resultMessage.usage
        : responseUsage,
  });

  try {
    const response = query({
      prompt: buildPrompt(prompt, images),
      options: {
        model: selectedModel,
        maxTurns: 1,
        permissionMode: externalToolServer ? "bypassPermissions" : "plan",
        tools: [],
        includePartialMessages: Boolean(externalToolServer),
        ...(externalToolServer
          ? {
              mcpServers: { [EXTERNAL_TOOL_SERVER_NAME]: externalToolServer },
              strictMcpConfig: true,
            }
          : {}),
        ...(effort ? { effort } : {}),
        ...(sdkEnv ? { env: sdkEnv } : {}),
        abortController: abort.controller,
        systemPrompt: buildSystemPrompt(systemPrompt, Boolean(externalToolServer)),
        stderr: (data) => process.stderr.write(`[codebuddy] ${data}`),
      },
    });

    for await (const message of response) {
      if (message.type === "assistant") {
        responseModel = message.message.model || responseModel;
        responseUsage = message.message.usage;
        captureExternalToolUseBlocks(
          message,
          toolCollector,
          externalToolNames,
        );
        for (const block of message.message.content) {
          if (block.type === "text") {
            textParts.push(block.text);
          }
        }
      } else if (message.type === "result") {
        resultMessage = message;
      } else if (message.type === "error") {
        throw new Error(message.error);
      }
    }

    if (toolCollector.hasCalls()) {
      return capturedToolResult();
    }
    throwIfAborted(abort);

    if (resultMessage && resultMessage.subtype !== "success") {
      const details = resultMessage.errors?.join("; ") ?? resultMessage.subtype;
      throw new Error(`CodeBuddy ${selectedModel} failed: ${details}`);
    }

    const answer =
      resultMessage?.subtype === "success" && resultMessage.result
        ? resultMessage.result
        : textParts.join("\n");

    if (!answer.trim()) {
      throw new Error(`CodeBuddy ${selectedModel} returned no text`);
    }

    return {
      answer,
      toolCalls: [],
      model: responseModel,
      requestedModel: selectedModel,
      durationMs: normalizeDuration(
        resultMessage?.subtype === "success"
          ? resultMessage.duration_ms
          : undefined,
      ),
      usage:
        resultMessage?.subtype === "success"
          ? resultMessage.usage
          : responseUsage,
    };
  } catch (error) {
    if (toolCollector.hasCalls()) {
      return capturedToolResult();
    }
    throwIfAborted(abort);
    throw error;
  } finally {
    abort.cleanup();
  }
}

export async function listCodeBuddyModels({
  forceRefresh = false,
  signal,
  timeoutMs = readPositiveInteger(
    process.env.CODEBUDDY_MODEL_DISCOVERY_TIMEOUT_MS,
    DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS,
  ),
} = {}) {
  const configuredModels = parseConfiguredModels(process.env.CODEBUDDY_MODELS);
  if (configuredModels) {
    return configuredModels;
  }

  const now = Date.now();
  if (!forceRefresh && modelCache && now < modelCacheExpiresAt) {
    return modelCache;
  }

  if (!modelDiscoveryPromise) {
    modelDiscoveryPromise = discoverCodeBuddyModels(timeoutMs)
      .then((models) => {
        modelCache = models;
        modelCacheExpiresAt =
          Date.now() +
          readPositiveInteger(
            process.env.CODEBUDDY_MODEL_CACHE_TTL_MS,
            DEFAULT_MODEL_CACHE_TTL_MS,
          );
        return models;
      })
      .finally(() => {
        modelDiscoveryPromise = undefined;
      });
  }

  return await waitForPromise(modelDiscoveryPromise, signal);
}

export function clearModelCache() {
  modelCache = undefined;
  modelCacheExpiresAt = 0;
}

async function discoverCodeBuddyModels(timeoutMs) {
  const abort = createAbortScope({
    timeoutMs,
    timeoutMessage: `CodeBuddy model discovery timed out after ${timeoutMs} ms`,
  });
  const sdkEnv = readDesktopAuthEnv();
  const session = createSession({
    permissionMode: "plan",
    tools: [],
    ...(sdkEnv ? { env: sdkEnv } : {}),
    stderr: (data) => process.stderr.write(`[codebuddy] ${data}`),
  });

  try {
    await waitForPromise(session.connect(), abort.controller.signal);
    const models = await waitForPromise(
      session.getAvailableModels(),
      abort.controller.signal,
    );
    throwIfAborted(abort);

    const normalized = deduplicateModels(
      models.map((model) => ({
        id: model.modelId,
        displayName: model.name || model.modelId,
        description: model.description || "",
      })),
    );

    if (normalized.length === 0) {
      throw new Error("CodeBuddy returned an empty model list");
    }
    return normalized;
  } catch (error) {
    throwIfAborted(abort);
    throw error;
  } finally {
    abort.cleanup();
    session.close();
  }
}


const IMAGE_MEDIA_TYPES = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

const SUPPORTED_IMAGE_MEDIA_TYPES = new Set(Object.values(IMAGE_MEDIA_TYPES));

// Per-image decoded byte cap. Read at call time so it can be raised/lowered
// via CODEBUDDY_IMAGE_MAX_BYTES without restarting the process.
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const IMAGE_TOTAL_MAX_BYTES = 16 * 1024 * 1024;
export const MAX_LOCAL_IMAGE_PATH_LENGTH = 4096;
export const MAX_IMAGE_URL_LENGTH = 8192;

export function imageMaxBytes() {
  return readPositiveInteger(
    process.env.CODEBUDDY_IMAGE_MAX_BYTES,
    IMAGE_MAX_BYTES,
  );
}

export function maxImageStringLength() {
  const maxDecodedBytes = Math.min(imageMaxBytes(), imageTotalMaxBytes());
  const maxDataUrlLength = Math.ceil((maxDecodedBytes * 4) / 3) + 512;
  return Math.max(
    maxDataUrlLength,
    MAX_LOCAL_IMAGE_PATH_LENGTH,
    MAX_IMAGE_URL_LENGTH,
  );
}

export function imageTotalMaxBytes() {
  return readPositiveInteger(
    process.env.CODEBUDDY_IMAGE_TOTAL_MAX_BYTES,
    IMAGE_TOTAL_MAX_BYTES,
  );
}

function base64DecodedLength(value) {
  let length = Math.floor((value.length * 3) / 4);
  if (value.endsWith("==")) {
    length -= 2;
  } else if (value.endsWith("=")) {
    length -= 1;
  }
  return length;
}

function allowLocalImagePaths() {
  return /^(1|true|yes|on)$/i.test(
    process.env.CODEBUDDY_ALLOW_LOCAL_IMAGE_PATHS || "",
  );
}

/**
 * Build the prompt passed to the CodeBuddy SDK.
 *
 * Without images this is the plain prompt string. With images it becomes an
 * async iterable of a single user message whose content blocks carry both the
 * text prompt and one image block per image, so multimodal models can actually
 * see the pictures. Images may be data URLs, http(s) URLs, or (only when
 * CODEBUDDY_ALLOW_LOCAL_IMAGE_PATHS is enabled) local file paths. Invalid or
 * oversized inputs are rejected with an error naming the offending image
 * rather than silently dropped.
 */
export function buildPrompt(prompt, images) {
  if (!images || images.length === 0) {
    return prompt;
  }

  const content = [{ type: "text", text: prompt }];
  const totalMaxBytes = imageTotalMaxBytes();
  let totalBytes = 0;
  images.forEach((image, index) => {
    const source = parseImageSource(image, index);
    content.push({ type: "image", source });
    if (source.type === "base64") {
      totalBytes += base64DecodedLength(source.data);
      if (totalBytes > totalMaxBytes) {
        throw new Error(
          `Images exceed the total ${totalMaxBytes}-byte decoded limit`,
        );
      }
    }
  });

  return (async function* () {
    yield {
      type: "user",
      session_id: "",
      message: { role: "user", content },
      parent_tool_use_id: null,
    };
  })();
}

export function parseImageSource(image, index = 0) {
  const invalid = (reason) => {
    throw new Error(`Invalid image #${index + 1}: ${reason}`);
  };

  if (typeof image === "string") {
    const value = image.trim();
    if (!value) {
      return invalid("value is empty");
    }
    if (/^data:/i.test(value)) {
      return parseDataUrlSource(value, invalid);
    }
    if (/^https?:\/\//i.test(value)) {
      if (value.length > MAX_IMAGE_URL_LENGTH) {
        return invalid(`URL exceeds ${MAX_IMAGE_URL_LENGTH} characters`);
      }
      return { type: "url", url: value };
    }
    return parseLocalFileSource(value, invalid);
  }

  if (image && typeof image === "object") {
    if (typeof image.url === "string" && image.url.trim()) {
      const url = image.url.trim();
      if (!/^https?:\/\//i.test(url)) {
        return invalid("url must be an http(s) URL");
      }
      if (url.length > MAX_IMAGE_URL_LENGTH) {
        return invalid(`URL exceeds ${MAX_IMAGE_URL_LENGTH} characters`);
      }
      return { type: "url", url };
    }
    if (typeof image.data === "string" && image.data) {
      const mediaType =
        typeof image.media_type === "string" ? image.media_type.trim() : "";
      return validateBase64Source(mediaType, image.data, invalid);
    }
    return invalid(
      "unsupported image object (expected { url } or { media_type, data })",
    );
  }

  return invalid("must be a string or an image object");
}

function parseDataUrlSource(value, invalid) {
  const match = /^data:([^,]*);base64,([\s\S]*)$/i.exec(value);
  if (!match) {
    return invalid("malformed data URL (expected data:<mime>;base64,<data>)");
  }
  const mediaType = match[1].split(";")[0].trim() || "text/plain";
  return validateBase64Source(mediaType, match[2], invalid);
}

function validateBase64Source(mediaType, data, invalid) {
  mediaType = mediaType.toLowerCase();
  if (!SUPPORTED_IMAGE_MEDIA_TYPES.has(mediaType)) {
    return invalid(
      `unsupported media type "${mediaType}" (supported: ${[...SUPPORTED_IMAGE_MEDIA_TYPES].join(", ")})`,
    );
  }
  const normalized = data.replace(/[\r\n\t ]/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
    return invalid("data is not valid base64");
  }
  const buffer = Buffer.from(normalized, "base64");
  const maxBytes = imageMaxBytes();
  if (buffer.length > maxBytes) {
    return invalid(
      `image is ${buffer.length} bytes, exceeding the ${maxBytes}-byte limit`,
    );
  }
  if (!matchesImageMagic(buffer, mediaType)) {
    return invalid(`bytes do not match the declared type ${mediaType}`);
  }
  return { type: "base64", media_type: mediaType, data: normalized };
}

function parseLocalFileSource(path, invalid) {
  if (!allowLocalImagePaths()) {
    return invalid(
      "local file paths are disabled; use a data: or http(s) URL, or set CODEBUDDY_ALLOW_LOCAL_IMAGE_PATHS=1 to enable them",
    );
  }
  if (path.length > MAX_LOCAL_IMAGE_PATH_LENGTH) {
    return invalid(
      `local path exceeds ${MAX_LOCAL_IMAGE_PATH_LENGTH} characters`,
    );
  }
  const mediaType = IMAGE_MEDIA_TYPES[extname(path).toLowerCase()];
  if (!mediaType) {
    return invalid(
      `unsupported file extension (supported: ${Object.keys(IMAGE_MEDIA_TYPES).join(", ")})`,
    );
  }
  let stats;
  try {
    stats = statSync(path);
  } catch (error) {
    return invalid(`cannot read local file: ${error.message}`);
  }
  if (!stats.isFile()) {
    return invalid("local path is not a regular file");
  }
  const maxBytes = imageMaxBytes();
  if (stats.size > maxBytes) {
    return invalid(
      `file is ${stats.size} bytes, exceeding the ${maxBytes}-byte limit`,
    );
  }
  let buffer;
  try {
    buffer = readFileSync(path);
  } catch (error) {
    return invalid(`cannot read local file: ${error.message}`);
  }
  if (!matchesImageMagic(buffer, mediaType)) {
    return invalid("file content does not match its extension");
  }
  return {
    type: "base64",
    media_type: mediaType,
    data: buffer.toString("base64"),
  };
}

function matchesImageMagic(buffer, mediaType) {
  if (!Buffer.isBuffer(buffer)) {
    return false;
  }
  switch (mediaType) {
    case "image/jpeg":
      return (
        buffer.length >= 3 &&
        buffer[0] === 0xff &&
        buffer[1] === 0xd8 &&
        buffer[2] === 0xff
      );
    case "image/png":
      return (
        buffer.length >= 8 &&
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47 &&
        buffer[4] === 0x0d &&
        buffer[5] === 0x0a &&
        buffer[6] === 0x1a &&
        buffer[7] === 0x0a
      );
    case "image/gif":
      return (
        buffer.length >= 6 &&
        buffer.toString("ascii", 0, 3) === "GIF" &&
        buffer[3] === 0x38 &&
        (buffer[4] === 0x37 || buffer[4] === 0x39) &&
        buffer[5] === 0x61
      );
    case "image/webp":
      return (
        buffer.length >= 12 &&
        buffer.toString("ascii", 0, 4) === "RIFF" &&
        buffer.toString("ascii", 8, 12) === "WEBP"
      );
    default:
      return false;
  }
}

function buildSystemPrompt(systemPrompt, hasExternalTools = false) {
  return [
    DELEGATION_PROMPT,
    systemPrompt ? `Caller role or format instructions:\n${systemPrompt}` : "",
    SAFETY_PROMPT,
    hasExternalTools ? EXTERNAL_TOOL_PROMPT : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function normalizeModelId(model) {
  if (typeof model !== "string" || !model.trim()) {
    throw new TypeError("model must be a non-empty string");
  }
  if (model.length > 200 || /[\r\n\0]/u.test(model)) {
    throw new TypeError("model is not a valid CodeBuddy model ID");
  }
  return model.trim();
}

function parseConfiguredModels(value) {
  if (!value) {
    return undefined;
  }
  const models = value
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
    .map((id) => ({ id: normalizeModelId(id), displayName: id, description: "" }));
  const deduplicated = deduplicateModels(models);
  if (deduplicated.length === 0) {
    throw new Error("CODEBUDDY_MODELS does not contain a valid model ID");
  }
  return deduplicated;
}

function deduplicateModels(models) {
  const seen = new Set();
  return models.filter((model) => {
    const id = normalizeModelId(model.id);
    if (seen.has(id)) {
      return false;
    }
    seen.add(id);
    model.id = id;
    return true;
  });
}

function createAbortScope({ signal, timeoutMs, timeoutMessage }) {
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort(signal?.reason);

  if (signal?.aborted) {
    onExternalAbort();
  } else {
    signal?.addEventListener("abort", onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new CodeBuddyTimeoutError(timeoutMessage));
  }, timeoutMs);
  timer.unref?.();

  return {
    controller,
    didTimeOut: () => timedOut,
    timeoutMessage,
    cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onExternalAbort);
    },
  };
}

function throwIfAborted(abort) {
  if (!abort.controller.signal.aborted) {
    return;
  }
  if (abort.didTimeOut()) {
    throw new CodeBuddyTimeoutError(abort.timeoutMessage);
  }
  throw new CodeBuddyCancelledError();
}

function waitForPromise(promise, signal) {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason || new CodeBuddyCancelledError());
  }
  return new Promise((resolve, reject) => {
    const onAbort = () =>
      reject(signal.reason || new CodeBuddyCancelledError());
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function readPositiveInteger(value, fallback) {
  if (value === undefined || value === "") {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizeDuration(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}
