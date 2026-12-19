import test from "node:test";
import assert from "node:assert/strict";
import { BUILTIN_SLASH_COMMANDS, parseSlashInput, sanitizeAgentSlug } from "../src/slash-defs.ts";
import { SOUL_PRESETS, getSoulPreset } from "../src/soul.ts";

test("parseSlashInput parses command names and multiline arguments", () => {
  assert.equal(parseSlashInput("hello world"), null);
  assert.equal(parseSlashInput("/"), null);
  assert.deepEqual(parseSlashInput("/status"), { name: "status", args: "" });
  assert.deepEqual(parseSlashInput("  /REMEMBER  Stack :: Zig + CF DO "), {
    name: "remember",
    args: "Stack :: Zig + CF DO",
  });
  assert.deepEqual(parseSlashInput("/alarm 300 Check HN\nand summarize"), {
    name: "alarm",
    args: "300 Check HN\nand summarize",
  });
});

test("sanitizeAgentSlug enforces safe DO shard names", () => {
  assert.equal(sanitizeAgentSlug("work"), "work");
  assert.equal(sanitizeAgentSlug("Research_01"), "research_01");
  assert.equal(sanitizeAgentSlug("../etc/passwd"), "primary");
  assert.equal(sanitizeAgentSlug(""), "primary");
  assert.equal(sanitizeAgentSlug("   ", "fallback"), "fallback");
});

test("built-in slash commands and soul presets are well-formed", () => {
  const names = new Set(BUILTIN_SLASH_COMMANDS.map((c) => c.name));
  assert.equal(names.size, BUILTIN_SLASH_COMMANDS.length);
  assert.ok(names.has("status"));
  assert.ok(names.has("soul"));
  assert.ok(names.has("remember"));
  assert.ok(names.has("alarm"));
  assert.ok(names.has("agent"));
  assert.ok(getSoulPreset("blackwall"));
  assert.ok(getSoulPreset("minimal"));
  assert.ok(getSoulPreset("watchdog"));
  assert.equal(SOUL_PRESETS.length, 3);
});
