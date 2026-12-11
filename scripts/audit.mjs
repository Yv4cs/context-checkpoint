#!/usr/bin/env node
/**
 * context-checkpoint audit. Node >= 18, zero dependencies.
 *
 * Finds skills, plugins, MCP servers, and custom subagents that take up context in every request of a
 * project but were not used there recently, and turns them off for that project only, reversibly.
 *
 *   node audit.mjs [--project DIR] [--days 30] [--grace 7] [--text]   -> report (JSON by default)
 *   node audit.mjs ... --apply [name ...]                              -> apply all (or the named) changes
 *   node audit.mjs ... --undo [name ...]                               -> restore all (or the named) changes
 *   node audit.mjs --hook --data DIR                                   -> SessionStart: auto mode / reminder
 *
 * The only file it writes besides its own state is <project>/.claude/settings.local.json, and only the
 * keys skillOverrides, enabledPlugins, enableArtifact, disableClaudeAiConnectors, disabledMcpjsonServers.
 * Each change remembers the previous value, so --undo restores it exactly. A change the user reverts by
 * hand is noticed on the next run and never made again.
 *
 * Sources, all local:
 *   - Session transcripts in ~/.claude/projects/<project>/: Skill tool calls, typed /commands, mcp__ tool
 *     calls, Agent subagent_type. The newest session's `skill_listing`, `agent_listing_delta`,
 *     `deferred_tools_delta`, and `mcp_instructions_delta` entries tell what the model is shown now and
 *     how long it is. That format is NOT documented: anything that does not parse is skipped.
 *   - ~/.claude/plugins/installed_plugins.json and the settings files (enabledPlugins, skillOverrides).
 *
 * Token counts are estimates: characters / 4.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ICON, makeStyle, table } from "./style.mjs";

const DAY = 24 * 3600 * 1000;
export const SELF_PLUGIN = "context-checkpoint";
const DEFAULTS = { days: 30, grace: 7, everyDays: 7, mode: "auto", minSavings: 500, minSpanDays: 7, minSessions: 5 };
const MAX_FILE_BYTES = 60_000_000;     // skip giant transcripts instead of stalling a hook
const MARKERS = ['"tool_use"', "<command-name>", '"skill_listing"', '"agent_listing_delta"',
  '"deferred_tools_delta"', '"mcp_instructions_delta"'];

export const tokens = (s) => Math.ceil(String(s ?? "").length / 4);

/** Claude Code stores a project's sessions in a folder named after the path, non-alphanumerics as '-'. */
export function encodeProject(dir) {
  return String(dir).replace(/[^A-Za-z0-9]/g, "-");
}

/** MCP tool names are mcp__<server>__<tool>, with the server name's odd characters turned into '_'. */
export function mcpKey(serverName) {
  return String(serverName).replace(/[^A-Za-z0-9_-]/g, "_");
}

