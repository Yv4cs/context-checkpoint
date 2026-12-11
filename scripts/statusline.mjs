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
 *   session_id, workspace.project_dir, cwd   to find the hook's state and the handoff file
 *
 * Output: two lines, for example
 *   ctx 87k / 120k · 22% of auto-compact
 *   handoff auto-update at 120k · 33k (28%) left · HANDOFF.md saved 14:02
 * Line 1 is green below 60% of the threshold (the hook's re-arm level), yellow up to the threshold, red past it.
 * Line 2 follows the checkpoint: how much is left before Claude updates the handoff, then
 * "Claude is updating HANDOFF.md…" once the hook has fired, then "HANDOFF.md updated 14:35 · /clear is safe".
 *
 * Settings: the plugin's hook (>= 0.3.1) writes its effective threshold and handoff path to
 * <data>/<session_id>.json (and <data>/config.json for a session it has not seen yet); those win, so changing
 * the plugin options is enough. The flags below are only the fallback when no hook state exists.
 *   --threshold <tokens>   checkpoint threshold, default 120000 (fallback for the plugin option threshold, e.g. 120k)
 *   --percent <n>          compare against n% of the auto-compact window instead (fallback for a threshold like 30%)
 *   --handoff <path>       handoff file or folder (ending in /), relative to the project (plugin option
 *                          handoff_path). Default: .checkpoint/STATE.md, or HANDOFF.md if the project has only that
 *   --data <dir>           the hook's state folder, default ~/.claude/plugins/data/context-checkpoint-context-checkpoint
 *   --no-handoff           show line 1 only
 *   --no-color             plain text (also when the NO_COLOR env var is set)
 *
 * Never fails loudly: bad input prints nothing and exits 0.
 */
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_THRESHOLD = 120_000;
const REARM_RATIO = 0.6; // same as the hook: below this share of the threshold the checkpoint re-arms
const COLORS = { green: "\x1b[32m", yellow: "\x1b[33m", red: "\x1b[31m", dim: "\x1b[2m", reset: "\x1b[0m" };

export function parseArgs(argv = process.argv.slice(2), env = process.env) {
  const configDir = env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const opts = { threshold: DEFAULT_THRESHOLD, percent: 0, color: !env.NO_COLOR, handoff: "",
    data: join(configDir, "plugins", "data", "context-checkpoint-context-checkpoint"), showHandoff: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--no-color") opts.color = false;
    else if (a === "--no-handoff") opts.showHandoff = false;
    else if (a === "--handoff" || a === "--data") {
      const v = argv[++i];
      if (v) opts[a.slice(2)] = v;
    }
    else if (a === "--threshold" || a === "--percent") {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) opts[a.slice(2)] = n;
    }
  }
  opts.percent = Math.min(opts.percent, 95);
  return opts;
}

/** Settings written by the hook: the session's state, else the last config it saw. */
export function hookSettings(data, opts, io = realIO) {
  const id = safeSessionId(data?.session_id);
  const state = id ? io.state(join(opts.data, `${id}.json`)) : null;
  const config = io.state(join(opts.data, "config.json"));
  return { state, shared: state?.threshold ? state : config };
}

/** Options with the hook's threshold and handoff path applied (they override the flags). */
export function withHookSettings(opts, shared) {
  const t = Number(shared?.threshold);
  if (!Number.isFinite(t) || t <= 0) return opts;
  const out = { ...opts, threshold: t, percent: 0 };
  if (typeof shared.handoff === "string" && shared.handoff) out.handoff = shared.handoff;
  return out;
}

