import { askHy3 } from "../src/hy3.js";

const prompt = process.argv.slice(2).join(" ") || "只回复 HY3_LOCAL_OK";

try {
  const result = await askHy3({ prompt });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} catch (error) {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
}
