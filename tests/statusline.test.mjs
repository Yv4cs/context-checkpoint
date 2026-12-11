// Run: node --test
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { contextTokens, fmtTokens, formatLine, parseArgs } from "../scripts/statusline.mjs";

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
  const ok = spawnSync(process.execPath, [SCRIPT, "--no-color"], { input: JSON.stringify(input(50_000, 13)) });
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout.toString(), "ctx 50k / 120k · 13% of auto-compact\n");
  const bad = spawnSync(process.execPath, [SCRIPT], { input: "not json" });
  assert.equal(bad.status, 0);
  assert.equal(bad.stdout.toString(), "");
  assert.equal(bad.stderr.toString(), "");
});
