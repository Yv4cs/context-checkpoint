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
 *   SessionStart (compact | clear)  -> if a checkpoint exists: after compact, inject its current task;
 *                                      after clear, only point to it.
 *   SessionEnd (clear | exit)       -> if a checkpoint exists: write a mechanical "Auto snapshot" (last
 *                                      requests, files edited, commands, git state). No model, 0 tokens.
 *
 * Two layouts (see resolveHandoff and docs/handoff-format-research.md):
 *   folder  .checkpoint/STATE.md (the only file read at resume), decisions.md / notes.md (read on demand),
 *           auto-snapshot.md (this hook's, overwritten). Default for new projects.
 *   file    one HANDOFF.md with an "Auto snapshot" section. Used when handoff_path names a file, or when
 *           handoff_path is empty and the project has a HANDOFF.md but no .checkpoint/ folder.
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
import { spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promptCommand } from "./audit.mjs";
import { ICON, bar, makeStyle } from "./style.mjs";

export const SKILL = "context-checkpoint:checkpoint";
const DEFAULTS = { threshold_tokens: 120_000, threshold_percent: 0, handoff_path: "" };   // "" = auto layout
export const DEFAULT_DIR = ".checkpoint";
export const LEGACY_FILE = "HANDOFF.md";
export const STATE_FILE = "STATE.md";
export const SNAPSHOT_FILE = "auto-snapshot.md";
const REARM_RATIO = 0.6;           // re-arm below 60% of the threshold: a real drop, not small swings
const TAIL_BYTES = 3_000_000;      // the last messages are enough; transcripts grow to many MB
const STATE_TTL_MS = 7 * 24 * 3600 * 1000;
const WINDOW_AUTO = 400_000;       // `auto` compaction on 1M-window models (model-config docs)
const WINDOW_200K = 200_000;
const SECTION_MAX_CHARS = 4_000;   // well under the 10,000-char additionalContext cap

// ---------- configuration ----------

/**
 * Parses the `threshold` option: "120k" / "150000" -> tokens, "30%" -> percent of the auto-compact window.
 * Returns { tokens, percent } (one of them 0) or null when the value is not usable.
 */
export function parseThreshold(value) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(k|%)?\s*$/i.exec(String(value ?? ""));
  if (!m) return null;
  const n = Number(m[1]);
  if (m[2] === "%") return n >= 1 && n <= 95 ? { tokens: 0, percent: n } : null;
  const tokens = m[2] ? n * 1000 : n;
  return tokens >= 10_000 && tokens <= 1_000_000 ? { tokens: Math.round(tokens), percent: 0 } : null;
}

