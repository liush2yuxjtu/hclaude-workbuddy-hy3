import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildPrompt,
  MAX_IMAGE_URL_LENGTH,
  maxImageStringLength,
} from "../src/codebuddy.js";

// Minimal-but-magic-correct byte prefixes so magic-number validation has
// something to check. The decoder only inspects the leading signature bytes.
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a]);
const GIF_BYTES = Buffer.from([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x00, 0x00, 0x00, 0x00,
]); // GIF89a
const WEBP_BYTES = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);

const b64 = (buf) => buf.toString("base64");

/** Consume buildPrompt's return (string or async iterable) into an array. */
async function promptContent(prompt) {
  if (typeof prompt === "string") {
    return prompt;
  }
  const messages = [];
  for await (const message of prompt) {
    messages.push(message);
  }
  return messages[0].message.content;
}

async function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "hy3-img-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// --- no images ---------------------------------------------------------

assert.equal(buildPrompt("hello"), "hello", "plain prompt returned as-is");
assert.equal(
  buildPrompt("hello", []),
  "hello",
  "empty image list returns plain prompt",
);
assert.equal(
  buildPrompt("hello", undefined),
  "hello",
  "undefined images returns plain prompt",
);

// Lowering decoded byte limits must not make valid URL strings fail schema.
process.env.CODEBUDDY_IMAGE_MAX_BYTES = "1";
process.env.CODEBUDDY_IMAGE_TOTAL_MAX_BYTES = "1";
try {
  assert.equal(maxImageStringLength(), MAX_IMAGE_URL_LENGTH);
} finally {
  delete process.env.CODEBUDDY_IMAGE_MAX_BYTES;
  delete process.env.CODEBUDDY_IMAGE_TOTAL_MAX_BYTES;
}

// --- data URLs ----------------------------------------------------------

{
  const content = await promptContent(
    buildPrompt("hi", [`data:image/png;base64,${b64(PNG_BYTES)}`]),
  );
  assert.equal(content[0].type, "text");
  assert.equal(content[1].type, "image");
  assert.equal(content[1].source.type, "base64");
  assert.equal(content[1].source.media_type, "image/png");
  assert.ok(
    Buffer.from(content[1].source.data, "base64").equals(PNG_BYTES),
    "decoded bytes round-trip",
  );
}

for (const [mime, bytes] of [
  ["image/jpeg", JPEG_BYTES],
  ["image/gif", GIF_BYTES],
  ["image/webp", WEBP_BYTES],
]) {
  const content = await promptContent(
    buildPrompt("hi", [`data:${mime};base64,${b64(bytes)}`]),
  );
  assert.equal(content[1].source.media_type, mime);
}

// data URL with extra parameters before ;base64
{
  const content = await promptContent(
    buildPrompt("hi", [
      `data:image/png;charset=utf-8;base64,${b64(PNG_BYTES)}`,
    ]),
  );
  assert.equal(content[1].source.media_type, "image/png");
}

// URI schemes and MIME types are case-insensitive; MIME is normalized.
{
  const content = await promptContent(
    buildPrompt("hi", [`DATA:image/PNG;base64,${b64(PNG_BYTES)}`]),
  );
  assert.equal(content[1].source.media_type, "image/png");
}

// unsupported media type
assert.throws(
  () => buildPrompt("hi", ["data:image/bmp;base64,AAAA"]),
  /Invalid image #1: unsupported media type "image\/bmp"/,
  "unsupported data URL MIME rejected with image index",
);

// invalid base64 payload
assert.throws(
  () => buildPrompt("hi", ["data:image/png;base64,not!!base64"]),
  /Invalid image #1: data is not valid base64/,
  "malformed base64 rejected",
);

// decoded size above the limit
{
  process.env.CODEBUDDY_IMAGE_MAX_BYTES = "8";
  try {
    assert.throws(
      () => buildPrompt("hi", [`data:image/png;base64,${b64(PNG_BYTES)}`]),
      /exceeding the 8-byte limit/,
      "oversized data URL rejected",
    );
  } finally {
    delete process.env.CODEBUDDY_IMAGE_MAX_BYTES;
  }
}

