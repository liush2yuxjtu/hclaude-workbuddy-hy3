import { askCodeBuddy } from "../src/codebuddy.js";

const args = process.argv.slice(2);
const modelFlag = args.indexOf("--model");
const model = modelFlag >= 0 ? args.splice(modelFlag, 2)[1] : "hy3";
if (!model) {
  throw new Error("--model requires a CodeBuddy model ID");
}
const prompt = args.join(" ") || `只回复 ${model.toUpperCase()}_LOCAL_OK`;

try {
  const result = await askCodeBuddy({ prompt, model });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} catch (error) {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
}
