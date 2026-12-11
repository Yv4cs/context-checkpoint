#!/usr/bin/env node
/**
 * Optional status line for context-checkpoint. Node >= 18, zero dependencies.
 *
 * Not installed by the plugin: plugins cannot set `statusLine`, and the plugin's install path changes on
 * every update. Copy this file to a stable path and point `statusLine.command` at it (see README).
 *
 * Input: the JSON that Claude Code pipes to a status line command on stdin. Uses only documented fields:
 *   context_window.total_input_tokens  tokens in the context (input + cache read + cache creation)
 *   context_window.current_usage       fallback when total_input_tokens is missing
 *   context_window.used_percentage     percent of the auto-compact window (Claude Code >= 2.1.336)
 *
 * Output: one line, for example
 *   ctx 87k / 120k · 22% of auto-compact
 * Green below 60% of the threshold (the hook's re-arm level), yellow up to the threshold, red past it.
 *
 * Options (match them to the plugin's own settings):
 *   --threshold <tokens>   checkpoint threshold, default 120000 (plugin option threshold_tokens)
 *   --percent <n>          compare against n% of the auto-compact window instead (plugin option threshold_percent)
 *   --no-color             plain text (also when the NO_COLOR env var is set)
 *
 * Never fails loudly: bad input prints nothing and exits 0.
 */
import { pathToFileURL } from "node:url";

const DEFAULT_THRESHOLD = 120_000;
const REARM_RATIO = 0.6; // same as the hook: below this share of the threshold the checkpoint re-arms
const COLORS = { green: "\x1b[32m", yellow: "\x1b[33m", red: "\x1b[31m", dim: "\x1b[2m", reset: "\x1b[0m" };

export function parseArgs(argv = process.argv.slice(2), env = process.env) {
  const opts = { threshold: DEFAULT_THRESHOLD, percent: 0, color: !env.NO_COLOR };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--no-color") opts.color = false;
    else if (a === "--threshold" || a === "--percent") {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) opts[a.slice(2)] = n;
    }
  }
  opts.percent = Math.min(opts.percent, 95);
  return opts;
}

/** Tokens in the context, or null when unknown (before the first response, right after /compact). */
export function contextTokens(data) {
  const cw = data?.context_window;
  if (!cw) return null;
  const total = Number(cw.total_input_tokens);
  if (Number.isFinite(total) && total > 0) return total;
  const u = cw.current_usage;
  if (u && typeof u === "object") {
    const sum = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]
      .reduce((s, k) => s + (Number(u[k]) || 0), 0);
    if (sum > 0) return sum;
  }
  return null;
}

export function fmtTokens(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(Math.round(n));
}

/** Builds the status line text. Returns "" when there is nothing useful to show. */
export function formatLine(data, opts = parseArgs([], {})) {
  if (!data || typeof data !== "object") return "";
  const tokens = contextTokens(data);
  const pctRaw = data.context_window?.used_percentage;
  const pct = typeof pctRaw === "number" && Number.isFinite(pctRaw) ? pctRaw : null;
  const paint = (color, text) => (opts.color ? `${COLORS[color]}${text}${COLORS.reset}` : text);

  if (tokens === null) return paint("dim", "ctx –");

  // Percent mode: the threshold is a share of the auto-compact window, so it needs used_percentage.
  if (opts.percent > 0) {
    if (pct === null) return `ctx ${fmtTokens(tokens)}`;
    const color = colorFor(pct / opts.percent);
    let line = paint(color, `ctx ${fmtTokens(tokens)} · ${Math.round(pct)}% / ${opts.percent}% of auto-compact`);
    if (pct >= opts.percent) line += paint(color, " · checkpoint due");
    return line;
  }

  const ratio = tokens / opts.threshold;
  const color = colorFor(ratio);
  let line = paint(color, `ctx ${fmtTokens(tokens)} / ${fmtTokens(opts.threshold)}`);
  if (ratio >= 1) line += paint(color, " · checkpoint due");
  if (pct !== null) line += ` · ${Math.round(pct)}% of auto-compact`;
  return line;
}

function colorFor(ratio) {
  return ratio >= 1 ? "red" : ratio >= REARM_RATIO ? "yellow" : "green";
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  try {
    const text = await readStdin();
    const line = formatLine(JSON.parse(text), parseArgs());
    if (line) process.stdout.write(line + "\n");
  } catch {
    // Unknown input: show nothing rather than an error in the status bar.
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
