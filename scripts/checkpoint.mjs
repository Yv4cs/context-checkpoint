#!/usr/bin/env node
/**
 * context-checkpoint hook. Node >= 18, zero dependencies.
 *
 * Events (see hooks/hooks.json):
 *   UserPromptSubmit, PostToolBatch -> measure the context; once past the threshold, tell Claude to run
 *                                      the `context-checkpoint:checkpoint` skill and show the user a notice.
 *                                      (PostToolUse is also accepted, for older setups.)
 *   UserPromptSubmit with a typed `/context-checkpoint:audit ...` -> runs the audit locally and blocks the
 *                                      prompt; the result is shown to the user only (see audit.mjs).
 *   PreCompact                      -> plain-text instructions that steer the compaction summary.
 *   SessionStart (compact | clear)  -> if a handoff file exists: after compact, inject its 'Current task'
 *                                      section; after clear, only point to the file.
 *
 * How the context is measured: the usage of the last main-thread assistant message in the session
 * transcript (input + cache read + cache creation tokens). Hooks receive no context-size field, and the
 * transcript JSONL format is undocumented, so any parse problem means "unknown" and the hook stays silent.
 *
 * The checkpoint fires once, then re-arms only after the context drops below 60% of the threshold
 * (after /compact or /clear), so it can fire again in the next long stretch.
 *
 * Never blocks a session: every error exits 0 with no output.
 */
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync,
  unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promptCommand } from "./audit.mjs";
import { ICON, bar, makeStyle } from "./style.mjs";

export const SKILL = "context-checkpoint:checkpoint";
const DEFAULTS = { threshold_tokens: 120_000, threshold_percent: 0, handoff_path: "HANDOFF.md" };
const REARM_RATIO = 0.6;           // re-arm below 60% of the threshold: a real drop, not small swings
const TAIL_BYTES = 3_000_000;      // the last messages are enough; transcripts grow to many MB
const STATE_TTL_MS = 7 * 24 * 3600 * 1000;
const WINDOW_AUTO = 400_000;       // `auto` compaction on 1M-window models (model-config docs)
const WINDOW_200K = 200_000;
const SECTION_MAX_CHARS = 4_000;   // well under the 10,000-char additionalContext cap

// ---------- configuration ----------

/** userConfig values arrive as CLAUDE_PLUGIN_OPTION_<KEY>. */
export function readConfig(env = process.env) {
  const get = (key) => env[`CLAUDE_PLUGIN_OPTION_${key.toUpperCase()}`] ?? env[`CLAUDE_PLUGIN_OPTION_${key}`];
  const num = (key) => {
    const n = Number(get(key));
    return get(key) !== undefined && get(key) !== "" && Number.isFinite(n) && n >= 0 ? n : DEFAULTS[key];
  };
  const path = (get("handoff_path") ?? "").trim();
  return {
    thresholdTokens: num("threshold_tokens") || DEFAULTS.threshold_tokens,
    thresholdPercent: Math.min(num("threshold_percent"), 95),
    handoffPath: path || DEFAULTS.handoff_path,
  };
}

/** A path argument is usable only if Claude Code substituted it (no leftover `${...}`). */
function usablePath(p) {
  return typeof p === "string" && p !== "" && !p.includes("${");
}

export function dataDir(argv = process.argv, env = process.env) {
  const i = argv.indexOf("--data");
  const fromArg = i >= 0 ? argv[i + 1] : undefined;
  if (usablePath(fromArg)) return fromArg;
  if (usablePath(env.CLAUDE_PLUGIN_DATA)) return env.CLAUDE_PLUGIN_DATA;
  return join(tmpdir(), "context-checkpoint");
}

// ---------- context measurement ----------

