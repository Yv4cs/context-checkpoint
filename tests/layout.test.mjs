// Run: node --test tests/*.test.mjs
// Checkpoint layouts (folder .checkpoint/ vs single HANDOFF.md) and the SessionEnd auto snapshot.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { handle, redact, resolveHandoff, SNAP_START, withSnapshot } from "../scripts/checkpoint.mjs";

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "cc-layout-"));
  const project = join(root, "project");
  mkdirSync(project);
  return { root, project, data: join(root, "data"), transcript: join(root, "t.jsonl") };
}
const envFor = (sb, extra = {}) => ({ CLAUDE_PROJECT_DIR: sb.project, CLAUDE_CONFIG_DIR: join(sb.root, "cfg"), ...extra });
const event = (sb, name, extra = {}) => ({ hook_event_name: name, session_id: "s1", transcript_path: sb.transcript,
  cwd: sb.project, ...extra });
const run = (sb, data, env = {}) => handle(data, { env: envFor(sb, env), argv: ["node", "x", "--data", sb.data] });
const ctx = (out) => out.hookSpecificOutput.additionalContext;

function folder(sb, state = "# State\n\n## Current task\n- **Goal:** ship v2\n") {
  const dir = join(sb.project, ".checkpoint");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "STATE.md"), state);
  return dir;
}
const past = (path, secondsAgo) => { const t = Date.now() / 1000 - secondsAgo; utimesSync(path, t, t); };

// Transcript lines in Claude Code's JSONL shape (only the fields the hook reads).
const userLine = (text) => JSON.stringify({ type: "user", message: { role: "user", content: text } });
const toolLine = (name, input, timestamp = new Date().toISOString()) => JSON.stringify({ type: "assistant", timestamp,
  message: { model: "claude-opus-5-5", content: [{ type: "tool_use", name, input }],
    usage: { input_tokens: 10, cache_read_input_tokens: 5_000, cache_creation_input_tokens: 0 } } });
const textLine = (text) => JSON.stringify({ type: "assistant", message: { model: "claude-opus-5-5",
  content: [{ type: "text", text }], usage: { input_tokens: 10, cache_read_input_tokens: 5_000 } } });
const transcript = (sb, lines) => writeFileSync(sb.transcript, lines.join("\n") + "\n");

// ---------- which layout ----------

test("layout: new project -> .checkpoint/ folder", () => {
  const sb = sandbox();
  const h = resolveHandoff({ handoffPath: "" }, {}, envFor(sb));
  assert.equal(h.mode, "dir");
  assert.equal(h.label, ".checkpoint/STATE.md");
  assert.equal(h.state, join(sb.project, ".checkpoint", "STATE.md"));
});

test("layout: a project with only HANDOFF.md keeps the single file", () => {
  const sb = sandbox();
  writeFileSync(join(sb.project, "HANDOFF.md"), "x");
  assert.equal(resolveHandoff({ handoffPath: "" }, {}, envFor(sb)).mode, "file");
  folder(sb);   // once the folder exists it wins (a leftover HANDOFF.md stub does not matter)
  assert.equal(resolveHandoff({ handoffPath: "" }, {}, envFor(sb)).mode, "dir");
});

test("layout: explicit handoff_path, file or folder (trailing slash or existing folder)", () => {
  const sb = sandbox();
  assert.equal(resolveHandoff({ handoffPath: "HANDOFF.md" }, {}, envFor(sb)).mode, "file");
  const d = resolveHandoff({ handoffPath: "notes/ckpt/" }, {}, envFor(sb));
  assert.deepEqual([d.mode, d.label, d.dirLabel], ["dir", "notes/ckpt/STATE.md", "notes/ckpt"]);
  mkdirSync(join(sb.project, "work"));
  assert.equal(resolveHandoff({ handoffPath: "work" }, {}, envFor(sb)).label, "work/STATE.md");
});

// ---------- folder layout: what Claude gets ----------

test("folder: checkpoint notice asks to rewrite STATE.md and append decisions", () => {
  const sb = sandbox();
  transcript(sb, [JSON.stringify({ type: "assistant", message: { model: "claude-opus-5-5",
    usage: { input_tokens: 10, cache_read_input_tokens: 130_000, cache_creation_input_tokens: 0 } } })]);
  const out = run(sb, event(sb, "UserPromptSubmit"));
  assert.match(ctx(out), /rewrite \.checkpoint\/STATE\.md and append any new decision to \.checkpoint\/decisions\.md/);
  assert.match(out.systemMessage, /\.checkpoint\/STATE\.md/);
  assert.ok(!existsSync(join(sb.project, ".checkpoint")), "the hook never creates the folder");
});

test("folder: /clear pointer names STATE.md, cold files by name only, the snapshot only when newer", () => {
  const sb = sandbox();
  assert.equal(run(sb, event(sb, "SessionStart", { source: "clear" })), null);   // nothing yet: silent
  const dir = folder(sb);
  writeFileSync(join(dir, "decisions.md"), "- 2026-12-11: chose X because Y\n");
  writeFileSync(join(dir, "auto-snapshot.md"), "# Auto snapshot\n");
  past(join(dir, "auto-snapshot.md"), 600);   // older than STATE.md: Claude already folded it in
  let note = ctx(run(sb, event(sb, "SessionStart", { source: "clear" })));
  assert.match(note, /read \.checkpoint\/STATE\.md and re-check/);
  assert.match(note, /decisions\.md in \.checkpoint\/ are reference, read only if needed/);
  assert.doesNotMatch(note, /auto-snapshot|ship v2|chose X/);
  past(join(dir, "STATE.md"), 1200);          // snapshot newer than STATE.md: worth reading
  note = ctx(run(sb, event(sb, "SessionStart", { source: "clear" })));
  assert.match(note, /then \.checkpoint\/auto-snapshot\.md \(what happened after it was written\)/);
  assert.ok(note.length < 500, `pointer stays small: ${note.length} chars`);
});

