import {
  query,
  unstable_v2_createSession as createSession,
} from "@tencent-ai/agent-sdk";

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
  "you have no local tools in this bridge; do not claim to have inspected files, run commands, or modified a project.",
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
  const abort = createAbortScope({
    signal: signal || abortController?.signal,
    timeoutMs,
    timeoutMessage: `CodeBuddy model ${selectedModel} timed out after ${timeoutMs} ms`,
  });
  const textParts = [];
  let resultMessage;
  let responseModel = selectedModel;
  let responseUsage;

  try {
    const response = query({
      prompt,
      options: {
        model: selectedModel,
        maxTurns: 1,
        persistSession: false,
        permissionMode: "plan",
        tools: [],
        ...(effort ? { effort } : {}),
        abortController: abort.controller,
        systemPrompt: buildSystemPrompt(systemPrompt),
        stderr: (data) => process.stderr.write(`[codebuddy] ${data}`),
      },
    });

    for await (const message of response) {
      if (message.type === "assistant") {
        responseModel = message.message.model || responseModel;
        responseUsage = message.message.usage;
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
  const session = createSession({
    permissionMode: "plan",
    tools: [],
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

function buildSystemPrompt(systemPrompt) {
  return [
    DELEGATION_PROMPT,
    systemPrompt ? `Caller role or format instructions:\n${systemPrompt}` : "",
    SAFETY_PROMPT,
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