// combined decoded size across multiple images above the total limit
{
  process.env.CODEBUDDY_IMAGE_TOTAL_MAX_BYTES = "10";
  try {
    assert.throws(
      () =>
        buildPrompt("hi", [
          `data:image/png;base64,${b64(PNG_BYTES)}`,
          `data:image/png;base64,${b64(PNG_BYTES)}`,
        ]),
      /exceed the total 10-byte decoded limit/,
      "combined images over the total limit rejected",
    );
  } finally {
    delete process.env.CODEBUDDY_IMAGE_TOTAL_MAX_BYTES;
  }
}

// bytes do not match the declared MIME
assert.throws(
  () => buildPrompt("hi", [`data:image/png;base64,${b64(JPEG_BYTES)}`]),
  /Invalid image #1: bytes do not match the declared type image\/png/,
  "MIME spoofing rejected",
);

// a PNG header truncated to the first 4 signature bytes is still invalid
assert.throws(
  () =>
    buildPrompt("hi", [
      `data:image/png;base64,${b64(Buffer.from([0x89, 0x50, 0x4e, 0x47]))}`,
    ]),
  /Invalid image #1: bytes do not match the declared type image\/png/,
  "short PNG signature prefix rejected",
);

// "GIFx9" looks like a GIF at a glance but is not a real version string
assert.throws(
  () =>
    buildPrompt("hi", [
      `data:image/gif;base64,${b64(Buffer.from([0x47, 0x49, 0x46, 0x78, 0x39]))}`,
    ]),
  /Invalid image #1: bytes do not match the declared type image\/gif/,
  "approximate-but-wrong GIF signature rejected",
);

// --- http(s) URLs -------------------------------------------------------

{
  const content = await promptContent(
    buildPrompt("hi", ["https://example.com/a.png"]),
  );
  assert.equal(content[1].source.type, "url");
  assert.equal(content[1].source.url, "https://example.com/a.png");
}

{
  const content = await promptContent(
    buildPrompt("hi", ["HTTPS://example.com/a.png"]),
  );
  assert.equal(content[1].source.type, "url");
  assert.equal(content[1].source.url, "HTTPS://example.com/a.png");
}

assert.throws(
  () => buildPrompt("hi", [`https://example.com/${"a".repeat(9000)}.png`]),
  /URL exceeds/,
  "oversized URL rejected",
);

// --- local file paths ---------------------------------------------------

delete process.env.CODEBUDDY_ALLOW_LOCAL_IMAGE_PATHS;
assert.throws(
  () => buildPrompt("hi", [join(tmpdir(), "photo.png")]),
  /local file paths are disabled/,
  "local paths disabled by default",
);

// enabled + valid file
process.env.CODEBUDDY_ALLOW_LOCAL_IMAGE_PATHS = "1";
try {
  await withTempDir(async (dir) => {
    const file = join(dir, "photo.png");
    writeFileSync(file, PNG_BYTES);
    const content = await promptContent(buildPrompt("hi", [file]));
    assert.equal(content[1].source.type, "base64");
    assert.equal(content[1].source.media_type, "image/png");
    assert.ok(
      Buffer.from(content[1].source.data, "base64").equals(PNG_BYTES),
      "enabled local path loads and base64-encodes",
    );
  });
} finally {
  delete process.env.CODEBUDDY_ALLOW_LOCAL_IMAGE_PATHS;
}

// missing file
process.env.CODEBUDDY_ALLOW_LOCAL_IMAGE_PATHS = "1";
try {
  assert.throws(
    () => buildPrompt("hi", [join(tmpdir(), "no-such-image-xyz.png")]),
    /cannot read local file/,
    "missing local file rejected",
  );
} finally {
  delete process.env.CODEBUDDY_ALLOW_LOCAL_IMAGE_PATHS;
}

// unsupported extension
process.env.CODEBUDDY_ALLOW_LOCAL_IMAGE_PATHS = "1";
try {
  assert.throws(
    () => buildPrompt("hi", ["C:\\tmp\\photo.bmp"]),
    /unsupported file extension/,
    "unsupported local extension rejected",
  );
} finally {
  delete process.env.CODEBUDDY_ALLOW_LOCAL_IMAGE_PATHS;
}

