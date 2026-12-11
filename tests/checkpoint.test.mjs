// Run: node --test tests/
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { compactWindow, currentTaskSection, handle, isLegacy200k, lastUsage, parseThreshold, readConfig, SKILL }
  from "../scripts/checkpoint.mjs";
import { stripAnsi } from "../scripts/style.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "checkpoint.mjs");

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "cc-test-"));
  const project = join(root, "project");
  const data = join(root, "data");
  mkdirSync(project);
  return { root, project, data, transcript: join(root, "t.jsonl") };
}

function assistant(tokens, extra = {}) {
  return JSON.stringify({
    type: "assistant",
    message: { model: "claude-opus-5-5", usage: { input_tokens: 10, cache_read_input_tokens: tokens - 10,
      cache_creation_input_tokens: 0 } },
    ...extra,
  }) + "\n";
}

// Isolated env: no user settings leak into the window detection.
function envFor(sb, extra = {}) {
  return { CLAUDE_PROJECT_DIR: sb.project, CLAUDE_CONFIG_DIR: join(sb.root, "cfg"), ...extra };
}

function event(sb, name = "UserPromptSubmit", extra = {}) {
  return { hook_event_name: name, session_id: "s1", transcript_path: sb.transcript, cwd: sb.project, ...extra };
}

const run = (sb, data, env = {}) => handle(data, { env: envFor(sb, env), argv: ["node", "x", "--data", sb.data] });

test("below the threshold: silent", () => {
  const sb = sandbox();
  writeFileSync(sb.transcript, assistant(50_000));
  assert.equal(run(sb, event(sb)), null);
});