test("folder: /compact injects the whole STATE.md (capped), PreCompact names it", () => {
  const sb = sandbox();
  folder(sb, "# State\n\n## Current task\n- ship v2\n\n## Blockers\n- usage cap\n");
  const note = ctx(run(sb, event(sb, "SessionStart", { source: "compact" })));
  assert.match(note, /ship v2[\s\S]*usage cap/);
  folder(sb, "x".repeat(10_000));
  assert.match(ctx(run(sb, event(sb, "SessionStart", { source: "compact" }))), /truncated/);
  assert.match(run(sb, event(sb, "PreCompact", { trigger: "auto" })), /\.checkpoint\/STATE\.md holds the last/);
});

test("folder: status-line state points at STATE.md", () => {
  const sb = sandbox();
  transcript(sb, [textLine("hi")]);
  run(sb, event(sb, "UserPromptSubmit"));
  const state = JSON.parse(readFileSync(join(sb.data, "s1.json"), "utf8"));
  assert.equal(state.handoff, join(sb.project, ".checkpoint", "STATE.md"));
});

// ---------- SessionEnd auto snapshot ----------

function workSession(sb, extraFiles = []) {
  transcript(sb, [
    userLine("first request"),
    userLine("<command-name>/clear</command-name>"),            // slash-command wrapper: skipped
    userLine("fix the login bug, my key is sk-ant-abcdefghijklmnop123"),
    toolLine("Edit", { file_path: join(sb.project, "src", "login.js") }),
    ...extraFiles.map((f) => toolLine("Write", { file_path: f })),
    toolLine("Bash", { command: "npm test -- --token=supersecretvalue" }),
    textLine("Fixed; tests pass."),
  ]);
}

test("snapshot (folder): writes auto-snapshot.md, overwrites it, never touches STATE.md", () => {
  const sb = sandbox();
  const dir = folder(sb);
  workSession(sb, [join(dir, "STATE.md")]);   // Claude's own checkpoint write is not reported as work
  const before = readFileSync(join(dir, "STATE.md"), "utf8");
  assert.equal(run(sb, event(sb, "SessionEnd", { reason: "clear" })), null);
  const snap = readFileSync(join(dir, "auto-snapshot.md"), "utf8");
  assert.match(snap, /^# Auto snapshot \(.*at \/clear\)/);
  assert.match(snap, /fix the login bug/);
  assert.match(snap, /src\/login\.js/);
  assert.doesNotMatch(snap, /\.checkpoint\/STATE\.md`|<command-name>/);
  assert.doesNotMatch(snap, /sk-ant-abcdefghijklmnop123|supersecretvalue/);
  assert.match(snap, /Fixed; tests pass/);
  assert.equal(readFileSync(join(dir, "STATE.md"), "utf8"), before);
  workSession(sb);
  run(sb, event(sb, "SessionEnd", { reason: "clear" }));
  assert.equal((readFileSync(join(dir, "auto-snapshot.md"), "utf8").match(/# Auto snapshot/g) || []).length, 1);
});

test("snapshot (file): replaces its section instead of appending", () => {
  const sb = sandbox();
  const file = join(sb.project, "HANDOFF.md");
  writeFileSync(file, "# Handoff\n\n## Current task\n- ship v2\n");
  workSession(sb);
  run(sb, event(sb, "SessionEnd", { reason: "clear" }));
  run(sb, event(sb, "SessionEnd", { reason: "prompt_input_exit" }));
  const text = readFileSync(file, "utf8");
  assert.equal(text.split(SNAP_START).length, 2);
  assert.match(text, /^# Handoff\n\n## Current task\n- ship v2\n/);
  assert.match(text, /at exit\)/);
  assert.ok(!existsSync(join(sb.project, ".checkpoint")));
});

test("snapshot: no checkpoint -> no file; other reasons, empty sessions and the off option -> nothing", () => {
  const sb = sandbox();
  workSession(sb);
  run(sb, event(sb, "SessionEnd", { reason: "clear" }));
  assert.ok(!existsSync(join(sb.project, ".checkpoint")) && !existsSync(join(sb.project, "HANDOFF.md")));
  const dir = folder(sb);
  run(sb, event(sb, "SessionEnd", { reason: "other" }));
  run(sb, event(sb, "SessionEnd", { reason: "clear" }), { CLAUDE_PLUGIN_OPTION_SNAPSHOT_ON_CLEAR: "off" });
  run(sb, event(sb, "SessionEnd", { reason: "clear", agent_id: "a1" }));
  transcript(sb, [textLine("only Claude spoke")]);
  run(sb, event(sb, "SessionEnd", { reason: "clear" }));
  assert.ok(!existsSync(join(dir, "auto-snapshot.md")));
});

test("redact and withSnapshot helpers", () => {
  assert.equal(redact("api_key=abc123 and password: hunter2"), "api_key=[redacted] and password: [redacted]");
  assert.equal(redact("ghp_abcdefghij1234567890"), "[redacted]");
  assert.equal(withSnapshot("# A\n", `${SNAP_START}\nS\n<!-- context-checkpoint:auto-snapshot:end -->`),
    `# A\n\n${SNAP_START}\nS\n<!-- context-checkpoint:auto-snapshot:end -->\n`);
});
