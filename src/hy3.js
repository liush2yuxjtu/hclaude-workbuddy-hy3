import { askCodeBuddy } from "./codebuddy.js";

export function askHy3(options) {
  return askCodeBuddy({ ...options, model: "hy3" });
}