test("past the threshold: fires once, names the namespaced skill, then stays quiet", () => {
  const sb = sandbox();
  writeFileSync(sb.transcript, assistant(130_000));
  const out = run(sb, event(sb));
  assert.ok(out);
  assert.equal(out.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.match(out.hookSpecificOutput.additionalContext, /CONTEXT CHECKPOINT/);
  assert.ok(out.hookSpecificOutput.additionalContext.includes(SKILL));
  assert.match(stripAnsi(out.systemMessage), /130k tokens · threshold 120k\n.*33% of the 400k auto-compact window/);
  appendFileSync(sb.transcript, assistant(140_000));
  assert.equal(run(sb, event(sb, "PostToolUse")), null);
});

test("re-arms only after a real drop (below 60% of the threshold)", () => {
  const sb = sandbox();
  writeFileSync(sb.transcript, assistant(130_000));
  assert.ok(run(sb, event(sb)));
  appendFileSync(sb.transcript, assistant(100_000));   // small dip: still disarmed
  assert.equal(run(sb, event(sb)), null);
  appendFileSync(sb.transcript, assistant(125_000));
  assert.equal(run(sb, event(sb)), null);
  appendFileSync(sb.transcript, assistant(20_000));    // after /compact: re-arm
  assert.equal(run(sb, event(sb)), null);
  appendFileSync(sb.transcript, assistant(121_000));
  assert.ok(run(sb, event(sb)));
});

test("subagent events are ignored and do not use up the checkpoint", () => {
  const sb = sandbox();
  writeFileSync(sb.transcript, assistant(130_000));
  assert.equal(run(sb, event(sb, "PostToolUse", { agent_id: "a1", agent_type: "Explore" })), null);
  assert.ok(run(sb, event(sb)));
});

test("sidechain (subagent) messages in the transcript are skipped", () => {
  const sb = sandbox();
  writeFileSync(sb.transcript, assistant(30_000) + assistant(500_000, { isSidechain: true }));
  assert.equal(lastUsage(sb.transcript).tokens, 30_000);
});

test("zero usage after /compact means unknown, not a fall-back to older messages", () => {
  const sb = sandbox();
  const zero = JSON.stringify({ type: "assistant", message: { model: "<synthetic>",
    usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }) + "\n";
  writeFileSync(sb.transcript, assistant(300_000) + zero);
  assert.equal(lastUsage(sb.transcript), null);
});

test("missing, empty, or corrupt transcripts: silent", () => {
  const sb = sandbox();
  assert.equal(run(sb, event(sb)), null);                         // missing
  writeFileSync(sb.transcript, "");
  assert.equal(run(sb, event(sb)), null);                         // empty
  writeFileSync(sb.transcript, "{not json\n\u0000\u0001garbage\n{\"type\":\"user\"}\n");
  assert.equal(run(sb, event(sb)), null);                         // corrupt
});

test("threshold_tokens from userConfig", () => {
  const sb = sandbox();
  writeFileSync(sb.transcript, assistant(60_000));
  assert.ok(run(sb, event(sb), { CLAUDE_PLUGIN_OPTION_THRESHOLD_TOKENS: "50000" }));
});

test("threshold_percent uses the detected window", () => {
  const sb = sandbox();
  writeFileSync(sb.transcript, assistant(90_000));
  // 20% of 400k = 80k -> fires
  assert.ok(run(sb, event(sb), { CLAUDE_PLUGIN_OPTION_THRESHOLD_PERCENT: "20" }));
  const sb2 = sandbox();
  writeFileSync(sb2.transcript, assistant(90_000));
  // 20% of a 1M auto-compact window = 200k -> silent
  assert.equal(run(sb2, event(sb2), { CLAUDE_PLUGIN_OPTION_THRESHOLD_PERCENT: "20",
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1000000" }), null);
});

test("bad config values fall back to defaults", () => {
  const cfg = readConfig({ CLAUDE_PLUGIN_OPTION_THRESHOLD_TOKENS: "abc", CLAUDE_PLUGIN_OPTION_THRESHOLD_PERCENT: "-5",
    CLAUDE_PLUGIN_OPTION_HANDOFF_PATH: "  " });
  assert.deepEqual(cfg, { thresholdTokens: 120_000, thresholdPercent: 0, handoffPath: "" });
});

test("window detection: env > settings > 200K switches > 400K", () => {
  const sb = sandbox();
  const env = envFor(sb);
  assert.equal(compactWindow("claude-opus-5-5", env), 400_000);
  assert.equal(compactWindow("claude-sonnet-4-6", env), 200_000);
  assert.equal(compactWindow("claude-opus-5-5", { ...env, CLAUDE_CODE_DISABLE_1M_CONTEXT: "1" }), 200_000);
  mkdirSync(join(sb.project, ".claude"));
  writeFileSync(join(sb.project, ".claude", "settings.json"), JSON.stringify({ autoCompactWindow: 180_000 }));
  assert.equal(compactWindow("claude-opus-5-5", env), 180_000);
  writeFileSync(join(sb.project, ".claude", "settings.local.json"),
    JSON.stringify({ modelSettings: { "claude-opus-5-5": { autoCompactWindow: 250_000 } } }));
  assert.equal(compactWindow("claude-opus-5-5", env), 250_000);
  // "auto" (a valid setting value) is not a number: fall through to the default
  writeFileSync(join(sb.project, ".claude", "settings.local.json"),
    JSON.stringify({ modelSettings: { "claude-opus-5-5": { autoCompactWindow: "auto" } } }));
  assert.equal(compactWindow("claude-opus-5-5", env), 180_000);
  writeFileSync(join(sb.project, ".claude", "settings.local.json"),
    JSON.stringify({ modelSettings: { "claude-opus-5-5": { autoCompactWindow: 250_000 } } }));
  assert.equal(compactWindow("claude-opus-5-5", { ...env, CLAUDE_CODE_AUTO_COMPACT_WINDOW: "300000" }), 300_000);
  // capped at the model's window
  assert.equal(compactWindow("claude-sonnet-4-6", { ...env, CLAUDE_CODE_AUTO_COMPACT_WINDOW: "900000" }), 200_000);
});

test("legacy 200K model detection", () => {
  for (const m of ["claude-sonnet-4-6", "claude-opus-4-6", "claude-sonnet-4-5-20250929", "claude-opus-4-1-20250805",
    "claude-sonnet-4-20250514", "claude-haiku-4-5", "claude-3-7-sonnet-20250219"]) assert.ok(isLegacy200k(m), m);
  for (const m of ["claude-opus-4-7", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2",
    "claude-opus-4-6[1m]", "", undefined]) assert.ok(!isLegacy200k(m), String(m));
});

const HANDOFF = "# Handoff\n\n## Status\nold table\n\n## Current task\n- **Goal:** ship v2\n- **Next steps:** run tests\n"
  + "### Details\nsub-heading stays\n\n## Blockers\nnot included\n";

test("SessionStart after /clear: pointer only, and only if the handoff exists", () => {
  const sb = sandbox();
  assert.equal(run(sb, event(sb, "SessionStart", { source: "clear" })), null);
  writeFileSync(join(sb.project, "HANDOFF.md"), HANDOFF);
  const clear = run(sb, event(sb, "SessionStart", { source: "clear" })).hookSpecificOutput.additionalContext;
  assert.match(clear, /after \/clear.*HANDOFF\.md/);
  assert.doesNotMatch(clear, /ship v2/);                       // new topics should not pay for the section
  assert.equal(run(sb, event(sb, "SessionStart", { source: "startup" })), null);
});

test("SessionStart after /compact: injects the 'Current task' section", () => {
  const sb = sandbox();
  writeFileSync(join(sb.project, "HANDOFF.md"), HANDOFF);
  const ctx = run(sb, event(sb, "SessionStart", { source: "compact" })).hookSpecificOutput.additionalContext;
  assert.match(ctx, /compacted/);
  assert.match(ctx, /ship v2/);
  assert.match(ctx, /sub-heading stays/);
  assert.doesNotMatch(ctx, /old table|not included/);
  writeFileSync(join(sb.project, "HANDOFF.md"), "# Handoff\nno sections here\n");   // no section: pointer
  const ptr = run(sb, event(sb, "SessionStart", { source: "compact" })).hookSpecificOutput.additionalContext;
  assert.match(ptr, /read it before continuing/);
});

test("currentTaskSection truncates long sections and matches headings loosely", () => {
  const out = currentTaskSection("## Current task\n" + "x".repeat(10_000), 100);
  assert.ok(out.length < 200);
  assert.match(out, /truncated/);
  assert.equal(currentTaskSection("## current TASK (2026-12-11)\nok").split("\n")[1], "ok");
  assert.equal(currentTaskSection("# Handoff\nnothing"), null);
});

test("PreCompact prints plain-text compaction instructions", () => {
  const sb = sandbox();
  const plain = run(sb, event(sb, "PreCompact", { trigger: "auto" }));
  assert.equal(typeof plain, "string");
  assert.match(plain, /decisions taken/);
  assert.doesNotMatch(plain, /HANDOFF/);
  writeFileSync(join(sb.project, "HANDOFF.md"), HANDOFF);
  assert.match(run(sb, event(sb, "PreCompact", { trigger: "manual" })), /HANDOFF\.md holds the last/);
});

test("PostToolBatch measures the context like the other events", () => {
  const sb = sandbox();
  writeFileSync(sb.transcript, assistant(130_000));
  const out = run(sb, event(sb, "PostToolBatch", { tool_calls: [] }));
  assert.equal(out.hookSpecificOutput.hookEventName, "PostToolBatch");
});

test("custom handoff_path is used in messages and existence checks", () => {
  const sb = sandbox();
  mkdirSync(join(sb.project, "docs"));
  writeFileSync(join(sb.project, "docs", "STATE.md"), "x");
  const env = { CLAUDE_PLUGIN_OPTION_HANDOFF_PATH: "docs/STATE.md" };
  assert.match(run(sb, event(sb, "SessionStart", { source: "clear" }), env).hookSpecificOutput.additionalContext,
    /docs\/STATE\.md/);
  writeFileSync(sb.transcript, assistant(130_000));
  assert.match(run(sb, event(sb), env).hookSpecificOutput.additionalContext, /docs\/STATE\.md/);
});

test("state files older than 7 days are pruned", () => {
  const sb = sandbox();
  mkdirSync(sb.data);
  const old = join(sb.data, "old-session.json");
  writeFileSync(old, "{}");
  const t = (Date.now() - 8 * 24 * 3600 * 1000) / 1000;
  utimesSync(old, t, t);
  writeFileSync(sb.transcript, assistant(10_000));
  run(sb, event(sb));
  assert.deepEqual(readdirSync(sb.data).sort(), ["config.json", "s1.json"]);
});

test("end to end: the script reads stdin, prints JSON, survives bad input, ignores unsubstituted ${...}", () => {
  const sb = sandbox();
  writeFileSync(sb.transcript, assistant(130_000));
  const exec = (input, args = ["--data", sb.data]) => spawnSync(process.execPath, [SCRIPT, ...args],
    { input, env: { ...process.env, ...envFor(sb) }, encoding: "utf8" });
  const ok = exec(JSON.stringify(event(sb)));
  assert.equal(ok.status, 0);
  assert.ok(JSON.parse(ok.stdout).hookSpecificOutput);
  const pre = exec(JSON.stringify(event(sb, "PreCompact", { trigger: "auto" })));
  assert.match(pre.stdout, /^When summarizing/);              // raw text, not JSON
  const bad = exec("not json");
  assert.equal(bad.status, 0);
  assert.equal(bad.stdout, "");
  // The fallback dir is the shared OS temp dir: use a fresh session id so earlier runs don't interfere.
  const literal = exec(JSON.stringify(event(sb, "UserPromptSubmit", { session_id: `e2e-${process.pid}-${Date.now()}` })),
    ["--data", "${CLAUDE_PLUGIN_DATA}"]);
  assert.equal(literal.status, 0);
  assert.ok(JSON.parse(literal.stdout).hookSpecificOutput);   // fell back to the temp dir
});

test("state and config.json carry the effective threshold and handoff path for the status line", async () => {
  const { readFileSync } = await import("node:fs");
  const sb = sandbox();
  writeFileSync(sb.transcript, assistant(50_000));
  run(sb, event(sb), { CLAUDE_PLUGIN_OPTION_THRESHOLD_TOKENS: "80000", CLAUDE_PLUGIN_OPTION_HANDOFF_PATH: "notes/H.md" });
  const state = JSON.parse(readFileSync(join(sb.data, "s1.json"), "utf8"));
  assert.equal(state.threshold, 80_000);
  assert.equal(state.handoff, join(sb.project, "notes", "H.md"));
  const config = JSON.parse(readFileSync(join(sb.data, "config.json"), "utf8"));
  assert.deepEqual(config, { threshold: 80_000, window: state.window, handoff: state.handoff });
  // percent mode is resolved to tokens: 10% of the 400k auto window
  run(sb, event(sb, "UserPromptSubmit", { session_id: "s2" }), { CLAUDE_PLUGIN_OPTION_THRESHOLD_PERCENT: "10" });
  assert.equal(JSON.parse(readFileSync(join(sb.data, "s2.json"), "utf8")).threshold, 40_000);
});

test("threshold picker: 120k / 150000 / 30% parse; bad values are rejected", () => {
  assert.deepEqual(parseThreshold("120k"), { tokens: 120_000, percent: 0 });
  assert.deepEqual(parseThreshold(" 150000 "), { tokens: 150_000, percent: 0 });
  assert.deepEqual(parseThreshold("1.5K"), null);              // 1,500 tokens: below the 10k minimum
  assert.deepEqual(parseThreshold("30%"), { tokens: 0, percent: 30 });
  for (const bad of ["", "abc", "0%", "99%", "5k", "2000k", "-10k", undefined]) assert.equal(parseThreshold(bad), null, String(bad));
});

test("threshold option wins over the 0.3.0 options; invalid falls back to them", () => {
  const legacy = { CLAUDE_PLUGIN_OPTION_THRESHOLD_TOKENS: "90000", CLAUDE_PLUGIN_OPTION_THRESHOLD_PERCENT: "0" };
  assert.equal(readConfig({ ...legacy, CLAUDE_PLUGIN_OPTION_THRESHOLD: "200k" }).thresholdTokens, 200_000);
  const pct = readConfig({ ...legacy, CLAUDE_PLUGIN_OPTION_THRESHOLD: "40%" });
  assert.deepEqual([pct.thresholdPercent, pct.thresholdTokens], [40, 120_000]);
  assert.equal(readConfig({ ...legacy, CLAUDE_PLUGIN_OPTION_THRESHOLD: "lots" }).thresholdTokens, 90_000);
  assert.equal(readConfig({}).thresholdTokens, 120_000);
  // end to end: 80k picked -> fires at 85k
  const sb = sandbox();
  writeFileSync(sb.transcript, assistant(85_000));
  assert.ok(run(sb, event(sb), { CLAUDE_PLUGIN_OPTION_THRESHOLD: "80k" }));
});