/** userConfig values arrive as CLAUDE_PLUGIN_OPTION_<KEY>. */
export function readConfig(env = process.env) {
  const get = (key) => env[`CLAUDE_PLUGIN_OPTION_${key.toUpperCase()}`] ?? env[`CLAUDE_PLUGIN_OPTION_${key}`];
  const num = (key) => {
    const n = Number(get(key));
    return get(key) !== undefined && get(key) !== "" && Number.isFinite(n) && n >= 0 ? n : DEFAULTS[key];
  };
  const path = (get("handoff_path") ?? "").trim();
  // `threshold` (0.3.1, a picker in /plugin configure) wins; threshold_tokens / threshold_percent are the
  // 0.3.0 options, still read when `threshold` is not set.
  const picked = parseThreshold(get("threshold"));
  return {
    thresholdTokens: picked ? picked.tokens || DEFAULTS.threshold_tokens : num("threshold_tokens") || DEFAULTS.threshold_tokens,
    thresholdPercent: picked ? picked.percent : Math.min(num("threshold_percent"), 95),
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

const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const slash = (p) => String(p).replace(/\\/g, "/");

/**
 * Where the checkpoint lives. Returns { mode: "dir" | "file", root, dir, state, label, dirLabel }:
 * `state` is the one file Claude reads at resume (STATE.md or the handoff file), `label` its display path.
 * handoff_path "" (default) = auto: .checkpoint/ unless the project has only a HANDOFF.md (kept as is).
 * A path ending in / or naming an existing folder = folder layout; anything else = single file.
 */
export function resolveHandoff(cfg, data, env) {
  const root = env.CLAUDE_PROJECT_DIR || data?.cwd || process.cwd();
  const abs = (p) => (isAbsolute(p) ? p : resolve(root, p));
  let p = cfg.handoffPath;
  if (!p) p = !isDir(abs(DEFAULT_DIR)) && existsSync(abs(LEGACY_FILE)) ? LEGACY_FILE : `${DEFAULT_DIR}/`;
  if (/[\\/]$/.test(p) || isDir(abs(p))) {
    const dirLabel = slash(p).replace(/\/+$/, "");
    return { mode: "dir", root, dir: abs(p), state: join(abs(p), STATE_FILE), dirLabel,
      label: `${dirLabel}/${STATE_FILE}` };
  }
  return { mode: "file", root, dir: null, state: abs(p), label: slash(p), dirLabel: null };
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
  const h = resolveHandoff(cfg, data, env);
  if (!existsSync(h.state)) return null;   // stay silent in projects that never used it
  const f = h.label;
  let note;
  if (source === "compact") {
    // Compaction means "continue the same work": inject the current task itself and save a Read call.
    // STATE.md is short and all of it is current, so it goes in whole (capped).
    let section = null;
    try {
      const text = readFileSync(h.state, "utf8");
      section = h.mode === "dir" ? capped(text.trim()) : currentTaskSection(text);
    } catch { /* fall back to a pointer */ }
    note = section
      ? `The conversation was just compacted. This is ${h.mode === "dir" ? f : `the 'Current task' section of ${f}`} `
        + "as last written. It may be older than the summary: trust the more recent source, and re-check live "
        + `state before acting.\n\n${section}`
      : `The conversation was just compacted. The latest checkpoint is in ${f}: read it before continuing if `
        + "the summary lacks next steps, decisions, or open questions.";
  } else if (h.mode === "dir") {
    // After /clear the next task may be unrelated: a pointer only (~60-90 tokens). Name the snapshot only
    // when it is newer than STATE.md, and the cold files only by name, so nothing extra gets read by habit.
    const snap = join(h.dir, SNAPSHOT_FILE);
    const newer = existsSync(snap) && statSync(snap).mtimeMs > statSync(h.state).mtimeMs;
    let others = [];
    try {
      others = readdirSync(h.dir).filter((n) => n.endsWith(".md") && n !== STATE_FILE && n !== SNAPSHOT_FILE);
    } catch { /* none */ }
    note = `This session started after /clear. If the user's request continues earlier work, read ${f}`
      + (newer ? ` and then ${h.dirLabel}/${SNAPSHOT_FILE} (what happened after it was written)` : "")
      + " and re-check live state (branch, running jobs) before acting"
      + (others.length ? `; ${others.join(", ")} in ${h.dirLabel}/ are reference, read only if needed` : "")
      + ". If it is a new topic, ignore them.";
  } else {
    // After /clear the next task may be unrelated: a pointer only, so new topics pay ~60 tokens, not ~1k.
    note = `This session started after /clear. If the user's request continues earlier work, read ${f} `
      + "('Current task' first, then 'Auto snapshot': what happened after it was last written) and re-check live "
      + "state (branch, running jobs) before acting; if it is a new topic, ignore it.";
  }
  return { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: note } };
}

const capped = (text, maxChars = SECTION_MAX_CHARS) => (text.length > maxChars
  ? `${text.slice(0, maxChars)}\n… (truncated; read the file for the rest)` : text);

/** PreCompact: plain stdout becomes instructions for the compaction summary (hooks docs). */
function onPreCompact(data, cfg, env) {
  const h = resolveHandoff(cfg, data, env);
  const exists = existsSync(h.state);
  return "When summarizing, keep these as concrete facts: the current goal; decisions taken and why; failed "
    + "approaches and unresolved bugs with their symptoms; exact next steps in order; open questions for the "
    + "user; file paths, commands, commit hashes, and IDs of running jobs. Drop redundant tool output."
    + (exists ? ` Mention that ${h.label} holds the last written checkpoint.` : "");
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
  if (fire) Object.assign(state, { armed: false, firedAt: Date.now(), firedTokens: usage.tokens });
  // The effective settings, so the optional status line follows the user's threshold without its own flags.
  const h = resolveHandoff(cfg, data, env);
  const shared = { threshold: Math.round(threshold), window, handoff: h.state };
  Object.assign(state, shared);
  writeFileSync(file, JSON.stringify(state));
  try { writeFileSync(join(dir, "config.json"), JSON.stringify(shared)); } catch { /* best effort */ }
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
      + `  ${S.dim(ICON.tip)} Claude now updates ${S.bold(h.label)} for the current task, then suggests `
      + `${S.cyan("/clear")}, ${S.cyan("/compact")}, or wait.`,
    hookSpecificOutput: {
      hookEventName: data.hook_event_name,
      additionalContext: `CONTEXT CHECKPOINT: the context is at ${size}, past the ${k(threshold)}-token `
        + `checkpoint threshold. Invoke the \`${SKILL}\` skill now: finish only the current small step, `
        + (h.mode === "dir"
          ? `rewrite ${h.label} and append any new decision to ${h.dirLabel}/decisions.md (folder layout), `
          : `update ${h.label} (project root), `)
        + "then tell the user whether to run /clear now, /compact, "
        + "or wait until the task ends.",
    },
  };
}