function safeSessionId(id) {
  return String(id || "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 100);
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

/**
 * Line 2: the handoff state. `io` is injectable for tests: { now, mtime(path) -> ms|null, state(path) -> obj|null }.
 * Returns "" when the project folder is unknown.
 */
export function formatHandoffLine(data, opts = parseArgs([], {}), io = realIO, state = undefined) {
  if (!data || typeof data !== "object") return "";
  const project = data.workspace?.project_dir || data.cwd;
  if (!project) return "";
  const paint = (color, text) => (opts.color ? `${COLORS[color]}${text}${COLORS.reset}` : text);
  const path = handoffFile(project, opts.handoff, io);
  const name = displayName(project, path);
  const mtime = io.mtime(path);
  if (state === undefined) state = hookSettings(data, opts, io).state;
  const at = (ms) => clock(ms, io.now);

  // The hook fired for this session (armed:false): Claude was told to update the handoff.
  if (state && state.armed === false) {
    const firedAt = Number(state.firedAt);
    if (!Number.isFinite(firedAt) || firedAt <= 0) {
      // State written by a hook older than 0.3.1 (no firedAt): only the file time is known.
      return paint("yellow", `checkpoint sent · ${mtime ? `${name} saved ${at(mtime)}` : `no ${name} yet`}`);
    }
    if (mtime && mtime >= firedAt) return paint("green", `${name} updated ${at(mtime)} · /clear is safe`);
    return paint("yellow", `Claude is updating ${name} for the current task…`);
  }

  const saved = mtime ? `${name} saved ${at(mtime)}` : `no ${name} yet`;
  const left = remaining(data, opts);
  if (left === null) return paint("dim", saved);
  if (left.ratio <= 0) return `${paint("red", "handoff auto-update due")} · ${paint("dim", saved)}`;
  return `${paint("dim", `handoff auto-update at ${left.target} · `)}${paint(colorFor(1 - left.ratio), left.text)}`
    + paint("dim", ` · ${saved}`);
}

/** The file Claude reads at resume, with the same rules as the hook (scripts/checkpoint.mjs resolveHandoff). */
function handoffFile(project, handoff, io) {
  const abs = (p) => (isAbsolute(p) ? p : join(project, p));
  let p = handoff;
  if (!p) p = io.mtime(abs(".checkpoint")) === null && io.mtime(abs("HANDOFF.md")) !== null ? "HANDOFF.md" : ".checkpoint/";
  if (/[\\/]$/.test(p) || io.isDir(abs(p))) return join(abs(p), "STATE.md");
  return abs(p);
}

/** Path relative to the project when inside it ("./.checkpoint/STATE.md" -> ".checkpoint/STATE.md"). */
function displayName(project, path) {
  const norm = (x) => String(x).replace(/\\/g, "/");
  const base = norm(project).replace(/\/+$/, "");
  const p = norm(path);
  return p.toLowerCase().startsWith(`${base.toLowerCase()}/`) ? p.slice(base.length + 1) : p.split("/").pop();
}

/** What is left before the checkpoint fires: { ratio (share of the threshold left), text, target } or null. */
function remaining(data, opts) {
  const tokens = contextTokens(data);
  if (tokens === null) return null;
  if (opts.percent > 0) {
    const pct = data.context_window?.used_percentage;
    if (typeof pct !== "number" || !Number.isFinite(pct)) return null;
    const ratio = 1 - pct / opts.percent;
    return { ratio, target: `${opts.percent}% of auto-compact`, text: `${Math.max(0, Math.round(100 * ratio))}% left` };
  }
  const ratio = 1 - tokens / opts.threshold;
  return { ratio, target: fmtTokens(opts.threshold),
    text: `${fmtTokens(Math.max(0, opts.threshold - tokens))} (${Math.max(0, Math.round(100 * ratio))}%) left` };
}

/** "14:02" today, "12-10 14:02" on another day (local time). */
function clock(ms, now = Date.now()) {
  const d = new Date(ms), n = new Date(now);
  const p = (x) => String(x).padStart(2, "0");
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  return d.toDateString() === n.toDateString() ? hm : `${p(d.getMonth() + 1)}-${p(d.getDate())} ${hm}`;
}

const realIO = {
  get now() { return Date.now(); },
  mtime(path) {
    try { return statSync(path).mtimeMs; } catch { return null; }
  },
  isDir(path) {
    try { return statSync(path).isDirectory(); } catch { return false; }
  },
  state(path) {
    try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
  },
};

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
    const data = JSON.parse(text);
    const flags = parseArgs();
    const { state, shared } = hookSettings(data, flags);
    const opts = withHookSettings(flags, shared);
    const lines = [formatLine(data, opts)];
    if (opts.showHandoff) lines.push(formatHandoffLine(data, opts, realIO, state));
    const out = lines.filter(Boolean).join("\n");
    if (out) process.stdout.write(out + "\n");
  } catch {
    // Unknown input: show nothing rather than an error in the status bar.
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
