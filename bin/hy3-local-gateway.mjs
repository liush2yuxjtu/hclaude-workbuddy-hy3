#!/usr/bin/env node

import { readFileSync } from "node:fs";

const [command, ...extraArgs] = process.argv.slice(2);

if (extraArgs.length > 0) {
  fail(`Unexpected arguments: ${extraArgs.join(" ")}`);
}

switch (command) {
  case "mcp":
    await import("../src/server.mjs");
    break;
  case "proxy":
    await import("../src/openai-proxy.mjs");
    break;
  case "models": {
    const { listCodeBuddyModels } = await import("../src/codebuddy.js");
    const models = await listCodeBuddyModels();
    process.stdout.write(`${JSON.stringify(models, null, 2)}\n`);
    break;
  }
  case "--version":
  case "-v": {
    try {
      const packageJson = JSON.parse(
        readFileSync(new URL("../package.json", import.meta.url), "utf8"),
      );
      process.stdout.write(`${packageJson.version}\n`);
    } catch (error) {
      fail(`Cannot read package version: ${error.message}`);
    }
    break;
  }
  case "help":
  case "--help":
  case "-h":
  case undefined:
    printHelp();
    break;
  default:
    fail(`Unknown command: ${command}`);
}

function printHelp() {
  process.stdout.write(`Usage: hy3-local-gateway <command>

Commands:
  mcp      Start the stdio MCP server
  proxy    Start the loopback OpenAI-compatible HTTP proxy
  models   List models available to the local CodeBuddy account
  help     Show this help

Options:
  -h, --help       Show this help
  -v, --version    Show the package version
`);
}

function fail(message) {
  process.stderr.write(`${message}\n\n`);
  printHelp();
  process.exit(1);
}
