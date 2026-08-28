import { readFileSync, statSync } from "node:fs";

const MAX_AUTH_FILE_BYTES = 128 * 1024;

export function readDesktopAuthEnv(
  path = process.env.CODEBUDDY_DESKTOP_AUTH_FILE || "",
) {
  if (!path) return undefined;

  const stat = statSync(path);
  if (!stat.isFile() || stat.size > MAX_AUTH_FILE_BYTES) {
    throw new Error(`WorkBuddy desktop auth path is not a valid auth file: ${path}`);
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error(`WorkBuddy desktop auth file is not owned by the current user: ${path}`);
  }

  let data;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`WorkBuddy desktop auth file contains invalid JSON: ${error.message}`);
  }
  const token = data?.auth?.accessToken;
  if (typeof token !== "string" || !token) {
    throw new Error(`WorkBuddy desktop auth file contains no access token: ${path}`);
  }

  return {
    CODEBUDDY_AUTH_TOKEN: token,
    CODEBUDDY_INTERNET_ENVIRONMENT:
      process.env.CODEBUDDY_DESKTOP_ENVIRONMENT || "internal",
    CODEBUDDY_CREDENTIALS_IN_MEMORY: "1",
  };
}
