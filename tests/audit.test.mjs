// Run: node --test tests/
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { applyChanges, buildReport, encodeProject, hookRun, loadState, mcpKey, parseListing, promptCommand, readHookConfig, runAudit, scanSessions,
  serverOfTool, undoChanges } from "../scripts/audit.mjs";
import { stripAnsi } from "../scripts/style.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "audit.mjs");
const DAY = 24 * 3600 * 1000;
const NOW = Date.parse("2026-12-11T12:00:00Z");
const iso = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();

const LISTING = [
  "- used-skill: Something Claude calls.",
  "- typed-skill: Something the user types.",
  "- idle-skill: Never used at all, with a long description that",
  "  continues on a second line.",
  "- myplug:helper: A plugin skill with a colon in its name.",
  "- context-checkpoint:checkpoint: Our own skill.",
].join("\n");

const line = (o) => `${JSON.stringify(o)}\n`;
const listing = (ts, content = LISTING, isInitial = true) =>
  line({ type: "attachment", timestamp: ts, attachment: { type: "skill_listing", content, isInitial } });
const toolUse = (ts, name, input = {}) =>
  line({ type: "assistant", timestamp: ts, message: { content: [{ type: "tool_use", id: "x", name, input }] } });
const typed = (ts, cmd) => line({ type: "user", timestamp: ts,
  message: { role: "user", content: `<command-name>/${cmd}</command-name>\n<command-args></command-args>` } });

