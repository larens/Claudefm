const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const originalStdinOn = process.stdin.on;
process.stdin.on = function noopStdinOn() {
  return process.stdin;
};
const host = require("./host.cjs");
process.stdin.on = originalStdinOn;

test("only implemented local AI adapters are registered as callable", () => {
  const tools = JSON.parse(fs.readFileSync(path.join(__dirname, "ai-tools.json"), "utf8"));
  const callable = tools.filter((tool) => tool.executionMode === "cli");
  assert.deepEqual(callable.map((tool) => tool.id).sort(), ["claude_code", "codex", "opencode", "workbuddy"]);
  for (const tool of callable) {
    assert.ok(tool.adapter, `${tool.id} should declare an adapter`);
  }
});

test("opencode JSON events yield the final text and error details", () => {
  const raw = [
    '{"type":"text","part":{"type":"text","text":"{\\"say\\":\\"hello\\","}}',
    '{"type":"text","part":{"type":"text","text":"\\"play\\":[]}"}}',
    '{"type":"error","error":{"data":{"message":"sign-in has expired"}}}',
  ].join("\n");
  const parsed = host.extractOpenCodeEvents(raw);
  assert.equal(parsed.text, '{"say":"hello",\n"play":[]}');
  assert.match(parsed.error, /sign-in has expired/);
});

test("structured results are extracted from Claude, Codex, and CodeBuddy payloads", () => {
  assert.deepEqual(host.extractAiStructuredResult({ structured_output: { say: "hi", play: [] } }), {
    say: "hi",
    play: [],
  });
  assert.deepEqual(host.extractAiStructuredResult({ result: '{"say":"hi","play":[]}' }), {
    say: "hi",
    play: [],
  });
  assert.equal(host.extractAiStructuredResult({ result: "not json" }), null);
});

test("local AI authentication failures are recognized", () => {
  assert.equal(host.isLocalAiAuthError("Authentication required. Please use /login command"), true);
  assert.equal(host.isLocalAiAuthError("Kiro's sign-in has expired; HTTP 401"), true);
  assert.equal(host.isLocalAiAuthError("model returned a normal answer"), false);
});
