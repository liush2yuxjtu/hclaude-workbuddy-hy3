import assert from "node:assert/strict";

import {
  stripClientIdentityParts,
  stripSystemReminderParts,
} from "../src/openai-content.mjs";

const reminder = {
  type: "text",
  text: "<system-reminder>internal client metadata</system-reminder>",
};
const user = { type: "text", text: "hi" };

assert.deepEqual(stripSystemReminderParts([reminder, user, reminder]), [user]);
assert.equal(
  stripSystemReminderParts(" <system-reminder>metadata</system-reminder> "),
  "",
);
assert.equal(stripSystemReminderParts("normal user text"), "normal user text");
assert.deepEqual(stripSystemReminderParts([{ type: "image_url", image_url: {} }]), [
  { type: "image_url", image_url: {} },
]);

const compactSystem = { type: "text", text: "Use external tools when needed." };
assert.deepEqual(
  stripClientIdentityParts([
    { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." },
    compactSystem,
  ]),
  [compactSystem],
);
assert.equal(
  stripClientIdentityParts(
    "You are a Claude agent, built on Anthropic's Claude Agent SDK.\nKeep this instruction.",
  ),
  "Keep this instruction.",
);

process.stdout.write("CONTENT_OK\n");
