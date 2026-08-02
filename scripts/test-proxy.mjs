import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const cliPath = fileURLToPath(
  new URL("../bin/hy3-local-gateway.mjs", import.meta.url),
);
const useLiveModels = process.argv.includes("--live-models");
const useGlobalCommand = process.argv.includes("--global-command");
const chatModel = process.argv
  .find((argument) => argument.startsWith("--chat-model="))
  ?.slice("--chat-model=".length);
const port = await reservePort();
let stderr = "";
const childEnv = {
  ...process.env,
  CODEBUDDY_PROXY_PORT: String(port),
};
if (useLiveModels) {
  delete childEnv.CODEBUDDY_MODELS;
} else {
  childEnv.CODEBUDDY_MODELS = "hy3,claude-test-model";
}

const child = spawn(
  useGlobalCommand ? "hy3-local-gateway" : process.execPath,
  useGlobalCommand ? ["proxy"] : [cliPath, "proxy"],
  {
    env: childEnv,
    ...(useGlobalCommand ? { cwd: tmpdir() } : {}),
    stdio: ["ignore", "ignore", "pipe"],
  },
);
child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => {
  stderr += chunk;
});

try {
  const baseUrl = `http://127.0.0.1:${port}`;
  await waitUntilReady(`${baseUrl}/health`, child);

  const health = await fetch(`${baseUrl}/health`).then(readJson);
  if (health.status !== "ok") {
    throw new Error(`Unexpected health response: ${JSON.stringify(health)}`);
  }

  const models = await fetch(`${baseUrl}/v1/models`, {
    headers: { Authorization: "Bearer ignored-local-key" },
  }).then(readJson);
  const ids = models.data?.map((model) => model.id);
  if (
    !ids?.includes("hy3") ||
    (!useLiveModels && !ids.includes("claude-test-model"))
  ) {
    throw new Error(`Unexpected /v1/models response: ${JSON.stringify(models)}`);
  }

  if (chatModel) {
    const completion = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: "Bearer ignored-local-key",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: chatModel,
        messages: [{ role: "user", content: "只回复 GLOBAL_PROXY_OK" }],
      }),
    }).then(readJson);
    const content = completion.choices?.[0]?.message?.content;
    if (completion.model !== chatModel || content !== "GLOBAL_PROXY_OK") {
      throw new Error(
        `Unexpected chat completion response: ${JSON.stringify(completion)}`,
      );
    }
  }

  process.stdout.write(
    `${useGlobalCommand ? "GLOBAL_" : ""}${useLiveModels ? "OPENAI_LIVE_MODELS_OK" : "OPENAI_MODELS_OK"} ${ids.length}${chatModel ? ` CHAT_OK ${chatModel}` : ""}\n`,
  );
} finally {
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    new Promise((resolve) => setTimeout(resolve, 2_000)),
  ]);
}

async function reservePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const selectedPort = typeof address === "object" ? address.port : undefined;
  await new Promise((resolve) => server.close(resolve));
  return selectedPort;
}

async function waitUntilReady(url, processHandle) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (processHandle.exitCode !== null) {
      throw new Error(`Proxy exited early (${processHandle.exitCode}): ${stderr}`);
    }
    try {
      const response = await fetch(url);
      if (response.ok) {
        return;
      }
    } catch {
      // The listener may still be starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Proxy did not become ready: ${stderr}`);
}

async function readJson(response) {
  const body = await response.json();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${JSON.stringify(body)}`);
  }
  return body;
}