// ---------- auto snapshot at /clear and exit ----------

export const SNAP_START = "<!-- context-checkpoint:auto-snapshot:start -->";
export const SNAP_END = "<!-- context-checkpoint:auto-snapshot:end -->";
const SNAP_REASONS = new Set(["clear", "prompt_input_exit", "logout"]);
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/** Hides likely secrets: the handoff file may be committed. */
export function redact(text) {
  return String(text)
    .replace(/\b(sk|pk|rk|ghp|gho|github_pat|xox[abp])[-_][A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/\b(api[_-]?key|token|secret|password|passwd|pwd|authorization)(\s*[=:]\s*|\s+)("[^"]*"|'[^']*'|\S+)/gi, "$1$2[redacted]")
    .replace(/\b[A-Za-z0-9+/_-]{40,}\b/g, "[redacted]");
}

const oneLine = (t, max) => {
  const v = redact(String(t).replace(/\s+/g, " ").trim());
  return v.length > max ? `${v.slice(0, max - 1)}…` : v;
};

/**
 * What the session did, from the transcript tail: the user's last typed requests, files edited (with
 * the time of the last edit), recent shell commands, and Claude's last text. Skips tool results,
 * slash-command wrappers, and system reminders.
 */
export function summarizeTranscript(transcriptPath) {
  const out = { prompts: [], files: new Map(), commands: [], lastText: "" };
  let text = "";
  try {
    const fd = openSync(transcriptPath, "r");
    try {
      const size = fstatSync(fd).size;
      const start = Math.max(0, size - TAIL_BYTES);
      const buf = Buffer.alloc(size - start);
      readSync(fd, buf, 0, buf.length, start);
      text = buf.toString("utf8");
    } finally { closeSync(fd); }
  } catch { return out; }
  for (const line of text.split(/\r?\n/)) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e?.isSidechain) continue;
    const content = e?.message?.content;
    if (e?.type === "user" && !e.isMeta) {
      const t = typeof content === "string" ? content
        : Array.isArray(content) ? content.filter((c) => c?.type === "text").map((c) => c.text).join("\n") : "";
      const clean = t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
      if (clean && !clean.startsWith("<")) out.prompts.push(clean);
    } else if (e?.type === "assistant" && Array.isArray(content)) {
      for (const c of content) {
        if (c?.type === "text" && c.text?.trim()) out.lastText = c.text;
        if (c?.type !== "tool_use") continue;
        const path = c.input?.file_path ?? c.input?.notebook_path;
        if (EDIT_TOOLS.has(c.name) && path) { out.files.delete(path); out.files.set(path, e.timestamp ?? null); }
        else if ((c.name === "Bash" || c.name === "PowerShell") && c.input?.command) out.commands.push(c.input.command);
      }
    }
  }
  return out;
}