// file too large
process.env.CODEBUDDY_ALLOW_LOCAL_IMAGE_PATHS = "1";
process.env.CODEBUDDY_IMAGE_MAX_BYTES = "8";
try {
  await withTempDir((dir) => {
    const file = join(dir, "photo.png");
    writeFileSync(file, PNG_BYTES); // 12 bytes
    assert.throws(
      () => buildPrompt("hi", [file]),
      /exceeding the 8-byte limit/,
      "oversized local file rejected before reading",
    );
  });
} finally {
  delete process.env.CODEBUDDY_ALLOW_LOCAL_IMAGE_PATHS;
  delete process.env.CODEBUDDY_IMAGE_MAX_BYTES;
}

// file content does not match its extension
process.env.CODEBUDDY_ALLOW_LOCAL_IMAGE_PATHS = "1";
try {
  await withTempDir((dir) => {
    const file = join(dir, "photo.png");
    writeFileSync(file, JPEG_BYTES);
    assert.throws(
      () => buildPrompt("hi", [file]),
      /file content does not match its extension/,
      "local file magic mismatch rejected",
    );
  });
} finally {
  delete process.env.CODEBUDDY_ALLOW_LOCAL_IMAGE_PATHS;
}

// path that is a directory (with a supported-looking name)
process.env.CODEBUDDY_ALLOW_LOCAL_IMAGE_PATHS = "1";
try {
  await withTempDir((dir) => {
    mkdirSync(join(dir, "photo.png"));
    assert.throws(
      () => buildPrompt("hi", [join(dir, "photo.png")]),
      /not a regular file/,
      "directory path rejected",
    );
  });
} finally {
  delete process.env.CODEBUDDY_ALLOW_LOCAL_IMAGE_PATHS;
}

// path over the length limit
process.env.CODEBUDDY_ALLOW_LOCAL_IMAGE_PATHS = "1";
try {
  assert.throws(
    () => buildPrompt("hi", [`${"x".repeat(5000)}.png`]),
    /exceeds 4096 characters/,
    "over-long local path rejected",
  );
} finally {
  delete process.env.CODEBUDDY_ALLOW_LOCAL_IMAGE_PATHS;
}

// --- image objects ------------------------------------------------------

{
  const content = await promptContent(
    buildPrompt("hi", [{ url: "https://example.com/a.webp" }]),
  );
  assert.equal(content[1].source.type, "url");
  assert.equal(content[1].source.url, "https://example.com/a.webp");
}

assert.throws(
  () => buildPrompt("hi", [{ url: "file:///etc/passwd" }]),
  /http\(s\) URL/,
  "non-http object URL rejected",
);

{
  const content = await promptContent(
    buildPrompt("hi", [{ media_type: "image/gif", data: b64(GIF_BYTES) }]),
  );
  assert.equal(content[1].source.type, "base64");
  assert.equal(content[1].source.media_type, "image/gif");
}

assert.throws(
  () => buildPrompt("hi", [{ data: b64(PNG_BYTES) }]),
  /unsupported media type/,
  "object without media_type rejected",
);

assert.throws(
  () => buildPrompt("hi", [{ foo: "bar" }]),
  /unsupported image object/,
  "unrecognized image object rejected",
);

// --- edge cases ----------------------------------------------------------

assert.throws(
  () => buildPrompt("hi", ["   "]),
  /Invalid image #1: value is empty/,
  "blank string rejected",
);

assert.throws(
  () => buildPrompt("hi", [42]),
  /must be a string or an image object/,
  "non-string non-object rejected",
);

assert.throws(
  () =>
    buildPrompt("hi", [
      "https://example.com/a.png",
      "data:image/bmp;base64,AAAA",
    ]),
  /Invalid image #2/,
  "second invalid image reports index 2",
);

{
  const content = await promptContent(
    buildPrompt("hi", [
      `data:image/png;base64,${b64(PNG_BYTES)}`,
      { media_type: "image/webp", data: b64(WEBP_BYTES) },
      "https://example.com/a.gif",
    ]),
  );
  assert.equal(content.length, 4, "text + three image blocks");
}

process.stdout.write("IMAGES_OK\n");
