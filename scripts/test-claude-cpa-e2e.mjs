import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "..");
const home = process.env.HOME;
const cpaBin = process.env.HY3_CPA_BIN || `${home}/.local/lib/claudex/cli-proxy-api`;
const claudeBin = process.env.HY3_CLAUDE_BIN || `${home}/.local/node/bin/claude`;
const desktopAuthFile = process.env.CODEBUDDY_DESKTOP_AUTH_FILE || `${home}/Library/Application Support/CodeBuddyExtension/Data/Public/auth/workbuddy-desktop.info`;
const workdir = await mkdtemp(join(tmpdir(), "hy3-cpa-e2e-"));
const gatewayPort = await freePort();
const cpaPort = await freePort();
const gatewayToken = randomBytes(24).toString("hex");
const cpaToken = `sk-hy3-e2e-${randomBytes(20).toString("hex")}`;
const sentinel = `CLAUDE_HY3_READ_OK_${randomBytes(8).toString("hex")}`;
const clientModel = process.env.HY3_CLAUDE_MODEL || "claude-sonnet-4-6";
const children = [];

try {
  await writeFile(join(workdir, "probe.txt"), `${sentinel}\n`, { mode: 0o600 });
  const configPath = join(workdir, "cpa.yaml");
  await writeFile(configPath, cpaConfig({ cpaPort, gatewayPort, cpaToken, gatewayToken, clientModel, authDir: join(workdir, "auth") }), { mode: 0o600 });
  await chmod(configPath, 0o600);

  const gateway = start(process.execPath, [join(repo, "src/openai-proxy.mjs")], {
    cwd: repo,
    env: {
      ...cleanProxyEnv(process.env),
      PATH: `${home}/.local/node/lib/node_modules/node/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
      CODEBUDDY_DESKTOP_AUTH_FILE: desktopAuthFile,
      CODEBUDDY_DESKTOP_ENVIRONMENT: "internal",
      CODEBUDDY_MODELS: "hy3",
      CODEBUDDY_PROXY_HOST: "127.0.0.1",
      CODEBUDDY_PROXY_PORT: String(gatewayPort),
      CODEBUDDY_PROXY_TOKEN: gatewayToken,
      CODEBUDDY_PROXY_TIMEOUT_MS: "180000",
      CODEBUDDY_QUERY_TIMEOUT_MS: "180000",
    },
  });
  children.push(gateway);
  await waitFor(`http://127.0.0.1:${gatewayPort}/health`, {
    headers: { Authorization: `Bearer ${gatewayToken}` },
  }, gateway);

  const cpa = start(cpaBin, ["-config", configPath], {
    cwd: workdir,
    env: cleanProxyEnv(process.env),
  });
  children.push(cpa);
  await waitFor(`http://127.0.0.1:${cpaPort}/healthz`, {}, cpa, 20_000);
  const modelsResponse = await fetch(`http://127.0.0.1:${cpaPort}/v1/models`, {
    headers: { Authorization: `Bearer ${cpaToken}` },
  });
  const modelsBody = await modelsResponse.json();
  const modelIds = Array.isArray(modelsBody.data) ? modelsBody.data.map((item) => item.id) : [];
  if (!modelsResponse.ok || !modelIds.includes(clientModel)) {
    throw new Error(`CPA model catalog missing ${clientModel}: ${JSON.stringify(modelsBody)}; CPA=${cpa.output}`);
  }

  const anthropicModelsResponse = await fetch(`http://127.0.0.1:${cpaPort}/v1/models?beta=true`, {
    headers: { "x-api-key": cpaToken, "anthropic-version": "2023-06-01" },
  });
  const anthropicModelsBody = await anthropicModelsResponse.json();

  let run;
  try {
    run = await runCommand(claudeBin, [
    "-p",
    "--bare",
    "--tools",
    "Read",
    "--model",
    clientModel,
    "--max-turns",
    "4",
    "--output-format",
    "json",
    `Use the Read tool to read ${join(workdir, "probe.txt")}. Then reply with exactly the file contents and no other text.`,
    ], {
      cwd: workdir,
      env: {
      ...cleanProxyEnv(process.env),
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${cpaPort}`,
      ANTHROPIC_API_KEY: cpaToken,
      ANTHROPIC_MODEL: clientModel,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: clientModel,
      ANTHROPIC_DEFAULT_SONNET_MODEL: clientModel,
      ANTHROPIC_DEFAULT_OPUS_MODEL: clientModel,
      CLAUDE_CODE_SUBAGENT_MODEL: clientModel,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_TELEMETRY: "1",
      NO_PROXY: "127.0.0.1,localhost,::1",
        no_proxy: "127.0.0.1,localhost,::1",
      },
    }, Number(process.env.HY3_E2E_TIMEOUT_MS || 90_000));
  } catch (error) {
    throw new Error(`${error.message}; CPA=${cpa.output.slice(-2400)}; gateway=${gateway.output.slice(-2400)}`);
  }

  if (run.code !== 0) {
    throw new Error(`Claude exited ${run.code}: ${run.stderr.slice(-1200) || run.stdout.slice(-1200)}; Anthropic models=${JSON.stringify(anthropicModelsBody)}; CPA=${cpa.output.slice(-1600)}; gateway=${gateway.output.slice(-1600)}`);
  }
  const payload = JSON.parse(run.stdout);
  const result = String(payload.result || "").trim();
  if (!result.includes(sentinel)) {
    throw new Error(`Expected result to contain ${sentinel}, got ${result || "<empty>"}`);
  }
  if (!Number.isInteger(payload.num_turns) || payload.num_turns < 2) {
    throw new Error(`Expected a tool loop with at least 2 turns, got ${payload.num_turns}`);
  }

  process.stdout.write(`${JSON.stringify({
    status: "CLAUDE_CPA_HY3_TOOL_OK",
    model: clientModel,
    turns: payload.num_turns,
    sentinelMatched: true,
  })}\n`);
} finally {
  for (const child of children.toReversed()) await stop(child);
  await rm(workdir, { recursive: true, force: true });
}

function cpaConfig({ cpaPort, gatewayPort, cpaToken, gatewayToken, clientModel, authDir }) {
  return `host: "127.0.0.1"
port: ${cpaPort}
auth-dir: ${JSON.stringify(authDir)}
api-keys:
  - ${JSON.stringify(cpaToken)}
remote-management:
  allow-remote: false
  secret-key: ""
debug: false
logging-to-file: false
disable-claude-cloak-mode: true
claude-code:
  disable-cloaking-model-list: true
openai-compatibility:
  - name: "hy3-local"
    base-url: "http://127.0.0.1:${gatewayPort}/v1"
    disable-cooling: true
    request-retry: 0
    api-key-entries:
      - api-key: ${JSON.stringify(gatewayToken)}
    models:
      - name: "hy3"
        alias: ${JSON.stringify(clientModel)}
        display-name: "HY3 via WorkBuddy Agent SDK"
`;
}

function cleanProxyEnv(source) {
  const env = { ...source };
  for (const key of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]) delete env[key];
  return env;
}

function start(command, args, options) {
  const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.output = "";
  child.stdout.on("data", (chunk) => { child.output = (child.output + chunk).slice(-8000); });
  child.stderr.on("data", (chunk) => { child.output = (child.output + chunk).slice(-8000); });
  return child;
}

async function waitFor(url, init, child, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Service exited ${child.exitCode}: ${child.output}`);
    try {
      const response = await fetch(url, init);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Service not ready at ${url}: ${child.output}`);
}

function runCommand(command, args, options, timeoutMs) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`Command timed out after ${timeoutMs} ms: ${stderr.slice(-1200)}`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (code) => { clearTimeout(timer); resolvePromise({ code, stdout, stderr }); });
  });
}

async function stop(child) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolvePromise) => child.once("exit", resolvePromise)),
    new Promise((resolvePromise) => setTimeout(resolvePromise, 2_000)),
  ]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

function freePort() {
  return new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" ? address.port : 0;
      server.close((error) => error ? reject(error) : resolvePromise(port));
    });
  });
}