/** A fake ~/.claude with one project and N sessions spread over `spanDays`. */
function sandbox({ sessions = 6, spanDays = 20, extra = "" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cc-audit-"));
  const project = join(root, "proj");
  const cfg = join(root, "cfg");
  const tdir = join(cfg, "projects", encodeProject(project));
  mkdirSync(tdir, { recursive: true });
  mkdirSync(project);
  for (let i = 0; i < sessions; i++) {
    const ago = spanDays - (i * spanDays) / (sessions - 1);
    let body = listing(iso(ago));
    if (i === 1) body += toolUse(iso(ago), "Skill", { skill: "used-skill" }) + typed(iso(ago), "typed-skill");
    body += line({ type: "attachment", timestamp: iso(ago), attachment: { type: "deferred_tools_delta",
      addedNames: ["mcp__idle_srv__a", "mcp__idle_srv__b", "mcp__busy__a", "CronCreate"] } });
    body += line({ type: "attachment", timestamp: iso(ago), attachment: { type: "mcp_instructions_delta",
      addedNames: ["idle srv"], addedBlocks: ["## idle srv\nLong server instructions here."] } });
    if (i === sessions - 1) body += extra + toolUse(iso(ago), "mcp__busy__a");
    const file = join(tdir, `s${i}.jsonl`);
    writeFileSync(file, body);
    const t = new Date(NOW - ago * DAY);
    utimesSync(file, t, t);   // the newest session is picked by modification time
  }
  return { root, project, cfg, tdir };
}

test("helpers: path encoding, MCP names, listing parse with colons and continuation lines", () => {
  assert.equal(encodeProject("D:\\CodeSource\\ai-engineer-roadmap"), "D--CodeSource-ai-engineer-roadmap");
  assert.equal(mcpKey("claude.ai Google Calendar"), "claude_ai_Google_Calendar");
  assert.equal(serverOfTool("mcp__claude_ai_Claude_Docs__batch"), "claude_ai_Claude_Docs");
  assert.equal(serverOfTool("Bash"), null);
  const p = parseListing(LISTING);
  assert.deepEqual(Object.keys(p), ["used-skill", "typed-skill", "idle-skill", "myplug:helper", "context-checkpoint:checkpoint"]);
  assert.ok(p["idle-skill"] > p["used-skill"], "continuation line counted");
});

test("audit: model-used skills kept, typed or idle ones moved to user-invocable-only, own skill kept", () => {
  const sb = sandbox();
  const r = runAudit({ projectDir: sb.project, configDir: sb.cfg, now: NOW });
  const by = Object.fromEntries(r.skills.map((s) => [s.name, s]));
  assert.equal(r.enough_history, true);
  assert.equal(by["used-skill"].suggest, "keep");
  assert.equal(by["typed-skill"].suggest, "user-invocable-only");
  assert.equal(by["typed-skill"].user_uses, 1);
  assert.equal(by["idle-skill"].suggest, "user-invocable-only");
  assert.equal(by["context-checkpoint:checkpoint"].suggest, "keep");
  const skillChanges = r.changes.filter((c) => c.key === "skillOverrides");
  assert.deepEqual(skillChanges.map((c) => c.sub).sort(), ["idle-skill", "myplug:helper", "typed-skill"]);
  assert.ok(skillChanges.every((c) => c.value === "user-invocable-only"));
});

test("audit: MCP server with no calls is flagged with instructions counted; a used one is kept", () => {
  const sb = sandbox();
  const r = runAudit({ projectDir: sb.project, configDir: sb.cfg, now: NOW });
  const idle = r.mcp.find((m) => m.server === "idle srv");
  const busy = r.mcp.find((m) => m.server === "busy");
  assert.equal(idle.suggest, "disable");
  assert.equal(idle.tools, 2);
  assert.ok(idle.tokens > 5, "tool names + instructions");
  assert.equal(busy.suggest, "keep");
  assert.deepEqual(r.manual_steps.map((m) => m.label), ["idle srv"], "not in .mcp.json: only the user can turn it off");
  assert.equal(r.manual_tokens, idle.tokens);
});

test("audit: a skill first listed within the grace period is 'new', not flagged", () => {
  const sb = sandbox({ extra: listing(iso(1), "- fresh-skill: Just installed.", false) });
  const r = runAudit({ projectDir: sb.project, configDir: sb.cfg, now: NOW });
  assert.equal(r.skills.find((s) => s.name === "fresh-skill").suggest, "new");
});

test("audit: short history is reported as weak evidence", () => {
  const sb = sandbox({ sessions: 2, spanDays: 2 });
  const r = runAudit({ projectDir: sb.project, configDir: sb.cfg, now: NOW });
  assert.equal(r.enough_history, false);
  assert.match(r.note, /weak evidence/);
});

test("audit: unused plugin -> disable (its skills follow it); hooks-only plugin -> review; self never", () => {
  const scan = scanSessions([], 0);
  scan.listed.skills = { "idleplug:a": 50, "hookplug:b": 30, "context-checkpoint:checkpoint": 90 };
  scan.oldest = iso(20); scan.newest = iso(0); scan.sessions = 9;
  const plugins = [
    { id: "idleplug@m", name: "idleplug", scope: "user", enabled: true, installedAt: iso(60), hooks: false, agents: [] },
    { id: "hookplug@m", name: "hookplug", scope: "user", enabled: true, installedAt: iso(60), hooks: true, agents: [] },
    { id: "offplug@m", name: "offplug", scope: "user", enabled: false, installedAt: iso(60), hooks: false, agents: [] },
    { id: "context-checkpoint@context-checkpoint", name: "context-checkpoint", scope: "local", enabled: true,
      installedAt: iso(60), hooks: true, agents: [] },
  ];
  const r = buildReport({ scan, plugins, now: NOW });
  assert.deepEqual(r.plugins.map((p) => [p.id, p.suggest]), [["idleplug@m", "disable"], ["hookplug@m", "review"]]);
  assert.deepEqual(r.changes.map((c) => [c.key, c.sub, c.value]),
    [["enabledPlugins", "idleplug@m", false], ["skillOverrides", "hookplug:b", "user-invocable-only"]]);
  assert.equal(r.skills.find((s) => s.name === "idleplug:a").suggest, "via-plugin");
  assert.equal(r.savings_tokens, 80);
});

test("audit: entries older than the window are ignored", () => {
  const sb = sandbox({ spanDays: 60 });
  const r = runAudit({ projectDir: sb.project, configDir: sb.cfg, days: 30, now: NOW });
  // The only Skill call happened ~48 days ago, outside the 30-day window.
  assert.equal(r.skills.find((s) => s.name === "used-skill").suggest, "user-invocable-only");
});


const readLocal = (project) => JSON.parse(readFileSync(join(project, ".claude", "settings.local.json"), "utf8"));
const writeLocal = (project, obj) => {
  mkdirSync(join(project, ".claude"), { recursive: true });
  writeFileSync(join(project, ".claude", "settings.local.json"), typeof obj === "string" ? obj : JSON.stringify(obj));
};

test("MCP changes: artifacts and all-idle connectors via settings, .mcp.json servers listed, others manual", () => {
  const scan = scanSessions([], 0);
  scan.oldest = iso(20); scan.newest = iso(0); scan.sessions = 9;
  scan.listed.skills = {};
  scan.listed.mcp = { "claude-artifacts": { tools: 1, tokens: 40 }, claude_ai_Docs: { tools: 2, tokens: 30 },
    claude_ai_Cal: { tools: 2, tokens: 20 }, local_db: { tools: 3, tokens: 25 }, other: { tools: 1, tokens: 10 } };
  const r = buildReport({ scan, mcpjsonServers: ["local db"], now: NOW });
  assert.deepEqual(r.changes.map((c) => [c.key, c.sub, c.value]), [
    ["disableClaudeAiConnectors", null, true], ["enableArtifact", null, false],
    ["disabledMcpjsonServers", "local db", true]]);
  assert.equal(r.changes[0].tokens, 50);
  assert.deepEqual(r.manual_steps.map((m) => m.label), ["other"]);

  scan.usage.mcp.claude_ai_Docs = { calls: 2 };   // one connector used: the idle one is left to /mcp
  const r2 = buildReport({ scan, now: NOW });
  assert.ok(!r2.changes.some((c) => c.key === "disableClaudeAiConnectors"));
  assert.ok(r2.manual_steps.some((m) => m.label === "claude_ai_Cal"));
});

test("apply: merges into settings.local.json, keeps other keys, records previous values, is idempotent", () => {
  const sb = sandbox();
  const data = join(sb.root, "data");
  writeLocal(sb.project, { permissions: { allow: ["Bash(ls)"] }, skillOverrides: { "idle-skill": "on" } });
  const report = runAudit({ projectDir: sb.project, configDir: sb.cfg, dataDir: data, now: NOW });
  const res = applyChanges({ projectDir: sb.project, dataDir: data, report, now: NOW });
  assert.equal(res.error, null);
  assert.equal(res.applied.length, 3);
  const local = readLocal(sb.project);
  assert.deepEqual(local.permissions, { allow: ["Bash(ls)"] });
  assert.equal(local.skillOverrides["idle-skill"], "user-invocable-only");
  assert.equal(local.skillOverrides["typed-skill"], "user-invocable-only");
  const state = loadState(data, sb.project);
  assert.equal(state.applied.find((a) => a.sub === "idle-skill").prev, "on");
  assert.equal(state.applied.find((a) => a.sub === "typed-skill").prev, null);

  const again = applyChanges({ projectDir: sb.project, dataDir: data, report, now: NOW });
  assert.equal(again.applied.length, 0, "already in effect");
  const r2 = runAudit({ projectDir: sb.project, configDir: sb.cfg, dataDir: data, now: NOW });
  assert.equal(r2.applied.length, 3);
});

test("apply only the named items; undo by name restores the old value and keeps it on for good", () => {
  const sb = sandbox();
  const data = join(sb.root, "data");
  writeLocal(sb.project, { skillOverrides: { "idle-skill": "on" } });
  const report = runAudit({ projectDir: sb.project, configDir: sb.cfg, dataDir: data, now: NOW });
  const res = applyChanges({ projectDir: sb.project, dataDir: data, report, only: ["idle-skill", "typed-skill"], now: NOW });
  assert.deepEqual(res.applied.map((a) => a.sub).sort(), ["idle-skill", "typed-skill"]);

  const u = undoChanges({ projectDir: sb.project, dataDir: data, only: ["idle-skill"] });
  assert.deepEqual(u.undone.map((a) => a.sub), ["idle-skill"]);
  assert.equal(readLocal(sb.project).skillOverrides["idle-skill"], "on");

  const r = runAudit({ projectDir: sb.project, configDir: sb.cfg, dataDir: data, now: NOW });
  assert.equal(r.skills.find((s) => s.name === "idle-skill").reason, "you turned it back on");
  assert.deepEqual(r.kept, ["skill:idle-skill"]);
  applyChanges({ projectDir: sb.project, dataDir: data, report: r, now: NOW });
  assert.equal(readLocal(sb.project).skillOverrides["idle-skill"], "on", "never changed again");

  undoChanges({ projectDir: sb.project, dataDir: data });   // undo all: removes keys that did not exist before
  const local = readLocal(sb.project);
  assert.equal(local.skillOverrides["typed-skill"], undefined);
  assert.equal(local.skillOverrides["myplug:helper"], undefined);
});

test("reconcile: a change the user reverted by hand joins keep and is not made again", () => {
  const sb = sandbox();
  const data = join(sb.root, "data");
  const report = runAudit({ projectDir: sb.project, configDir: sb.cfg, dataDir: data, now: NOW });
  applyChanges({ projectDir: sb.project, dataDir: data, report, now: NOW });
  const local = readLocal(sb.project);
  delete local.skillOverrides["typed-skill"];
  writeLocal(sb.project, local);

  const r = runAudit({ projectDir: sb.project, configDir: sb.cfg, dataDir: data, now: NOW });
  assert.ok(r.kept.includes("skill:typed-skill"));
  assert.ok(!r.applied.some((a) => a.id === "skill:typed-skill"));
  assert.ok(!r.changes.some((c) => c.id === "skill:typed-skill"));
  applyChanges({ projectDir: sb.project, dataDir: data, report, now: NOW });   // even with the old report
  assert.equal(readLocal(sb.project).skillOverrides["typed-skill"], undefined);
});

test(".mcp.json server: added to disabledMcpjsonServers, undo removes it; bad settings JSON writes nothing", () => {
  const sb = sandbox();
  const data = join(sb.root, "data");
  writeFileSync(join(sb.project, ".mcp.json"), JSON.stringify({ mcpServers: { "idle srv": { command: "x" } } }));
  writeLocal(sb.project, { disabledMcpjsonServers: ["old"] });
  const report = runAudit({ projectDir: sb.project, configDir: sb.cfg, dataDir: data, now: NOW });
  assert.equal(report.manual_steps.length, 0);
  applyChanges({ projectDir: sb.project, dataDir: data, report, only: ["idle srv"], now: NOW });
  assert.deepEqual(readLocal(sb.project).disabledMcpjsonServers, ["old", "idle srv"]);
  undoChanges({ projectDir: sb.project, dataDir: data });
  assert.deepEqual(readLocal(sb.project).disabledMcpjsonServers, ["old"]);

  writeLocal(sb.project, "{ not json");
  const bad = applyChanges({ projectDir: sb.project, dataDir: data, report, now: NOW });
  assert.match(bad.error, /not valid JSON/);
  assert.equal(readFileSync(join(sb.project, ".claude", "settings.local.json"), "utf8"), "{ not json");
});

test("hook auto (default): applies once per period at startup, tells the user, systemMessage only", () => {
  const sb = sandbox();
  const data = { hook_event_name: "SessionStart", source: "startup", cwd: sb.project };
  const env = { CLAUDE_CONFIG_DIR: sb.cfg, CLAUDE_PROJECT_DIR: sb.project };
  const argv = ["node", "x", "--data", join(sb.root, "data")];

  assert.equal(hookRun({ ...data, source: "clear" }, { env, argv, now: NOW }), null);
  const first = hookRun(data, { env, argv, now: NOW });
  assert.match(stripAnsi(first.systemMessage), /turned off 3 items.*20 days.*Skills still work as \/name.*Undo: \/context-checkpoint:audit undo/s);
  assert.equal(first.hookSpecificOutput, undefined, "nothing added to Claude's context");
  assert.equal(readLocal(sb.project).skillOverrides["idle-skill"], "user-invocable-only");
  assert.equal(hookRun(data, { env, argv, now: NOW + DAY }), null, "throttled");
  assert.equal(hookRun(data, { env, argv, now: NOW + 8 * DAY }), null, "due again, nothing new to do");
});

test("hook: off, short history, and remind mode change nothing", () => {
  const sb = sandbox();
  const data = { hook_event_name: "SessionStart", source: "startup", cwd: sb.project };
  const env = { CLAUDE_CONFIG_DIR: sb.cfg, CLAUDE_PROJECT_DIR: sb.project };
  const argv = ["node", "x", "--data", join(sb.root, "data")];
  assert.equal(hookRun(data, { env: { ...env, CLAUDE_PLUGIN_OPTION_AUDIT_MODE: "off" }, argv, now: NOW }), null);
  assert.equal(hookRun(data, { env: { ...env, CLAUDE_PLUGIN_OPTION_AUDIT_EVERY_DAYS: "0" }, argv, now: NOW }), null);

  const short = sandbox({ sessions: 2, spanDays: 2 });
  assert.equal(hookRun({ ...data, cwd: short.project }, { env: { CLAUDE_CONFIG_DIR: short.cfg }, argv, now: NOW }), null);
  assert.ok(!existsSync(join(short.project, ".claude")));

  const remind = { ...env, CLAUDE_PLUGIN_OPTION_AUDIT_MODE: "remind" };
  const fake = () => ({ enough_history: true, savings_tokens: 900, manual_tokens: 300, window_days: 30,
    changes: [{}, {}], manual_steps: [{}] });
  const msg = hookRun(data, { env: remind, argv, now: NOW, audit: fake });
  assert.match(stripAnsi(msg.systemMessage), /3 skill\/plugin\/MCP item\(s\).*1\.2k tokens.*\/context-checkpoint:audit/s);
  assert.ok(!existsSync(join(sb.project, ".claude")), "remind writes no settings");
  const small = () => ({ ...fake(), savings_tokens: 100, manual_tokens: 0 });
  assert.equal(hookRun(data, { env: remind, argv, now: NOW + 30 * DAY, audit: small }), null);
});

test("CLI: --text report, --apply, --undo, and --hook never fails on bad input", () => {
  const sb = sandbox();
  const env = { ...process.env, CLAUDE_CONFIG_DIR: sb.cfg, CLAUDE_PLUGIN_DATA: join(sb.root, "data") };
  const run = (...a) => spawnSync("node", [SCRIPT, "--project", sb.project, ...a], { env, encoding: "utf8" });
  const text = run("--text");
  assert.equal(text.status, 0);
  assert.match(text.stdout, /Unused here, can be turned off · 3 items · ~\d+ tokens per request/);
  assert.doesNotMatch(text.stdout, /\x1b\[/, "no escape codes when stdout is not a terminal");
  assert.match(run("--apply", "idle-skill", "--text").stdout, /Turned off 1 item · ~\d+ tokens per request saved/);
  const after = run("--text").stdout;
  assert.match(after, /Already turned off by the audit · 1 item/);
  assert.doesNotMatch(after, /skill\s+idle-skill/, "an applied item is listed once, as applied");
  assert.match(run("--undo", "--text").stdout, /Turned back on 1 item/);
  assert.equal(readLocal(sb.project).skillOverrides, undefined);
  const hook = spawnSync("node", [SCRIPT, "--hook"], { env, input: "not json", encoding: "utf8" });
  assert.equal(hook.status, 0);
  assert.equal(hook.stdout, "");
});

test("hook config: audit_window_days is passed to the audit, clamped to 7..365, bad values give 30", () => {
  assert.deepEqual(readHookConfig({}), { mode: "auto", everyDays: 7, days: 30 });
  assert.equal(readHookConfig({ CLAUDE_PLUGIN_OPTION_AUDIT_WINDOW_DAYS: "14" }).days, 14);
  assert.equal(readHookConfig({ CLAUDE_PLUGIN_OPTION_AUDIT_WINDOW_DAYS: "3" }).days, 30);
  assert.equal(readHookConfig({ CLAUDE_PLUGIN_OPTION_AUDIT_WINDOW_DAYS: "abc" }).days, 30);
  assert.equal(readHookConfig({ CLAUDE_PLUGIN_OPTION_AUDIT_WINDOW_DAYS: "900" }).days, 365);

  const sb = sandbox();
  const data = { hook_event_name: "SessionStart", source: "startup", cwd: sb.project };
  const env = { CLAUDE_CONFIG_DIR: sb.cfg, CLAUDE_PROJECT_DIR: sb.project, CLAUDE_PLUGIN_OPTION_AUDIT_WINDOW_DAYS: "45" };
  let got;
  hookRun(data, { env, argv: ["node", "x", "--data", join(sb.root, "data")], now: NOW,
    audit: (o) => { got = o.days; return { enough_history: false }; } });
  assert.equal(got, 45);
});

test("typed /context-checkpoint:audit is handled locally and blocked: shown to the user, 0 tokens", () => {
  const sb = sandbox();
  const env = { CLAUDE_CONFIG_DIR: sb.cfg, CLAUDE_PROJECT_DIR: sb.project };
  const argv = ["node", "x", "--data", join(sb.root, "data")];
  const ask = (prompt) => promptCommand({ hook_event_name: "UserPromptSubmit", prompt, cwd: sb.project }, { env, argv, now: NOW });
  assert.equal(ask("please audit my skills"), null, "other prompts pass through");
  assert.equal(ask("/context-checkpoint:auditx"), null);
  const rep = ask("/context-checkpoint:audit");
  assert.equal(rep.decision, "block");
  assert.equal(rep.hookSpecificOutput.suppressOriginalPrompt, true);
  assert.equal(rep.hookSpecificOutput.additionalContext, undefined, "nothing for Claude");
  assert.match(rep.reason, /\x1b\[3\dm/, "colored by default");
  const plain = stripAnsi(rep.reason);
  assert.match(plain, /KIND\s+NAME\s+TOKENS\s+ACTION/);
  assert.match(plain, /nothing sent to Claude \(0 tokens\)/);
  assert.match(stripAnsi(ask("/context-checkpoint:audit apply idle-skill").reason), /Turned off 1 item/);
  assert.equal(readLocal(sb.project).skillOverrides["idle-skill"], "user-invocable-only");
  assert.match(stripAnsi(ask("/context-checkpoint:audit undo").reason), /Turned back on 1 item/);
  for (const off of [{ NO_COLOR: "1" }, { CLAUDE_PLUGIN_OPTION_COLOR: "off" }]) {
    const r = promptCommand({ hook_event_name: "UserPromptSubmit", prompt: "/context-checkpoint:audit", cwd: sb.project },
      { env: { ...env, ...off }, argv, now: NOW });
    assert.doesNotMatch(r.reason, /\x1b\[/, JSON.stringify(off));
  }
});
