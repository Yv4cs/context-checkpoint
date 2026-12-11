/**
 * Shared look for everything the plugin shows the user: icons, ANSI colors, aligned tables, a usage bar.
 * Node >= 18, zero dependencies.
 *
 * Colors are on for hook messages unless NO_COLOR is set or the plugin option `color` is "off". The CLI
 * (`audit.mjs --text`) colors only when stdout is a terminal, so Claude never reads escape codes.
 */

export const ICON = { title: "◆", warn: "⚠", ok: "✔", err: "✖", info: "●", undo: "↺", arrow: "›", tip: "↳" };

const ANSI = /\x1b\[[0-9;]*m/g;
export const stripAnsi = (s) => String(s).replace(ANSI, "");

/** True unless NO_COLOR is set or CLAUDE_PLUGIN_OPTION_COLOR is off/false/0/no. `force` overrides both. */
export function colorEnabled(env = process.env, force) {
  if (typeof force === "boolean") return force;
  if (env.NO_COLOR) return false;
  const opt = String(env.CLAUDE_PLUGIN_OPTION_COLOR ?? env.CLAUDE_PLUGIN_OPTION_color ?? "").trim().toLowerCase();
  return !["off", "false", "0", "no"].includes(opt);
}

export function makeStyle({ env = process.env, color } = {}) {
  const on = colorEnabled(env, color);
  const wrap = (open, close) => (s) => (on ? `\x1b[${open}m${s}\x1b[${close}m` : String(s));
  return {
    on,
    bold: wrap(1, 22), dim: wrap(2, 22),
    red: wrap(31, 39), green: wrap(32, 39), yellow: wrap(33, 39), blue: wrap(34, 39), cyan: wrap(36, 39),
    // A section heading: colored icon + bold title, then dim details joined with " · ".
    head: (icon, paint, title, ...details) => [`${paint(icon)} ${paint(on ? `\x1b[1m${title}\x1b[22m` : title)}`,
      ...details.filter(Boolean)].join(on ? `\x1b[2m · \x1b[22m` : " · "),
  };
}

/**
 * Aligned plain-text table (the terminal is monospace; markdown rendering is not guaranteed).
 * `paint[i]` colors column i after padding, so colors never break the alignment. Headers are dim.
 * Columns named in `rightAlign` are right-aligned. Long cells are clipped; rows past `max` are summarized.
 */
export function table(rows, headers, S, { paint = [], rightAlign = ["TOKENS"], max = 15, indent = "    " } = {}) {
  const clip = (v, w) => (v.length > w ? `${v.slice(0, w - 1)}…` : v);
  const shown = rows.slice(0, max).map((r) => r.map((c, i) => clip(String(c), i === 1 ? 44 : 40)));
  const widths = headers.map((h, i) => Math.max(h.length, ...shown.map((r) => r[i].length)));
  const last = headers.length - 1;
  const cell = (c, i) => (rightAlign.includes(headers[i]) ? c.padStart(widths[i]) : i === last ? c : c.padEnd(widths[i]));
  const out = [indent + S.dim(headers.map(cell).join("   ").trimEnd())];
  for (const r of shown) out.push(indent + r.map((c, i) => (paint[i] ? paint[i](cell(c, i)) : cell(c, i))).join("   "));
  if (rows.length > max) out.push(`${indent}${S.dim(`… and ${rows.length - max} more`)}`);
  return out;
}

/** A 20-cell bar for a 0..1 share: green below `warnAt`, yellow below 1, red at or past 1. */
export function bar(share, S, { warnAt = 0.6, cells = 20 } = {}) {
  const v = Math.max(0, Math.min(1, share));
  const full = Math.round(v * cells);
  const paint = share >= 1 ? S.red : share >= warnAt ? S.yellow : S.green;
  return paint("█".repeat(full)) + S.dim("░".repeat(cells - full));
}
