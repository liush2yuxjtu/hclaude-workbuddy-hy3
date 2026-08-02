import { query } from "@tencent-ai/agent-sdk";

const DEFAULT_SYSTEM_PROMPT = [
  "You are Hy3 acting as a delegated reasoning sub-agent.",
  "Answer the request directly and return only information useful to the parent agent.",
  "You have no local tools in this bridge; do not claim to have inspected files or run commands.",
].join(" ");

export async function askHy3({
  prompt,
  systemPrompt,
  effort,
  abortController,
}) {
  const textParts = [];
  let resultMessage;
  let responseModel = "hy3";
  let responseUsage;

  const response = query({
    prompt,
    options: {
      model: "hy3",
      maxTurns: 1,
      persistSession: false,
      permissionMode: "plan",
      tools: [],
      ...(effort ? { effort } : {}),
      ...(abortController ? { abortController } : {}),
      systemPrompt: systemPrompt
        ? `${DEFAULT_SYSTEM_PROMPT}\n\nAdditional instructions:\n${systemPrompt}`
        : DEFAULT_SYSTEM_PROMPT,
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

  if (resultMessage && resultMessage.subtype !== "success") {
    const details = resultMessage.errors?.join("; ") ?? resultMessage.subtype;
    throw new Error(`CodeBuddy Hy3 failed: ${details}`);
  }

  const answer =
    resultMessage?.subtype === "success" && resultMessage.result
      ? resultMessage.result
      : textParts.join("\n");

  if (!answer.trim()) {
    throw new Error("CodeBuddy Hy3 returned no text");
  }

  return {
    answer,
    model: responseModel,
    durationMs:
      resultMessage?.subtype === "success" ? resultMessage.duration_ms : undefined,
    usage:
      resultMessage?.subtype === "success"
        ? resultMessage.usage
        : responseUsage,
  };
}