export function serverOfTool(toolName) {
  const m = /^mcp__(.+?)__/.exec(String(toolName));
  return m ? m[1] : null;
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

function samePath(a, b) {
  const norm = (p) => resolve(String(p)).replace(/[\\/]+$/, "").toLowerCase();
  return norm(a) === norm(b);
}

// ---------- transcripts ----------

/** The project's transcript folder: by name, else the folder whose sessions report this cwd. */
export function findTranscriptDir(projectDir, configDir) {
  const root = join(configDir, "projects");
  const byName = join(root, encodeProject(projectDir));
  if (existsSync(byName)) return byName;
  let dirs = [];
  try { dirs = readdirSync(root); } catch { return null; }
  for (const d of dirs) {
    const full = join(root, d);
    let files;
    try { files = readdirSync(full).filter((f) => f.endsWith(".jsonl")); } catch { continue; }
    for (const f of files.slice(0, 3)) {
      let head = "";
      try { head = readFileSync(join(full, f), "utf8").slice(0, 20_000); } catch { continue; }
      const m = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(head);
      if (m && samePath(JSON.parse(`"${m[1]}"`), projectDir)) return full;
    }
  }
  return null;
}

/** Session files (newest first) modified since `sinceMs`, each with its subagent transcripts. */
export function listSessions(dir, sinceMs) {
  const out = [];
  let names = [];
  try { names = readdirSync(dir); } catch { return out; }
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const file = join(dir, name);
    let st;
    try { st = statSync(file); } catch { continue; }
    if (st.mtimeMs < sinceMs) continue;
    const subDir = join(dir, name.slice(0, -6), "subagents");
    let subs = [];
    try { subs = readdirSync(subDir).filter((f) => f.endsWith(".jsonl")).map((f) => join(subDir, f)); } catch { }
    out.push({ file, mtimeMs: st.mtimeMs, subagents: subs });
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function* entries(file) {
  let text;
  try {
    if (statSync(file).size > MAX_FILE_BYTES) return;
    text = readFileSync(file, "utf8");
  } catch { return; }
  for (const line of text.split(/\r?\n/)) {
    if (!MARKERS.some((m) => line.includes(m))) continue;   // parse only the lines that can matter
    try { yield JSON.parse(line); } catch { /* cut-off or junk line */ }
  }
}

function bump(map, key, field, ts) {
  const rec = (map[key] ??= { model: 0, user: 0, calls: 0, last: null });
  rec[field] += 1;
  if (ts && (!rec.last || ts > rec.last)) rec.last = ts;
}

/** Parses one "- name: description" listing into {name: tokens}. */
export function parseListing(content) {
  const out = {};
  let current = null;
  for (const line of String(content).split("\n")) {
    const m = /^- (\S+?): /.exec(line);   // names may contain ':' (plugin:skill) but no spaces
    if (m) { current = m[1]; out[current] = tokens(line); }
    else if (current && line.trim()) out[current] += tokens(line);
  }
  return out;
}

/**
 * Counts usage across all sessions in the window, and reads what the newest session shows the model.
 * `firstListed` = earliest timestamp each skill/agent/server appeared in a listing (for the grace period).
 */
export function scanSessions(sessions, sinceMs) {
  const usage = { skills: {}, mcp: {}, agents: {}, commands: {} };
  const firstListed = {};
  const listed = { skills: null, agents: null, mcp: null, mcpInstructions: {} };
  let oldest = null;
  let newest = null;

  const seen = (key, ts) => { if (ts && (!firstListed[key] || ts < firstListed[key])) firstListed[key] = ts; };

  sessions.forEach((s, index) => {
    const isNewest = index === 0;
    const sk = {}, ag = {}, mcp = {}, instr = {};
    let hasSkillListing = false, hasAgentListing = false;
    for (const file of [s.file, ...s.subagents]) {
      const isMain = file === s.file;
      for (const e of entries(file)) {
        const ts = e.timestamp ?? null;
        if (ts && Date.parse(ts) < sinceMs) continue;
        if (ts && isMain) {
          if (!oldest || ts < oldest) oldest = ts;
          if (!newest || ts > newest) newest = ts;
        }
        const a = e.attachment;
        if (a && isMain && !e.isSidechain) {
          if (a.type === "skill_listing" && typeof a.content === "string") {
            hasSkillListing = true;
            if (a.isInitial) for (const k of Object.keys(sk)) delete sk[k];
            const parsed = parseListing(a.content);
            Object.assign(sk, parsed);
            for (const n of Object.keys(parsed)) seen(`skill:${n}`, ts);
          } else if (a.type === "agent_listing_delta") {
            hasAgentListing = true;
            (a.addedTypes ?? []).forEach((t, i) => { ag[t] = tokens(a.addedLines?.[i] ?? t); seen(`agent:${t}`, ts); });
            for (const t of a.removedTypes ?? []) delete ag[t];
          } else if (a.type === "deferred_tools_delta") {
            for (const n of a.addedNames ?? []) {
              const key = serverOfTool(n);
              if (!key) continue;
              (mcp[key] ??= { tools: 0, tokens: 0 }).tools += 1;
              mcp[key].tokens += tokens(n) + 1;
              seen(`mcp:${key}`, ts);
            }
            for (const n of a.removedNames ?? []) {
              const key = serverOfTool(n);
              if (key && mcp[key]) { mcp[key].tools -= 1; mcp[key].tokens -= tokens(n) + 1; }
            }
          } else if (a.type === "mcp_instructions_delta") {
            (a.addedNames ?? []).forEach((n, i) => { instr[mcpKey(n)] = { name: n, tokens: tokens(a.addedBlocks?.[i]) }; });
            for (const n of a.removedNames ?? []) delete instr[mcpKey(n)];
          }
        }
        const content = e.message?.content;
        if (e.type === "user" && isMain) {
          const text = typeof content === "string" ? content
            : Array.isArray(content) ? content.map((c) => (c?.type === "text" ? c.text : "")).join("\n") : "";
          for (const m of text.matchAll(/<command-name>\/?([^<\s]+)<\/command-name>/g)) bump(usage.commands, m[1], "user", ts);
        }
        if (e.type === "assistant" && Array.isArray(content)) {
          for (const c of content) {
            if (c?.type !== "tool_use") continue;
            if (c.name === "Skill" && c.input?.skill) bump(usage.skills, String(c.input.skill).replace(/^\//, ""), "model", ts);
            else if ((c.name === "Agent" || c.name === "Task") && c.input?.subagent_type) bump(usage.agents, c.input.subagent_type, "calls", ts);
            else {
              const key = serverOfTool(c.name);
              if (key) bump(usage.mcp, key, "calls", ts);
            }
          }
        }
      }
    }
    // The newest session that got a skill listing describes the current setup. (A session that has just
    // started, e.g. when the SessionStart hook runs, has no listing yet: use the one before it.)
    if (hasSkillListing && listed.skills === null) {
      Object.assign(listed, { skills: sk, agents: hasAgentListing ? ag : null, mcp, mcpInstructions: instr });
    }
  });
  // Typed /commands also count as user uses of the skill with that name.
  for (const [name, rec] of Object.entries(usage.commands)) {
    const sr = (usage.skills[name] ??= { model: 0, user: 0, calls: 0, last: null });
    sr.user += rec.user;
    if (rec.last && (!sr.last || rec.last > sr.last)) sr.last = rec.last;
  }
  return { usage, listed, firstListed, oldest, newest, sessions: sessions.length };
}

// ---------- configuration ----------

/** enabledPlugins and skillOverrides as Claude Code merges them: user < project < local. */
export function readSettings(projectDir, configDir) {
  const files = [
    join(configDir, "settings.json"),
    join(projectDir, ".claude", "settings.json"),
    join(projectDir, ".claude", "settings.local.json"),
  ];
  const merged = { enabledPlugins: {}, skillOverrides: {}, disabledMcpjsonServers: [] };
  for (const f of files) {
    const s = readJson(f);
    if (!s) continue;
    Object.assign(merged.enabledPlugins, s.enabledPlugins ?? {});
    Object.assign(merged.skillOverrides, s.skillOverrides ?? {});
    if (Array.isArray(s.disabledMcpjsonServers)) merged.disabledMcpjsonServers.push(...s.disabledMcpjsonServers);
  }
  return merged;
}

function names(dir, suffix) {
  try { return readdirSync(dir).filter((f) => (suffix ? f.endsWith(suffix) : true)); } catch { return []; }
}

/** What a plugin ships: skill/command/agent names, whether it has hooks or MCP servers. */
export function pluginComponents(installPath) {
  const manifest = readJson(join(installPath, ".claude-plugin", "plugin.json")) ?? {};
  const skills = names(join(installPath, "skills")).filter((d) => existsSync(join(installPath, "skills", d, "SKILL.md")));
  const commands = names(join(installPath, "commands"), ".md").map((f) => f.slice(0, -3));
  const agents = names(join(installPath, "agents"), ".md").map((f) => f.slice(0, -3));
  const hooks = existsSync(join(installPath, "hooks", "hooks.json")) || Boolean(manifest.hooks);
  const mcpFile = readJson(join(installPath, ".mcp.json"));
  const mcp = Object.keys(mcpFile?.mcpServers ?? mcpFile ?? {}).concat(
    typeof manifest.mcpServers === "object" ? Object.keys(manifest.mcpServers) : []);
  return { skills, commands, agents, hooks, mcp };
}

/** Plugins that apply to this project, with their effective enabled state. */
export function readPlugins(projectDir, configDir, settings) {
  const installed = readJson(join(configDir, "plugins", "installed_plugins.json"))?.plugins ?? {};
  const out = [];
  for (const [id, installs] of Object.entries(installed)) {
    if (id.endsWith("@builtin")) continue;
    const inst = (installs ?? []).find((i) => i.scope === "user"
      || (i.projectPath && samePath(i.projectPath, projectDir)));
    if (!inst) continue;
    const enabled = settings.enabledPlugins[id] !== false;
    out.push({ id, name: id.split("@")[0], scope: inst.scope, enabled, installedAt: inst.installedAt ?? null,
      ...pluginComponents(inst.installPath ?? "") });
  }
  return out;
}

/** Custom subagents on disk (built-in agent types cannot be turned off and are left out). */
export function readCustomAgents(projectDir, configDir, plugins) {
  const out = [];
  for (const [scope, dir] of [["user", join(configDir, "agents")], ["project", join(projectDir, ".claude", "agents")]]) {
    for (const f of names(dir, ".md")) out.push({ name: f.slice(0, -3), scope, file: join(dir, f) });
  }
  for (const p of plugins.filter((x) => x.enabled)) {
    for (const a of p.agents) out.push({ name: `${p.name}:${a}`, scope: `plugin ${p.id}` });
  }
  return out;
}

/** Server names from the project's .mcp.json (these can be turned off with disabledMcpjsonServers). */
export function readMcpjsonServers(projectDir) {
  return Object.keys(readJson(join(projectDir, ".mcp.json"))?.mcpServers ?? {});
}

// ---------- recommendations ----------

const daysSince = (ts, now) => (ts ? (now - Date.parse(ts)) / DAY : Infinity);

/**
 * Builds the report. Pure: all inputs are passed in, so it is unit-testable.
 * Skills: used by the model -> keep; otherwise "user-invocable-only": it leaves the per-request listing
 * (the same saving as "off") but still works as /name, so a wrong guess costs nothing. Anything first
 * listed within the grace period is "new" and kept. Anything in `keep` (the user turned it back on
 * after an earlier change) is kept for good.
 *
 * `changes` lists what --apply / auto mode writes: {id, kind, label, tokens, key, sub, value}.
 * `manual_steps` lists what only the user can do (most MCP servers): {label, tokens, how}.
 */
export function buildReport({ scan, plugins = [], agents = [], settings = { skillOverrides: {} },
  mcpjsonServers = [], keep = [], now = Date.now(), days = DEFAULTS.days, grace = DEFAULTS.grace, project = "" }) {
  const spanDays = scan.oldest && scan.newest ? (Date.parse(scan.newest) - Date.parse(scan.oldest)) / DAY : 0;
  const enoughHistory = scan.sessions >= DEFAULTS.minSessions && spanDays >= DEFAULTS.minSpanDays;
  const isNew = (key) => daysSince(scan.firstListed[key], now) < grace && spanDays >= grace;
  const kept = new Set(keep);
  // Say "in N days" with the days actually observed, not the window, when the history is shorter.
  const seen = Math.max(1, Math.min(days, Math.round(spanDays)));
  const ownSkill = (n) => n.startsWith(`${SELF_PLUGIN}:`);
  const report = {
    project, window_days: days, observed_days: seen, sessions: scan.sessions, history_days: Math.round(spanDays * 10) / 10,
    enough_history: enoughHistory, listing_found: scan.listed.skills !== null,
    skills: [], plugins: [], mcp: [], agents: [], changes: [], manual_steps: [],
    savings_tokens: 0, manual_tokens: 0,
  };
  const change = (c) => { report.changes.push(c); report.savings_tokens += c.tokens; };

  // Plugins first: a disabled plugin takes its skills with it, so they need no override of their own.
  const disabledPluginNames = new Set();
  for (const p of plugins.filter((x) => x.enabled && x.name !== SELF_PLUGIN)) {
    const prefix = `${p.name}:`;
    const skillUses = Object.entries(scan.usage.skills).filter(([n]) => n.startsWith(prefix))
      .reduce((t, [, r]) => t + r.model + r.user, 0);
    const agentUses = Object.entries(scan.usage.agents).filter(([n]) => n.startsWith(prefix))
      .reduce((t, [, r]) => t + r.calls, 0);
    const mcpUses = Object.entries(scan.usage.mcp).filter(([k]) => k.includes(mcpKey(p.name)))
      .reduce((t, [, r]) => t + r.calls, 0);
    const listedTokens = Object.entries(scan.listed.skills ?? {}).filter(([n]) => n.startsWith(prefix))
      .reduce((t, [, v]) => t + v, 0)
      + Object.entries(scan.listed.agents ?? {}).filter(([n]) => n.startsWith(prefix)).reduce((t, [, v]) => t + v, 0);
    const uses = skillUses + agentUses + mcpUses;
    const id = `plugin:${p.id}`;
    let suggest = "keep", reason = `${uses} use(s) in ${seen} days`;
    if (uses === 0 && kept.has(id)) reason = "you turned it back on";
    else if (uses === 0 && daysSince(p.installedAt, now) < grace) { suggest = "new"; reason = `installed less than ${grace} days ago`; }
    else if (uses === 0 && p.hooks) { suggest = "review"; reason = "no skill/agent/MCP use, but it has hooks that may work in the background"; }
    else if (uses === 0) { suggest = "disable"; reason = `no use in ${seen} days`; }
    report.plugins.push({ id: p.id, scope: p.scope, tokens: listedTokens, uses, hooks: p.hooks, suggest, reason });
    if (suggest === "disable") {
      disabledPluginNames.add(p.name);
      change({ id, kind: "plugin", label: p.id, tokens: listedTokens, key: "enabledPlugins", sub: p.id, value: false });
    }
  }

  for (const [name, tok] of Object.entries(scan.listed.skills ?? {})) {
    const use = scan.usage.skills[name] ?? { model: 0, user: 0, last: null };
    const plugin = name.includes(":") ? name.split(":")[0] : null;
    const id = `skill:${name}`;
    let suggest, reason;
    if (ownSkill(name)) { suggest = "keep"; reason = "used by the context-checkpoint hook"; }
    else if (plugin && disabledPluginNames.has(plugin)) { suggest = "via-plugin"; reason = `plugin ${plugin} is turned off as a whole`; }
    else if (use.model > 0) { suggest = "keep"; reason = `Claude used it ${use.model} time(s)`; }
    else if (kept.has(id)) { suggest = "keep"; reason = "you turned it back on"; }
    else if (isNew(id)) { suggest = "new"; reason = `first listed less than ${grace} days ago`; }
    else if (use.user > 0) { suggest = "user-invocable-only"; reason = `only typed as /${name} (${use.user}x); that keeps working`; }
    else { suggest = "user-invocable-only"; reason = `not used in ${seen} days; /${name} keeps working`; }
    report.skills.push({ name, tokens: tok, model_uses: use.model, user_uses: use.user, last_used: use.last, suggest, reason });
    if (suggest === "user-invocable-only") {
      change({ id, kind: "skill", label: name, tokens: tok, key: "skillOverrides", sub: name, value: suggest });
    }
  }

  const servers = new Set([...Object.keys(scan.listed.mcp ?? {}), ...Object.keys(scan.listed.mcpInstructions ?? {})]);
  const mcpjson = new Map(mcpjsonServers.map((n) => [mcpKey(n), n]));
  for (const key of servers) {
    const l = scan.listed.mcp?.[key] ?? { tools: 0, tokens: 0 };
    const instr = scan.listed.mcpInstructions?.[key];
    const calls = scan.usage.mcp[key]?.calls ?? 0;
    const tok = l.tokens + (instr?.tokens ?? 0);
    const fromPlugin = [...disabledPluginNames].some((n) => key.includes(mcpKey(n)));
    let suggest = "keep", reason = `${calls} tool call(s)`;
    if (fromPlugin) { suggest = "via-plugin"; reason = "its plugin is turned off as a whole"; }
    else if (calls === 0 && kept.has(`mcp:${key}`)) reason = "you turned it back on";
    else if (calls === 0 && isNew(`mcp:${key}`)) { suggest = "new"; reason = `first seen less than ${grace} days ago`; }
    else if (calls === 0) { suggest = "disable"; reason = `no tool call in ${seen} days`; }
    report.mcp.push({ key, server: instr?.name ?? key, tools: l.tools, tokens: tok, calls, suggest, reason });
  }

  // MCP changes. claude.ai connectors can only be turned off all together from a settings file, so
  // that happens only when every listed connector is unused; single ones are left to /mcp.
  const connectors = report.mcp.filter((m) => m.key.startsWith("claude_ai_"));
  const allConnectorsIdle = connectors.length > 0 && connectors.every((m) => m.suggest === "disable")
    && !kept.has("mcp:claude.ai");
  if (allConnectorsIdle) {
    change({ id: "mcp:claude.ai", kind: "mcp", label: `claude.ai connectors (${connectors.map((m) => m.server).join(", ")})`,
      tokens: connectors.reduce((t, m) => t + m.tokens, 0), key: "disableClaudeAiConnectors", sub: null, value: true });
  }
  for (const m of report.mcp.filter((x) => x.suggest === "disable")) {
    if (m.key.startsWith("claude_ai_")) {
      if (!allConnectorsIdle) {
        report.manual_steps.push({ label: m.server, tokens: m.tokens, how: "/mcp -> select it -> Disable (claude.ai connector)" });
      }
    } else if (m.key === "claude-artifacts") {
      change({ id: "mcp:claude-artifacts", kind: "mcp", label: m.server, tokens: m.tokens, key: "enableArtifact", sub: null, value: false });
    } else if (mcpjson.has(m.key)) {
      const name = mcpjson.get(m.key);
      change({ id: `mcp:${m.key}`, kind: "mcp", label: name, tokens: m.tokens, key: "disabledMcpjsonServers", sub: name, value: true });
    } else {
      report.manual_steps.push({ label: m.server, tokens: m.tokens, how: "/mcp -> select it -> Disable" });
    }
  }
  report.manual_tokens = report.manual_steps.reduce((t, s) => t + s.tokens, 0);

  for (const a of agents) {
    if (disabledPluginNames.has(a.name.split(":")[0]) && a.name.includes(":")) continue;
    const calls = scan.usage.agents[a.name]?.calls ?? 0;
    const tok = scan.listed.agents?.[a.name] ?? 0;
    let suggest = "keep";
    if (calls === 0) suggest = isNew(`agent:${a.name}`) ? "new" : "unused";
    report.agents.push({ name: a.name, scope: a.scope, tokens: tok, calls, suggest,
      note: suggest === "unused" ? "report only: move or delete the agent file if you no longer need it" : "" });
  }

  if (!enoughHistory) report.note = `Only ${scan.sessions} session(s) over ${report.history_days} day(s) of history: `
    + "treat zero-use results as weak evidence.";
  return report;
}

// ---------- settings.local.json and state ----------

export const localSettingsPath = (projectDir) => join(projectDir, ".claude", "settings.local.json");

/** {} if missing, null if it exists but is not a JSON object (then nothing is written). */
export function loadLocalSettings(projectDir) {
  const file = localSettingsPath(projectDir);
  if (!existsSync(file)) return {};
  try {
    const v = JSON.parse(readFileSync(file, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

function writeJsonAtomic(file, value) {
  mkdirSync(join(file, ".."), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, file);
}

/** Current value of a change's setting (disabledMcpjsonServers: true if the name is in the list). */
export function getSetting(s, c) {
  if (c.key === "disabledMcpjsonServers") return Array.isArray(s[c.key]) && s[c.key].includes(c.sub) ? true : undefined;
  if (c.sub != null) return s[c.key] && typeof s[c.key] === "object" ? s[c.key][c.sub] : undefined;
  return s[c.key];
}

/** Sets (or, with undefined, removes) a change's setting; empty containers are removed. */
export function setSetting(s, c, v) {
  if (c.key === "disabledMcpjsonServers") {
    const list = (Array.isArray(s[c.key]) ? s[c.key] : []).filter((x) => x !== c.sub);
    if (v === true) list.push(c.sub);
    if (list.length) s[c.key] = list; else delete s[c.key];
  } else if (c.sub != null) {
    const obj = s[c.key] && typeof s[c.key] === "object" ? s[c.key] : {};
    if (v === undefined) delete obj[c.sub]; else obj[c.sub] = v;
    if (Object.keys(obj).length) s[c.key] = obj; else delete s[c.key];
  } else if (v === undefined) delete s[c.key];
  else s[c.key] = v;
}

/** The plugin's data dir: --data, CLAUDE_PLUGIN_DATA, the installed plugin's data dir, else tmp. */
export function auditDataDir({ argv = process.argv, env = process.env, configDir }) {
  const given = [arg(argv, "--data"), env.CLAUDE_PLUGIN_DATA].find(usable);
  if (given) return given;
  const installed = join(configDir, "plugins", "data", "context-checkpoint-context-checkpoint");
  return existsSync(join(configDir, "plugins", "data")) ? installed : join(tmpdir(), "context-checkpoint");
}

// In a subfolder: checkpoint.mjs prunes top-level *.json files older than 7 days.
const stateFile = (dataDir, projectDir) => join(dataDir, "audit", `${encodeProject(projectDir)}.json`);

export function loadState(dataDir, projectDir) {
  const s = readJson(stateFile(dataDir, projectDir));
  return { lastRun: s?.lastRun ?? 0, applied: Array.isArray(s?.applied) ? s.applied : [],
    keep: Array.isArray(s?.keep) ? s.keep : [] };
}

export function saveState(dataDir, projectDir, state) {
  writeJsonAtomic(stateFile(dataDir, projectDir), state);
}

/** An applied change whose setting no longer has our value was reverted by the user: keep it for good. */
export function reconcile(state, local) {
  let changed = false;
  state.applied = state.applied.filter((a) => {
    if (getSetting(local, a) === a.value) return true;
    if (!state.keep.includes(a.id)) state.keep.push(a.id);
    changed = true;
    return false;
  });
  return changed;
}

const matches = (c, wanted) => !wanted?.length || wanted.some((w) => [c.id, c.sub, c.label].includes(w));

/**
 * Writes the report's changes (all, or those named) into settings.local.json and records them.
 * Returns {applied, error}. Writes nothing if settings.local.json does not parse.
 */
export function applyChanges({ projectDir, dataDir, report, only = [], now = Date.now() }) {
  const local = loadLocalSettings(projectDir);
  if (local === null) return { applied: [], error: `${localSettingsPath(projectDir)} is not valid JSON; nothing changed` };
  const state = loadState(dataDir, projectDir);
  reconcile(state, local);
  const done = [];
  for (const c of report.changes) {
    if (!matches(c, only) || state.keep.includes(c.id)) continue;
    const prev = getSetting(local, c);
    if (prev === c.value) continue;                       // already in effect
    setSetting(local, c, c.value);
    const rec = { ...c, prev: prev === undefined ? null : prev, at: new Date(now).toISOString() };
    state.applied = state.applied.filter((a) => a.id !== c.id).concat(rec);
    done.push(rec);
  }
  if (done.length) writeJsonAtomic(localSettingsPath(projectDir), local);
  saveState(dataDir, projectDir, state);
  return { applied: done, error: null };
}

/** Restores the previous values of applied changes (all, or those named) and keeps them on for good. */
export function undoChanges({ projectDir, dataDir, only = [] }) {
  const local = loadLocalSettings(projectDir);
  if (local === null) return { undone: [], error: `${localSettingsPath(projectDir)} is not valid JSON; nothing changed` };
  const state = loadState(dataDir, projectDir);
  reconcile(state, local);
  const undone = state.applied.filter((a) => matches(a, only));
  for (const a of undone) {
    setSetting(local, a, a.prev === null ? undefined : a.prev);
    if (!state.keep.includes(a.id)) state.keep.push(a.id);
  }
  state.applied = state.applied.filter((a) => !undone.includes(a));
  if (undone.length) writeJsonAtomic(localSettingsPath(projectDir), local);
  saveState(dataDir, projectDir, state);
  return { undone, error: null };
}

// ---------- entry points ----------

/**
 * Scans and builds the report. With a dataDir, first notices changes the user reverted by hand (they
 * join `keep`), and adds `applied` / `kept` to the report.
 */
export function runAudit({ projectDir, configDir, dataDir = null, days = DEFAULTS.days, grace = DEFAULTS.grace,
  now = Date.now() }) {
  let state = { applied: [], keep: [] };
  if (dataDir) {
    state = loadState(dataDir, projectDir);
    const local = loadLocalSettings(projectDir);
    if (local && reconcile(state, local)) saveState(dataDir, projectDir, state);
  }
  const since = now - days * DAY;
  const dir = findTranscriptDir(projectDir, configDir);
  const scan = scanSessions(dir ? listSessions(dir, since) : [], since);
  const settings = readSettings(projectDir, configDir);
  const plugins = readPlugins(projectDir, configDir, settings);
  const agents = readCustomAgents(projectDir, configDir, plugins);
  const report = buildReport({ scan, plugins, agents, settings, mcpjsonServers: readMcpjsonServers(projectDir),
    keep: state.keep, now, days, grace, project: projectDir });
  // An applied change can still show up when the newest skill listing predates it: list it once, as applied.
  const appliedIds = new Set(state.applied.map((a) => a.id));
  report.changes = report.changes.filter((c) => !appliedIds.has(c.id));
  report.savings_tokens = report.changes.reduce((t, c) => t + c.tokens, 0);
  report.applied = state.applied.map(({ id, kind, label, tokens, at }) => ({ id, kind, label, tokens, at }));
  report.kept = state.keep;
  return report;
}

const k = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const MAX_ROWS = 15;                 // per section; the hook output cap is 10,000 characters
const CMD = "/context-checkpoint:audit";
const FOOTER = "context-checkpoint · shown to you only, nothing sent to Claude (0 tokens)";

const ACTIONS = {
  skillOverrides: "hide from Claude, /name still works",
  enabledPlugins: "disable plugin here",
  enableArtifact: "disable server here",
  disableClaudeAiConnectors: "disable all connectors here",
  disabledMcpjsonServers: "disable .mcp.json server here",
};

const projectName = (p) => String(p).split(/[\\/]/).filter(Boolean).pop() ?? String(p);

/**
 * The report as the user sees it: summary first, then only what can be acted on, then the commands.
 * `viaHook` adds the footer saying nothing was sent to Claude. `style` comes from makeStyle().
 */
export function formatText(r, { viaHook = false, style = makeStyle({ color: false }) } = {}) {
  const S = style;
  const tok = (n) => S.bold(`~${k(n)}`);
  const L = [];
  L.push(S.head(ICON.title, S.cyan, "Context audit", S.bold(projectName(r.project))));
  L.push(`  ${S.dim(`${r.project} · ${plural(r.sessions, "session")} over ${r.history_days} days · window ${r.window_days} days`)}`);
  if (r.note) L.push("", `  ${S.yellow(`${ICON.warn} Note:`)} ${r.note}`);
  if (!r.listing_found) L.push("", `  ${S.yellow(`${ICON.warn}`)} No skill listing found in the transcripts yet: skill sizes are unknown.`);

  if (r.changes.length) {
    L.push("", S.head(ICON.warn, S.yellow, "Unused here, can be turned off", plural(r.changes.length, "item"),
      `${tok(r.savings_tokens)} tokens per request`));
    L.push(...table(r.changes.map((c) => [c.kind, c.label, `~${k(c.tokens)}`, ACTIONS[c.key] ?? c.key]),
      ["KIND", "NAME", "TOKENS", "ACTION"], S, { paint: [S.dim, S.bold, S.yellow, S.dim], max: MAX_ROWS }));
  }
  if (r.manual_steps.length) {
    L.push("", S.head(ICON.err, S.red, "Unused, only you can turn these off", plural(r.manual_steps.length, "item"),
      `${tok(r.manual_tokens)} tokens per request`));
    L.push(...table(r.manual_steps.map((m) => ["mcp", m.label, `~${k(m.tokens)}`, m.how]),
      ["KIND", "NAME", "TOKENS", "HOW"], S, { paint: [S.dim, S.bold, S.red, S.cyan], max: MAX_ROWS }));
  }
  if (r.applied?.length) {
    const saved = r.applied.reduce((t, a) => t + a.tokens, 0);
    L.push("", S.head(ICON.ok, S.green, "Already turned off by the audit", plural(r.applied.length, "item"),
      `${tok(saved)} tokens per request saved`));
    L.push(...table(r.applied.map((a) => [a.label, `~${k(a.tokens)}`, String(a.at).slice(0, 10)]),
      ["NAME", "TOKENS", "SINCE"], S, { paint: [S.bold, S.green, S.dim], max: MAX_ROWS }));
  }

  const inUse = [
    [r.skills.filter((x) => ["keep", "new"].includes(x.suggest)).length, "skill"],
    [r.plugins.filter((x) => ["keep", "new"].includes(x.suggest)).length, "plugin"],
    [r.mcp.filter((x) => ["keep", "new"].includes(x.suggest)).length, "MCP server"],
  ].filter(([n]) => n > 0).map(([n, w]) => plural(n, w));
  const review = r.plugins.filter((p) => p.suggest === "review").map((p) => p.id);
  const info = [];
  if (inUse.length) info.push(`${S.green(ICON.info)} Kept (in use or new): ${inUse.join(", ")}`);
  if (review.length) info.push(`${S.yellow(ICON.info)} Unused but has hooks, left on: ${review.join(", ")}`);
  if (r.kept?.length) info.push(`${S.cyan(ICON.undo)} Kept on because you turned them back on: ${r.kept.map((id) => id.replace(/^\w+:/, "")).join(", ")}`);
  if (!r.changes.length && !r.manual_steps.length) info.push(`${S.green(ICON.ok)} ${S.green("Nothing unused to turn off.")}`);
  if (info.length) L.push("", ...info);

  const cmds = [];
  if (r.changes.length) cmds.push([`${CMD} apply [name ...]`, "turn off all, or only the named items"]);
  if (r.applied?.length) cmds.push([`${CMD} undo [name ...]`, "turn them back on (kept on from then)"]);
  cmds.push([`${CMD} 60`, `look back 60 days instead of ${r.window_days}`]);
  const w = Math.max(...cmds.map(([c]) => c.length));
  L.push("", S.head(ICON.arrow, S.blue, "Commands"));
  for (const [c, d] of cmds) L.push(`    ${S.cyan(c.padEnd(w))}   ${S.dim(d)}`);
  if (viaHook) L.push("", S.dim(FOOTER));
  return L.join("\n");
}

/** One-screen result of apply / undo. */
export function formatResult(kind, res, { viaHook = false, style = makeStyle({ color: false }) } = {}) {
  const S = style;
  const items = kind === "apply" ? res.applied : res.undone;
  const L = [];
  if (res.error) L.push(S.head(ICON.err, S.red, `Context audit · ${kind} failed`), `  ${res.error}. Nothing changed.`);
  else if (!items.length) {
    L.push(S.head(ICON.info, S.dim, `Context audit · ${kind}`),
      `  ${kind === "apply" ? "Nothing to turn off." : "Nothing to turn back on."}`);
  } else {
    const tok = items.reduce((t, a) => t + a.tokens, 0);
    L.push(kind === "apply"
      ? S.head(ICON.ok, S.green, `Turned off ${plural(items.length, "item")}`, `${S.bold(`~${k(tok)}`)} tokens per request saved`)
      : S.head(ICON.undo, S.cyan, `Turned back on ${plural(items.length, "item")}`, "they stay on from now on"));
    L.push(...table(items.map((a) => [a.kind ?? "", a.label, `~${k(a.tokens)}`]), ["KIND", "NAME", "TOKENS"], S,
      { paint: [S.dim, S.bold, kind === "apply" ? S.green : S.cyan], max: MAX_ROWS }));
    L.push("", `  ${S.dim(ICON.tip)} Takes effect in the ${S.bold("next session")} (/clear or restart)`,
      `  ${S.dim(ICON.tip)} This project only: ${S.dim(".claude/settings.local.json")}`);
    if (kind === "apply") L.push(`  ${S.dim(ICON.tip)} Undo: ${S.cyan(`${CMD} undo [name ...]`)}`);
  }
  if (viaHook) L.push("", S.dim(FOOTER));
  return L.join("\n");
}

/**
 * Typed `/context-checkpoint:audit [days | apply [names] | undo [names]]`, seen by the UserPromptSubmit
 * hook before the prompt is expanded. Runs the audit locally and blocks the prompt: the `reason` is shown
 * to the user and is not added to Claude's context, so the command costs no tokens and no model turn.
 * Returns null for any other prompt.
 */
export const AUDIT_PROMPT = /^\s*\/context-checkpoint:audit(?:\s+([\s\S]*))?$/;

export function promptCommand(data, { env = process.env, argv = process.argv, now = Date.now() } = {}) {
  const m = AUDIT_PROMPT.exec(String(data?.prompt ?? ""));
  if (!m) return null;
  let text;
  try {
    const words = (m[1] ?? "").trim().split(/\s+/).filter(Boolean);
    const projectDir = env.CLAUDE_PROJECT_DIR || data.cwd || process.cwd();
    const configDir = env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
    const dataDir = auditDataDir({ argv, env, configDir });
    const cfg = readHookConfig(env);
    const fmt = { viaHook: true, style: makeStyle({ env }) };
    if (words[0] === "undo") {
      text = formatResult("undo", undoChanges({ projectDir, dataDir, only: words.slice(1) }), fmt);
    } else {
      const days = Number(words[0]) >= 1 ? Math.min(Math.round(Number(words[0])), 365) : cfg.days;
      const report = runAudit({ projectDir, configDir, dataDir, days, now });
      text = words[0] === "apply"
        ? formatResult("apply", applyChanges({ projectDir, dataDir, report, only: words.slice(1), now }), fmt)
        : formatText(report, fmt);
    }
  } catch (e) {
    const S = makeStyle({ env });
    text = `${S.head(ICON.err, S.red, "Context audit failed")}\n  ${e?.message ?? e}. Nothing changed.`;
  }
  return { decision: "block", reason: text,
    hookSpecificOutput: { hookEventName: "UserPromptSubmit", suppressOriginalPrompt: true } };
}

function arg(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

/** Values after a flag up to the next --flag: `--undo a b --text` -> ["a", "b"]. */
function argList(argv, name) {
  const i = argv.indexOf(name);
  if (i < 0) return null;
  const out = [];
  for (const v of argv.slice(i + 1)) { if (v.startsWith("--")) break; out.push(v); }
  return out;
}

function usable(p) {
  return typeof p === "string" && p !== "" && !p.includes("${");
}

export function readHookConfig(env = process.env) {
  const get = (key) => env[`CLAUDE_PLUGIN_OPTION_${key.toUpperCase()}`] ?? env[`CLAUDE_PLUGIN_OPTION_${key}`];
  const mode = String(get("audit_mode") ?? "").trim().toLowerCase();
  const raw = get("audit_every_days");
  const every = raw === undefined || raw === "" || !Number.isFinite(Number(raw)) ? DEFAULTS.everyDays : Number(raw);
  const rawDays = Number(get("audit_window_days"));
  // Below 7 days a monthly task looks unused; above ~30 the transcripts are usually deleted anyway.
  const days = Number.isFinite(rawDays) && rawDays >= 7 ? Math.min(Math.round(rawDays), 365) : DEFAULTS.days;
  return { mode: ["auto", "remind", "off"].includes(mode) ? mode : DEFAULTS.mode, everyDays: every, days };
}

function topList(items, S, n = 5) {
  const sorted = [...items].sort((a, b) => b.tokens - a.tokens);
  const head = sorted.slice(0, n).map((x) => `${x.label} ${S.dim(`~${k(x.tokens)}`)}`).join(S.dim(" · "));
  return sorted.length > n ? `${head}${S.dim(`, +${sorted.length - n} more`)}` : head;
}

/**
 * SessionStart(startup): at most once every `audit_every_days` per project.
 *   auto (default): with enough history, apply the changes, then tell the user what and how to undo.
 *   remind: one line if the unused items cost 500+ tokens per request; changes nothing.
 * Uses `systemMessage` (shown to the user, not added to Claude's context), so it costs no tokens.
 */
export function hookRun(data, { env = process.env, argv = process.argv, now = Date.now(), audit = runAudit } = {}) {
  if (data?.hook_event_name !== "SessionStart" || data.source !== "startup") return null;
  const cfg = readHookConfig(env);
  if (cfg.mode === "off" || !(cfg.everyDays > 0)) return null;
  const projectDir = env.CLAUDE_PROJECT_DIR || data.cwd;
  if (!projectDir) return null;
  const configDir = env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const dataDir = auditDataDir({ argv, env, configDir });

  const state = loadState(dataDir, projectDir);
  if (now - state.lastRun < cfg.everyDays * DAY) return null;
  state.lastRun = now;                                // saved first: a slow or failed scan is not retried
  saveState(dataDir, projectDir, state);              // on every startup

  const r = audit({ projectDir, configDir, dataDir, now, days: cfg.days });
  if (!r.enough_history) return null;
  const S = makeStyle({ env });
  const tip = (s) => `  ${S.dim(ICON.tip)} ${s}`;
  const msgs = [];
  if (cfg.mode === "auto") {
    const { applied, error } = applyChanges({ projectDir, dataDir, report: r, now });
    if (error) msgs.push(`${S.head(ICON.err, S.red, "Context audit")} ${error}.`);
    else if (applied.length) {
      const saved = applied.reduce((t, a) => t + a.tokens, 0);
      const skills = applied.some((a) => a.kind === "skill");
      msgs.push(S.head(ICON.ok, S.green, "Context audit", `turned off ${plural(applied.length, "item")} unused here for `
        + `${r.observed_days} days`, `${S.bold(`~${k(saved)}`)} tokens per request saved`),
      tip(topList(applied, S)),
      tip(`${skills ? "Skills still work as /name. " : ""}Takes effect in the next session. Undo: ${S.cyan(`${CMD} undo`)}`));
    }
    if (r.manual_tokens >= DEFAULTS.minSavings) {
      msgs.push(S.head(ICON.warn, S.yellow, "Still unused", `${S.bold(`~${k(r.manual_tokens)}`)} tokens per request`,
        `turn off with ${S.cyan("/mcp")}`), tip(topList(r.manual_steps, S)));
    }
  } else {
    const total = r.savings_tokens + r.manual_tokens;
    if (total >= DEFAULTS.minSavings) {
      msgs.push(S.head(ICON.warn, S.yellow, "Context audit", `${r.changes.length + r.manual_steps.length} skill/plugin/MCP `
        + `item(s) unused here for ${r.observed_days ?? r.window_days} days`, `${S.bold(`~${k(total)}`)} tokens in every request`),
      tip(`Review: ${S.cyan(CMD)}`));
    }
  }
  return msgs.length ? { systemMessage: msgs.join("\n") } : null;
}

function main() {
  const argv = process.argv;
  if (argv.includes("--hook")) {
    let raw = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => { raw += c; });
    process.stdin.on("end", () => {
      try {
        const out = hookRun(JSON.parse(raw));
        if (out) process.stdout.write(JSON.stringify(out));
      } catch { /* the audit must never break the session */ }
      process.exitCode = 0;
    });
    return;
  }
  const projectDir = resolve(arg(argv, "--project") ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd());
  const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const dataDir = auditDataDir({ argv, env: process.env, configDir });
  const days = Number(arg(argv, "--days")) || DEFAULTS.days;
  const grace = Number(arg(argv, "--grace")) || DEFAULTS.grace;
  const text = argv.includes("--text");
  const out = (obj, line) => process.stdout.write(text ? `${line}\n` : `${JSON.stringify(obj, null, 1)}\n`);
  // Claude runs this through Bash (no TTY): plain text, no escape codes in its context.
  const fmt = { style: makeStyle({ color: Boolean(process.stdout.isTTY) && !process.env.NO_COLOR }) };

  const undo = argList(argv, "--undo");
  if (undo) {
    const res = undoChanges({ projectDir, dataDir, only: undo });
    out(res, formatResult("undo", res, fmt));
    return;
  }
  const report = runAudit({ projectDir, configDir, dataDir, days, grace });
  const apply = argList(argv, "--apply");
  if (apply) {
    const res = applyChanges({ projectDir, dataDir, report, only: apply });
    out(res, formatResult("apply", res, fmt));
    return;
  }
  out(report, formatText(report, fmt));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