/** Returns {tokens, model} for the last main-thread assistant message, or null if unknown. */
export function lastUsage(transcriptPath) {
  let fd;
  try {
    fd = openSync(transcriptPath, "r");
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString("utf8").split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      let entry;
      try { entry = JSON.parse(lines[i]); } catch { continue; }   // a cut-off first line, or junk
      if (entry?.type !== "assistant" || entry.isSidechain) continue;
      const usage = entry.message?.usage;
      if (!usage) continue;
      const tokens = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0)
        + (usage.cache_creation_input_tokens || 0);
      // 0 right after /compact (synthetic messages): unknown, not "empty". Don't fall back to an older,
      // pre-compact message either.
      return tokens > 0 ? { tokens, model: entry.message?.model ?? "" } : null;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Models whose window is 200K unless the `[1m]` variant is used (model-config docs). */
export function isLegacy200k(model) {
  const m = model ?? "";
  return !m.includes("[1m]") && /^claude-(3|instant|haiku-4|(opus|sonnet)-4-[0-6](-|$)|(opus|sonnet)-4-\d{8})/.test(m);
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

/**
 * Best guess of the auto-compact window, in the order Claude Code resolves it:
 * env var, then settings (local > project > user), then the 200K switches, then 400K.
 */
export function compactWindow(model, env = process.env, projectDir = env.CLAUDE_PROJECT_DIR) {
  const modelCap = env.CLAUDE_CODE_DISABLE_1M_CONTEXT && env.CLAUDE_CODE_DISABLE_1M_CONTEXT !== "0"
    ? WINDOW_200K : isLegacy200k(model) ? WINDOW_200K : 1_000_000;
  const capped = (n) => Math.min(n, modelCap);

  const fromEnv = Number(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
  if (fromEnv > 0) return capped(fromEnv);

  const configDir = env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const files = [
    projectDir && join(projectDir, ".claude", "settings.local.json"),
    projectDir && join(projectDir, ".claude", "settings.json"),
    join(configDir, "settings.json"),
  ].filter(Boolean);
  for (const file of files) {
    const s = readJson(file);
    const n = Number(s?.modelSettings?.[model]?.autoCompactWindow ?? s?.autoCompactWindow);
    if (n > 0) return capped(n);
  }
  return capped(WINDOW_AUTO);
}

// ---------- state ----------

function stateFile(dir, sessionId) {
  const safe = String(sessionId || "unknown").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 100);
  return join(dir, `${safe}.json`);
}

function pruneOldState(dir, now = Date.now()) {
  try {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (name.endsWith(".json") && now - statSync(p).mtimeMs > STATE_TTL_MS) unlinkSync(p);
    }
  } catch { /* best effort */ }
}

// ---------- events ----------

function resolveHandoff(cfg, data, env) {
  const root = env.CLAUDE_PROJECT_DIR || data.cwd || process.cwd();
  return isAbsolute(cfg.handoffPath) ? cfg.handoffPath : resolve(root, cfg.handoffPath);
}

/** The "## Current task" section of the handoff file (up to the next level-1/2 heading), or null. */
export function currentTaskSection(text, maxChars = SECTION_MAX_CHARS) {
  const lines = String(text).split(/\r?\n/);
  const start = lines.findIndex((l) => /^##\s+current task\b/i.test(l));
  if (start < 0) return null;
  let end = lines.findIndex((l, i) => i > start && /^#{1,2}\s/.test(l));
  if (end < 0) end = lines.length;
  const section = lines.slice(start, end).join("\n").trim();
  return section.length > maxChars
    ? `${section.slice(0, maxChars)}\n… (truncated; read the file for the rest)` : section;
}

function onSessionStart(data, cfg, env) {
  const source = data.source;
  if (source !== "compact" && source !== "clear") return null;
  const file = resolveHandoff(cfg, data, env);
  if (!existsSync(file)) return null;   // stay silent in projects that never used it
  const f = cfg.handoffPath;
  let note;
  if (source === "compact") {
    // Compaction means "continue the same work": inject the section itself and save a Read call.
    let section = null;
    try { section = currentTaskSection(readFileSync(file, "utf8")); } catch { /* fall back to a pointer */ }
    note = section
      ? `The conversation was just compacted. This is the 'Current task' section of ${f} as last written. `
        + "It may be older than the summary: trust the more recent source, and re-check live state before "
        + `acting.\n\n${section}`
      : `The conversation was just compacted. The latest checkpoint is in ${f}: read it before continuing if `
        + "the summary lacks next steps, decisions, or open questions.";
  } else {
    // After /clear the next task may be unrelated: a pointer only, so new topics pay ~60 tokens, not ~1k.
    note = `This session started after /clear. If the user's request continues earlier work, read ${f} `
      + "('Current task' first) and re-check live state (branch, running jobs) before acting; if it is a new "
      + "topic, ignore it.";
  }
  return { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: note } };
}

/** PreCompact: plain stdout becomes instructions for the compaction summary (hooks docs). */
function onPreCompact(data, cfg, env) {
  const exists = existsSync(resolveHandoff(cfg, data, env));
  return "When summarizing, keep these as concrete facts: the current goal; decisions taken and why; failed "
    + "approaches and unresolved bugs with their symptoms; exact next steps in order; open questions for the "
    + "user; file paths, commands, commit hashes, and IDs of running jobs. Drop redundant tool output."
    + (exists ? ` Mention that ${cfg.handoffPath} holds the last written checkpoint.` : "");
}

function onContextEvent(data, cfg, env, dir) {
  // Inside a subagent the context would reach the subagent, not the main thread, and would use up the
  // one-time checkpoint (hooks docs: agent_id is present when a hook fires inside a subagent).
  if (data.agent_id) return null;
  if (!data.transcript_path || !existsSync(data.transcript_path)) return null;
  const usage = lastUsage(data.transcript_path);
  if (!usage) return null;

  const window = compactWindow(usage.model, env);
  const threshold = cfg.thresholdPercent > 0 ? (window * cfg.thresholdPercent) / 100 : cfg.thresholdTokens;

  mkdirSync(dir, { recursive: true });
  const file = stateFile(dir, data.session_id);
  const isNew = !existsSync(file);
  const state = (!isNew && readJson(file)) || { armed: true };
  if (usage.tokens < threshold * REARM_RATIO) state.armed = true;
  const fire = state.armed && usage.tokens >= threshold;
  if (fire) state.armed = false;
  writeFileSync(file, JSON.stringify(state));
  if (isNew) pruneOldState(dir);
  if (!fire) return null;

  const k = (n) => `${Math.round(n / 1000)}k`;
  const pct = Math.round((100 * usage.tokens) / window);
  const size = `${k(usage.tokens)} tokens, ~${pct}% of the ${k(window)} auto-compact window`;
  const S = makeStyle({ env });
  return {
    systemMessage: `${S.head(ICON.warn, S.yellow, "Context checkpoint", `${S.bold(k(usage.tokens))} tokens`,
      `threshold ${k(threshold)}`)}\n`
      + `  ${bar(usage.tokens / window, S, { warnAt: threshold / window })} ${S.dim(`${pct}% of the ${k(window)} auto-compact window`)}\n`
      + `  ${S.dim(ICON.tip)} Claude will update ${S.bold(cfg.handoffPath)}, then suggest ${S.cyan("/clear")}, `
      + `${S.cyan("/compact")}, or wait.`,
    hookSpecificOutput: {
      hookEventName: data.hook_event_name,
      additionalContext: `CONTEXT CHECKPOINT: the context is at ${size}, past the ${k(threshold)}-token `
        + `checkpoint threshold. Invoke the \`${SKILL}\` skill now: finish only the current small step, `
        + `update ${cfg.handoffPath} (project root), then tell the user whether to run /clear now, /compact, `
        + "or wait until the task ends.",
    },
  };
}

export function handle(data, { env = process.env, argv = process.argv } = {}) {
  const cfg = readConfig(env);
  switch (data?.hook_event_name) {
    case "SessionStart": return onSessionStart(data, cfg, env);
    case "PreCompact": return onPreCompact(data, cfg, env);
    case "UserPromptSubmit": return promptCommand(data, { env, argv }) ?? onContextEvent(data, cfg, env, dataDir(argv, env));
    case "PostToolBatch":
    case "PostToolUse": return onContextEvent(data, cfg, env, dataDir(argv, env));
    default: return null;
  }
}

function main() {
  let raw = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => { raw += c; });
  process.stdin.on("end", () => {
    try {
      const out = handle(JSON.parse(raw));
      if (out) process.stdout.write(typeof out === "string" ? out : JSON.stringify(out));
    } catch { /* a checkpoint helper must never break the session */ }
    process.exitCode = 0;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
