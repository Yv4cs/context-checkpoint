// Run: node --test
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { contextTokens, fmtTokens, formatHandoffLine, formatLine, hookSettings, parseArgs, withHookSettings } from "../scripts/statusline.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "statusline.mjs");
const plain = (extra = []) => parseArgs(["--no-color", ...extra], {});

function input(total, pct = 22, extra = {}) {
  return { model: { id: "claude-opus-5-5" },
    context_window: { total_input_tokens: total, context_window_size: 1_000_000, used_percentage: pct, ...extra } };
}

test("below the re-arm level: tokens, threshold, auto-compact percent", () => {
  assert.equal(formatLine(input(50_000, 13), plain()), "ctx 50k / 120k · 13% of auto-compact");
});

test("past the threshold: says the checkpoint is due", () => {
  assert.equal(formatLine(input(131_000, 33), plain()), "ctx 131k / 120k · checkpoint due · 33% of auto-compact");
});

test("colors: green, yellow from 60% of the threshold, red past it", () => {
  const color = parseArgs([], {});
  assert.match(formatLine(input(50_000), color), /^\x1b\[32m/);
  assert.match(formatLine(input(72_000), color), /^\x1b\[33m/);
  assert.match(formatLine(input(120_000), color), /^\x1b\[31m/);
});

test("NO_COLOR and --no-color give plain text", () => {
  assert.equal(parseArgs([], { NO_COLOR: "1" }).color, false);
  assert.doesNotMatch(formatLine(input(131_000), plain()), /\x1b/);
});

test("--threshold changes the target", () => {
  assert.equal(formatLine(input(131_000, 33), plain(["--threshold", "150000"])), "ctx 131k / 150k · 33% of auto-compact");
});

test("--percent compares the auto-compact percent instead", () => {
  assert.equal(formatLine(input(80_000, 20), plain(["--percent", "30"])), "ctx 80k · 20% / 30% of auto-compact");
  assert.equal(formatLine(input(130_000, 32), plain(["--percent", "30"])),
    "ctx 130k · 32% / 30% of auto-compact · checkpoint due");
  // used_percentage missing (older Claude Code or early in a session): tokens only
  assert.equal(formatLine(input(80_000, null), plain(["--percent", "30"])), "ctx 80k");
});

test("bad option values keep the defaults", () => {
  const o = parseArgs(["--threshold", "abc", "--percent", "-5"], {});
  assert.equal(o.threshold, 120_000);
  assert.equal(o.percent, 0);
});

test("unknown size (before the first response, after /compact) shows a dash", () => {
  assert.equal(formatLine(input(0, null, { current_usage: null }), plain()), "ctx –");
  const zeros = { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 };
  assert.equal(formatLine(input(0, 0, { current_usage: zeros }), plain()), "ctx –");
  assert.equal(formatLine({}, plain()), "ctx –");
});

test("falls back to current_usage when total_input_tokens is missing", () => {
  const data = { context_window: { current_usage: { input_tokens: 10, cache_read_input_tokens: 89_990,
    cache_creation_input_tokens: 0 } } };
  assert.equal(contextTokens(data), 90_000);
  assert.equal(formatLine(data, plain()), "ctx 90k / 120k");
});

test("token formatting", () => {
  assert.equal(fmtTokens(950), "950");
  assert.equal(fmtTokens(87_432), "87k");
  assert.equal(fmtTokens(1_000_000), "1.0M");
});

test("CLI: reads stdin, prints one line; bad input prints nothing and exits 0", () => {
  const ok = spawnSync(process.execPath, [SCRIPT, "--no-color", "--no-handoff"], { input: JSON.stringify(input(50_000, 13)) });
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout.toString(), "ctx 50k / 120k · 13% of auto-compact\n");
  const bad = spawnSync(process.execPath, [SCRIPT], { input: "not json" });
  assert.equal(bad.status, 0);
  assert.equal(bad.stdout.toString(), "");
  assert.equal(bad.stderr.toString(), "");
});

// ---------- line 2: handoff state ----------

const NOW = new Date(2026, 11, 11, 15, 0).getTime();
const T1402 = new Date(2026, 11, 11, 14, 2).getTime();
function io({ mtime = T1402, state = null } = {}) {
  // Single-file project by default (the existing tests): HANDOFF.md exists, no .checkpoint/ folder.
  return { now: NOW, mtime: (p) => (/\.checkpoint$/.test(p) ? null : mtime), state: () => state, isDir: () => false };
}
function hInput(total, pct = 7) {
  return { ...input(total, pct), session_id: "s1", workspace: { project_dir: "/proj" } };
}
const hopts = (extra = []) => plain(["--data", "/data", ...extra]);

test("handoff: below the threshold shows what is left and when the file was saved", () => {
  assert.equal(formatHandoffLine(hInput(27_000), hopts(), io()),
    "handoff auto-update at 120k · 93k (78%) left · HANDOFF.md saved 14:02");
  assert.equal(formatHandoffLine(hInput(27_000), hopts(), io({ mtime: null })),
    "handoff auto-update at 120k · 93k (78%) left · no .checkpoint/STATE.md yet");   // new project: folder
});

test("handoff: another day shows the date", () => {
  const yesterday = new Date(2026, 11, 10, 9, 5).getTime();
  assert.match(formatHandoffLine(hInput(27_000), hopts(), io({ mtime: yesterday })), /saved 12-10 09:05$/);
});

test("handoff: past the threshold before the hook runs says it is due", () => {
  assert.equal(formatHandoffLine(hInput(125_000), hopts(), io()), "handoff auto-update due · HANDOFF.md saved 14:02");
});

test("handoff: fired, file older than the checkpoint -> Claude is updating it", () => {
  const state = { armed: false, firedAt: T1402 + 60_000 };
  assert.equal(formatHandoffLine(hInput(125_000), hopts(), io({ state })),
    "Claude is updating HANDOFF.md for the current task…");
});

test("handoff: fired, file written after the checkpoint -> /clear is safe", () => {
  const state = { armed: false, firedAt: T1402 - 60_000 };
  assert.equal(formatHandoffLine(hInput(125_000), hopts(), io({ state })), "HANDOFF.md updated 14:02 · /clear is safe");
});

test("handoff: state from a hook older than 0.3.1 (no firedAt)", () => {
  assert.equal(formatHandoffLine(hInput(125_000), hopts(), io({ state: { armed: false } })),
    "checkpoint sent · HANDOFF.md saved 14:02");
});

test("handoff: --percent mode and a custom --handoff path", () => {
  assert.equal(formatHandoffLine(hInput(80_000, 20), hopts(["--percent", "30", "--handoff", "docs/NOTES.md"]), io()),
    "handoff auto-update at 30% of auto-compact · 33% left · docs/NOTES.md saved 14:02");
});

test("handoff: unknown size shows only the file time; no project shows nothing", () => {
  assert.equal(formatHandoffLine({ ...hInput(0, null), context_window: {} }, hopts(), io()), "HANDOFF.md saved 14:02");
  assert.equal(formatHandoffLine(input(27_000), hopts(), io()), "");
});

test("handoff: reads the state file named after the session id", () => {
  const asked = [];
  formatHandoffLine({ ...hInput(27_000), session_id: "a/b" }, hopts(), { ...io(), state: (p) => { asked.push(p); return null; } });
  assert.match(asked[0].replace(/\\/g, "/"), /\/data\/a_b\.json$/);
});

test("CLI: prints the handoff line by default, --no-handoff drops it", () => {
  const data = JSON.stringify({ ...hInput(27_000), workspace: { project_dir: process.cwd() } });
  const two = spawnSync(process.execPath, [SCRIPT, "--no-color", "--data", "/nonexistent"], { input: data });
  assert.equal(two.stdout.toString().trim().split("\n").length, 2);
  const one = spawnSync(process.execPath, [SCRIPT, "--no-color", "--no-handoff"], { input: data });
  assert.equal(one.stdout.toString().trim().split("\n").length, 1);
});

test("hook settings override the flags: the user's threshold drives both lines", () => {
  const opts = withHookSettings(hopts(["--threshold", "150000"]), { threshold: 80_000, handoff: "/proj/notes/H.md" });
  assert.equal(formatLine(hInput(60_000, 15), opts), "ctx 60k / 80k · 15% of auto-compact");
  assert.equal(formatHandoffLine(hInput(60_000, 15), opts, io(), null),
    "handoff auto-update at 80k · 20k (25%) left · notes/H.md saved 14:02");
  // percent flag is dropped: the hook already turned the percent into tokens
  assert.equal(withHookSettings(hopts(["--percent", "30"]), { threshold: 40_000 }).percent, 0);
  // no hook settings: flags stay
  assert.equal(withHookSettings(hopts(["--threshold", "150000"]), null).threshold, 150_000);
});

test("hook settings: the session state first, then config.json from the last session", () => {
  const files = { "/data/s1.json": { armed: true, threshold: 90_000 }, "/data/config.json": { threshold: 70_000 } };
  const fake = { ...io(), state: (p) => files[p.replace(/\\/g, "/")] ?? null };
  assert.equal(hookSettings(hInput(1), hopts(), fake).shared.threshold, 90_000);
  delete files["/data/s1.json"];
  const r = hookSettings(hInput(1), hopts(), fake);
  assert.equal(r.state, null);
  assert.equal(r.shared.threshold, 70_000);
});

test("handoff: folder layout shows .checkpoint/STATE.md", () => {
  const folderIO = { ...io(), mtime: () => T1402, isDir: (p) => /\.checkpoint$/.test(p) };
  assert.equal(formatHandoffLine(hInput(27_000), hopts(), folderIO),
    "handoff auto-update at 120k · 93k (78%) left · .checkpoint/STATE.md saved 14:02");
  assert.equal(formatHandoffLine(hInput(27_000), hopts(["--handoff", "notes/"]), folderIO),
    "handoff auto-update at 120k · 93k (78%) left · notes/STATE.md saved 14:02");
});