function gitState(cwd) {
  try {
    const r = spawnSync("git", ["status", "--short", "--branch"], { cwd, encoding: "utf8", timeout: 1500, windowsHide: true });
    if (r.status !== 0 || !r.stdout) return null;
    const [head, ...rest] = r.stdout.trimEnd().split(/\r?\n/);
    return { branch: head.replace(/^## /, ""), changes: rest.filter(Boolean) };
  } catch { return null; }
}

/** The snapshot section, in English (hook output is always English). */
export function buildSnapshot({ summary, git, handoffMtimeMs, reason, now = new Date(), root = "", standalone = false }) {
  const rel = (p) => {
    const r = String(p).replace(/\\/g, "/");
    const base = String(root).replace(/\\/g, "/").replace(/\/+$/, "");
    return base && r.toLowerCase().startsWith(`${base.toLowerCase()}/`) ? r.slice(base.length + 1) : r;
  };
  const stamp = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} `
    + `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const files = [...summary.files.entries()];
  const after = files.filter(([, ts]) => ts && handoffMtimeMs && Date.parse(ts) > handoffMtimeMs).map(([f]) => f);
  const title = `Auto snapshot (${stamp(now)}, at ${reason === "clear" ? "/clear" : "exit"})`;
  const L = standalone
    ? [`# ${title}`, "",
      `_Written by the context-checkpoint hook from the transcript, without Claude (0 tokens). Mechanical: ${STATE_FILE} `
      + "is Claude's and holds the decisions; this shows what happened after it was written. Overwritten at the next "
      + "/clear._", ""]
    : [SNAP_START, `## ${title}`, "",
      "_Written by the context-checkpoint hook from the transcript, without Claude (0 tokens). Mechanical: the sections "
      + "above are Claude's and hold the decisions; this shows what happened last. Claude folds it in and deletes it at "
      + "the next checkpoint._", ""];
  if (handoffMtimeMs) {
    L.push(`- **Handoff last written:** ${stamp(new Date(handoffMtimeMs))}${after.length
      ? ` · **${after.length} file(s) edited after that:** ${after.slice(-8).map((f) => `\`${rel(f)}\``).join(", ")}` : " · no file edited after that"}`);
  }
  if (git) {
    const n = git.changes.length;
    L.push(`- **Git:** \`${git.branch}\` · ${n ? `${n} uncommitted change(s): ${git.changes.slice(0, 8).map((c) => `\`${c.trim()}\``).join(", ")}${n > 8 ? ", …" : ""}` : "clean"}`);
  }
  if (summary.prompts.length) {
    L.push("- **Last requests (newest last):**");
    for (const p of summary.prompts.slice(-3)) L.push(`  - "${oneLine(p, 240)}"`);
  }
  if (files.length) L.push(`- **Files edited this session:** ${files.slice(-12).map(([f]) => `\`${rel(f)}\``).join(", ")}`);
  if (summary.commands.length) {
    L.push("- **Last commands:**");
    for (const c of summary.commands.slice(-4)) L.push(`  - \`${oneLine(c, 160).replace(/`/g, "'")}\``);
  }
  if (summary.lastText) L.push(`- **Claude's last message:** "${oneLine(summary.lastText, 400)}"`);
  if (!standalone) L.push(SNAP_END);
  return L.join("\n") + (standalone ? "\n" : "");
}

/** Replaces the old snapshot section (or appends one). */
export function withSnapshot(fileText, snapshot) {
  const text = String(fileText);
  const a = text.indexOf(SNAP_START);
  const b = text.indexOf(SNAP_END);
  if (a >= 0 && b > a) return `${text.slice(0, a)}${snapshot}${text.slice(b + SNAP_END.length)}`;
  return `${text.replace(/\s*$/, "")}\n\n${snapshot}\n`;
}

/** SessionEnd: only in projects that already have a checkpoint, only for /clear and a normal exit. */
function onSessionEnd(data, cfg, env, now = new Date()) {
  if (!SNAP_REASONS.has(data.reason) || data.agent_id) return null;
  if (String(env.CLAUDE_PLUGIN_OPTION_SNAPSHOT_ON_CLEAR ?? "").trim().toLowerCase() === "off") return null;
  const h = resolveHandoff(cfg, data, env);
  const file = h.state;
  if (!existsSync(file) || !data.transcript_path || !existsSync(data.transcript_path)) return null;
  const summary = summarizeTranscript(data.transcript_path);
  if (!summary.prompts.length && !summary.files.size) return null;   // nothing happened in this session
  const root = h.root;
  const current = h.mode === "file" ? readFileSync(file, "utf8") : "";
  // When Claude last wrote the checkpoint: its own edit in this session, else the file time. In the single-file
  // layout a snapshot changes the mtime too, so the file time only counts if no snapshot has touched it.
  const same = (p) => resolve(root, String(p)).toLowerCase() === file.toLowerCase();
  const own = [...summary.files.entries()].find(([p]) => same(p));
  // Edits inside the checkpoint folder are the checkpoint itself, not work to report.
  const inDir = (p) => h.dir && slash(resolve(root, String(p))).toLowerCase().startsWith(`${slash(h.dir).toLowerCase()}/`);
  for (const p of [...summary.files.keys()]) if (same(p) || inDir(p)) summary.files.delete(p);
  const writtenMs = own?.[1] ? Date.parse(own[1])
    : h.mode === "file" && current.includes(SNAP_START) ? null : statSync(file).mtimeMs;
  const snapshot = buildSnapshot({ summary, git: gitState(root), handoffMtimeMs: writtenMs,
    reason: data.reason, now, root, standalone: h.mode === "dir" });
  if (h.mode === "dir") writeFileSync(join(h.dir, SNAPSHOT_FILE), snapshot);
  else writeFileSync(file, withSnapshot(current, snapshot));
  return null;
}

export function handle(data, { env = process.env, argv = process.argv } = {}) {
  const cfg = readConfig(env);
  switch (data?.hook_event_name) {
    case "SessionStart": return onSessionStart(data, cfg, env);
    case "PreCompact": return onPreCompact(data, cfg, env);
    case "SessionEnd": return onSessionEnd(data, cfg, env);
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
