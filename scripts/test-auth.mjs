import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { readDesktopAuthEnv } from "../src/codebuddy-auth.mjs";

const dir = await mkdtemp(join(tmpdir(), "hy3-auth-test-"));
try {
  const valid = join(dir, "auth.info");
  await writeFile(valid, JSON.stringify({ auth: { accessToken: "test-token" } }), { mode: 0o600 });
  assert.deepEqual(readDesktopAuthEnv(valid), {
    CODEBUDDY_AUTH_TOKEN: "test-token",
    CODEBUDDY_INTERNET_ENVIRONMENT: "internal",
    CODEBUDDY_CREDENTIALS_IN_MEMORY: "1",
  });

  const invalid = join(dir, "invalid.info");
  await writeFile(invalid, "not json", { mode: 0o600 });
  assert.throws(() => readDesktopAuthEnv(invalid), /invalid JSON/i);
  assert.equal(readDesktopAuthEnv(""), undefined);
  process.stdout.write("AUTH_OK\n");
} finally {
  await rm(dir, { recursive: true, force: true });
}
