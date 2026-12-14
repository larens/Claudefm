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
  const opencode = tools.find((tool) => tool.id === "opencode");
  const claude = tools.find((tool) => tool.id === "claude_code");
  assert.ok(opencode.priority < claude.priority);
  assert.equal(opencode.defaultModel, "opencode/big-pickle");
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

test("opencode free model is selected by default and can be overridden", () => {
  const tool = { defaultModel: "opencode/big-pickle" };
  const previous = process.env.OPENCODE_MODEL;
  delete process.env.OPENCODE_MODEL;
  try {
    assert.deepEqual(host.buildOpenCodeArgs(tool, "hello"), [
      "run",
      "--format",
      "json",
      "--model",
      "opencode/big-pickle",
      "hello",
    ]);
    process.env.OPENCODE_MODEL = "opencode/mimo-v2.6-flash-free";
    assert.ok(host.buildOpenCodeArgs(tool, "hello").includes("opencode/mimo-v2.6-flash-free"));
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_MODEL;
    else process.env.OPENCODE_MODEL = previous;
  }
});

test("opencode version gate recognizes stale free-tier clients", () => {
  assert.equal(host.parseAiToolVersion("opencode 1.16.2\n"), "1.16.2");
  assert.equal(host.isVersionAtLeast("1.16.2", "1.18.0"), false);
  assert.equal(host.isVersionAtLeast("1.18.0", "1.18.0"), true);
  assert.equal(host.isVersionAtLeast("1.19.6", "1.18.0"), true);
});

test("opencode free quota exhaustion is recognized separately from login errors", () => {
  assert.equal(host.isOpenCodeFreeLimitError("Free usage limit reached. Subscribe to OpenCode Go"), true);
  assert.equal(host.isOpenCodeFreeLimitError("Authentication required"), false);
});
