const CLIENT_IDENTITY_LINES = new Set([
  "You are Claude Code, Anthropic's official CLI for Claude.",
  "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
]);

export function stripClientIdentityParts(content) {
  if (typeof content === "string") {
    return stripClientIdentityText(content);
  }
  if (!Array.isArray(content)) return content;

  return content.flatMap((part) => {
    if (
      !part ||
      typeof part !== "object" ||
      !["text", "input_text", "output_text"].includes(part.type) ||
      typeof part.text !== "string"
    ) {
      return [part];
    }
    const text = stripClientIdentityText(part.text);
    return text ? [{ ...part, text }] : [];
  });
}

export function stripSystemReminderParts(content) {
  if (typeof content === "string") {
    return isSystemReminder(content) ? "" : content;
  }
  if (!Array.isArray(content)) return content;

  return content.filter((part) => {
    if (!part || typeof part !== "object") return true;
    if (!["text", "input_text", "output_text"].includes(part.type)) return true;
    return typeof part.text !== "string" || !isSystemReminder(part.text);
  });
}

function stripClientIdentityText(text) {
  return text
    .split("\n")
    .filter((line) => {
      const value = line.trim();
      return (
        !CLIENT_IDENTITY_LINES.has(value) &&
        !value.startsWith("x-anthropic-billing-header:")
      );
    })
    .join("\n")
    .trim();
}

function isSystemReminder(text) {
  const value = text.trim();
  return (
    value.startsWith("<system-reminder>") &&
    value.endsWith("</system-reminder>")
  );
}
