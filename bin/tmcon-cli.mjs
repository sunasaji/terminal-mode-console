#!/usr/bin/env node
// tmcon-cli — a thin terminal client that connects to terminal-mode-console / even-terminal.
//
// For reading and writing, from the terminal, the same conversation as the glasses and WebUI.
// It is not the Claude Code TUI (no slash commands, no diff display).
//
//   tmcon-cli 'http://host:3462?token=XXXX'      # the pairing URL as-is
//   tmcon-cli --url http://host:3462 --token XXXX [--session <id>] [--new] [--provider claude|codex] [--model <name>]
//
// Settings resolve as: arguments > environment variables (TMCON_URL, TMCON_TOKEN,
// TMCON_PROVIDER, TMCON_MODEL) > config file > defaults. The config file defaults
// to ~/.config/terminal-mode-console/env (override with --config <path> or TMCON_CONFIG).
//
// Specify the model with --model (or TMCON_MODEL); switch mid-conversation with /model <name>,
// and /model on its own returns to "auto" (clears the memory and defers to the server-side default).
// If unspecified, no model is sent and the session/server-side setting is carried over as-is.
//
// The conversation state lives on the server, so the context is not lost when you disconnect.
// Reconnect and you can read the continuation from history (tmux is not required).
//
// On a terminal the prompt line carries the current state and the token usage:
//   [Waiting for input] Ctx:2% 5h:8% 1w:24% ›
//
// Zero dependencies (Node 20+).

import { createInterface } from "node:readline";
import { stdin, stdout, argv, exit, env } from "node:process";
import { makeT } from "../i18n.mjs";
import { loadConfigIntoEnv, pkgVersion } from "../config.mjs";

// Merge the config file (default ~/.config/terminal-mode-console/env) into env
// before anything reads it. Real env vars win over the file; CLI args win over both.
try {
  loadConfigIntoEnv({ argv: argv.slice(2) });
} catch (e) {
  stdout.write(String(e.message) + "\n");
  exit(1);
}

// ── Language (choosing what to display) ──────────────────────────────
// The wording is externalized to locales/<lang>.json and looked up via the shared loader i18n.mjs
// (same file, same format as server.mjs and the WebUI). The language is determined from the environment's locale.
const { t } = makeT();

// ── Arguments ──────────────────────────────────────────────
const args = argv.slice(2);
let url = env.TMCON_URL || "",
  token = env.TMCON_TOKEN || "",
  sessionId = null,
  wantNew = false;
let provider = env.TMCON_PROVIDER || "claude";
let cwd = null; // an existing session inherits that session's working directory
let cwdArg = null; // --cwd: filters the listing + working directory for a new session
// --model: the model used for each turn (a claude alias opus/sonnet/haiku/fable/default, or
// a full ID). If omitted, defer to the server-side memory/default. Switchable mid-conversation with /model <name>.
let model = env.TMCON_MODEL || null;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--url") url = args[++i];
  else if (a === "--token") token = args[++i];
  else if (a === "--session") sessionId = args[++i];
  else if (a === "--provider") provider = args[++i];
  else if (a === "--model") model = args[++i];
  else if (a === "--cwd") cwdArg = args[++i];
  else if (a === "--config")
    i++; // already consumed by loadConfigIntoEnv; skip its value
  else if (a === "--new") wantNew = true;
  else if (a === "--version") {
    stdout.write(pkgVersion() + "\n");
    exit(0);
  } else if (a === "-h" || a === "--help") {
    usage();
    exit(0);
  } else if (/^https?:\/\//.test(a)) {
    // the pairing URL can be passed as-is
    const u = new URL(a);
    token = u.searchParams.get("token") || token;
    url = `${u.protocol}//${u.host}`;
  }
}
function usage() {
  stdout.write(t("cli.usage"));
}
if (!url || !token) {
  usage();
  exit(1);
}

const C = {
  dim: "\x1b[2m",
  user: "\x1b[32m",
  err: "\x1b[31m",
  info: "\x1b[36m",
  warn: "\x1b[33m",
  off: "\x1b[0m",
};
const TTY = Boolean(stdout.isTTY);

// ── Status line ──────────────────────────────────────
// Show "what it's doing right now" as a prefix on the input line (the same role as Waiting input on the glasses' bottom line).
// The prompt is kept to a SINGLE physical line, "[status] input", on purpose: a multi-line prompt (status
// on its own line above input) forces unpaint() to move the cursor up a row with a raw escape, which desyncs
// readline's own cursor-row bookkeeping. At the bottom of the screen, where emitting a newline scrolls the
// view, that desync made the next rl.prompt(true) redraw land a row too high and overwrite a real output line
// — e.g. the 2nd option of a question would vanish (only ever visible once the block scrolled up). Keeping it
// one line means unpaint() only ever clears the current row, so readline's state stays consistent.
let statusLabel = t("state.waitingInput"),
  statusWait = false,
  t0 = 0,
  ticker = null;
let basePrompt = "› ",
  shown = false;
// True when the last thing written to stdout was a streamed text_delta that did NOT end in a newline,
// i.e. the cursor is parked mid-line. Any other output (a tool line, the prompt, the next answer block)
// must first break to a fresh line, otherwise it would be glued onto — or overwrite — the streamed text.
// This is what keeps interleaved "text → tool → text" turns readable and scrolling, like the WebUI.
let midLine = false;
/** Finish the current streamed line (if any) so the next write starts clean at column 0. */
function endStreamLine() {
  if (midLine) {
    stdout.write("\n");
    midLine = false;
  }
}

/** The bracketed status without color. Kept separate from the painted string so the prompt's
 *  width budget is measured against exactly what gets printed. */
function statusBody() {
  const secs = t0 ? Math.floor((Date.now() - t0) / 1000) : 0;
  const el = t0
    ? `  ${secs < 60 ? secs + "s" : Math.floor(secs / 60) + "m" + (secs % 60) + "s"}`
    : "";
  return `[${statusLabel}${el}]`;
}
/** Clear the single-line prompt. Call before writing output (otherwise it overlaps).
 *  Stays on the current row (\r + clear-line) so readline's cursor tracking is not disturbed. */
function unpaint() {
  if (TTY && shown) {
    stdout.write("\r\x1b[2K");
    shown = false;
  }
}
const say = (s = "") => {
  endStreamLine(); // don't glue this line onto unfinished streamed text
  unpaint();
  stdout.write(s + "\n");
};

/** running=false stops the timer. wait=true is the "we are waiting for a response" state. */
function setStatus(label, { running = true, wait = false } = {}) {
  statusLabel = label;
  statusWait = wait;
  if (running && !t0) {
    t0 = Date.now();
    if (TTY) {
      ticker = setInterval(() => {
        if (!streaming) prompt();
      }, 1000);
      ticker.unref?.();
    }
  }
  if (!running) {
    t0 = 0;
    clearInterval(ticker);
    ticker = null;
  }
  if (TTY && !streaming) prompt();
}

// ── Token usage (Ctx / 5h / 1w) ──────────────────────
// Painted on the prompt line, right after the status, for the same reason the status itself is: the
// prompt must stay a SINGLE physical line (see above), so a dedicated usage row above or below it
// would reintroduce the cursor-row desync described there. With a pipe on the other end there is no
// live prompt to repaint, so usage is simply not shown.
//
// Fetching usage makes the backend open a persistent connection (a child process), so this is never
// polled: it is fetched once at startup and again each time a turn returns to idle — the same points
// the WebUI refreshes at — and the 1-second status redraw just repaints the cached value.
let usageCells = []; // [{ text, color }] in display order; pre-formatted, ready to paint
// Thresholds at 50% / 80%, as in the WebUI. A boundary value belongs to the higher tier (50 → warn,
// 80 → crit). "!" marks the top tier so the warning still reads on a colorless terminal.
const USAGE_TIERS = [
  { max: 50, color: C.dim, mark: "" },
  { max: 80, color: C.warn, mark: "" },
  { max: Infinity, color: C.err, mark: "!" },
];
/** One cell such as "Ctx:12%", colored by tier. An unavailable window yields no cell at all: on a
 *  prompt line, columns are scarce enough that a placeholder "—" is not worth one. */
function usageCell(name, value) {
  if (!Number.isFinite(value)) return null;
  const tier =
    USAGE_TIERS.find((l) => value < l.max) ??
    USAGE_TIERS[USAGE_TIERS.length - 1];
  return {
    text: `${name}:${Math.round(value)}%${tier.mark}`,
    color: tier.color,
  };
}
/** Compact token count: 512, 3.4k, 12k, 128k (same shape as the WebUI's). */
function fmtTokens(n) {
  if (!Number.isFinite(n)) return "?";
  if (n < 1000) return String(n);
  const k = n / 1000;
  return (k < 10 ? k.toFixed(1) : Math.round(k)) + "k";
}
/** Turn an /api/usage payload into the cells to paint. */
function setUsage(data) {
  if (!data?.available) {
    usageCells = [];
    return;
  }
  const cells = [usageCell("Ctx", data.context?.utilization)];
  // Local backends have no 5h/1w rate windows but do report real token counts, so that slot carries
  // "Tok:used/max" instead — the WebUI switches on data.tokens the same way.
  if (data.tokens) {
    const { used, max } = data.tokens;
    if (Number.isFinite(used) || Number.isFinite(max))
      cells.push({
        text: `Tok:${fmtTokens(used)}/${fmtTokens(max)}`,
        color: C.dim,
      });
  } else {
    cells.push(
      usageCell("5h", data.fiveHour?.utilization),
      usageCell("1w", data.sevenDay?.utilization),
    );
  }
  usageCells = cells.filter(Boolean);
}
/** The usage segment, trimmed to fit `budget` visible columns. Cells are dropped from the right
 *  (1w first) so Ctx — the one that moves every turn — is the last to go. "" when nothing fits. */
function usageText(budget) {
  for (let n = usageCells.length; n > 0; n--) {
    const cells = usageCells.slice(0, n);
    // +1 per cell for the space that separates it from whatever precedes it
    const width = cells.reduce((w, c) => w + c.text.length + 1, 0);
    if (width <= budget)
      return cells.map((c) => ` ${c.color}${c.text}${C.off}`).join("");
  }
  return "";
}
let usageRequest = 0;
/** Refresh the cached usage. Fire-and-forget: on failure the cells just disappear. */
async function loadUsage() {
  const request = ++usageRequest;
  try {
    // cwd is passed for the same reason the WebUI passes it: this call is what pins the backend
    // child process's working directory, so without it a brand-new session would get cached at the
    // server's launch directory instead of its own cwd.
    const data = await api(
      `/api/usage?sessionId=${encodeURIComponent(sessionId)}&provider=${encodeURIComponent(provider)}${cwd ? `&cwd=${encodeURIComponent(cwd)}` : ""}`,
    );
    if (request !== usageRequest) return; // a newer fetch already landed; don't undo it
    setUsage(data);
  } catch {
    if (request !== usageRequest) return;
    usageCells = []; // no usage API, unreachable backend, … → show nothing rather than stale numbers
  }
  if (TTY && !streaming) prompt();
}

// ── REST ──────────────────────────────────────────────
async function api(path, init = {}) {
  const r = await fetch(url + path, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...(init.headers || {}),
    },
  });
  if (!r.ok) throw new Error(`${r.status} ${path}`);
  return r.headers.get("content-type")?.includes("json") ? r.json() : r.text();
}

// ── Terminal input ──────────────────────────────────────
// Calling prompt() after stdin has closed crashes with ERR_USE_AFTER_CLOSE.
// With piped input (echo ... | tmcon-cli) it always happens, because stdin closes during the line handler's await.
// Enable Tab completion only during the cwd input prompt (no completion for normal chat input).
// cwd is interpreted on the server side, so the completion candidates are also drawn from directories that actually exist on the server.
let completePaths = false;
function completer(line, cb) {
  if (!completePaths) return cb(null, [[], line]);
  api(`/api/fs/dirs?path=${encodeURIComponent(line)}`)
    .then(({ dirs = [] }) => cb(null, [dirs, line])) // treat the whole line as a path for completion
    .catch(() => cb(null, [[], line]));
}
const rl = createInterface({
  input: stdin,
  output: stdout,
  prompt: basePrompt,
  completer,
});
let closed = false,
  awaiting = false;
// Columns a string occupies on screen. Status labels are localized, and East Asian text renders two
// columns per character, so counting characters would under-measure it and let the prompt wrap onto
// a second physical line — the one thing the single-line prompt must never do. Only what the UI
// strings can actually contain is listed (the wide / fullwidth blocks of the BMP); the ranges are
// kept as numbers rather than a regex character class so they stay readable and reviewable.
const WIDE_RANGES = [
  [0x1100, 0x115f], // Hangul Jamo
  [0x2e80, 0x303e], // CJK radicals / Kangxi / CJK symbols and punctuation
  [0x3041, 0x33ff], // kana, Bopomofo, Hangul compatibility Jamo, CJK compatibility
  [0x3400, 0x4dbf], // CJK unified ideographs extension A
  [0x4e00, 0x9fff], // CJK unified ideographs
  [0xa000, 0xa4cf], // Yi syllables
  [0xac00, 0xd7a3], // Hangul syllables
  [0xf900, 0xfaff], // CJK compatibility ideographs
  [0xfe30, 0xfe6f], // CJK compatibility forms / small form variants
  [0xff00, 0xff60], // fullwidth forms
  [0xffe0, 0xffe6], // fullwidth signs
];
const dispWidth = (s) =>
  [...s].reduce((w, ch) => {
    const cp = ch.codePointAt(0);
    return w + (WIDE_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi) ? 2 : 1);
  }, 0);
// Columns left free for what is being typed. Usage cells are dropped before this margin is eaten
// into, so adding them can never be what pushes the prompt into a second row.
const INPUT_ROOM = 20;
// On a terminal, redraw the single-line "[status] usage input" prompt every time. With a pipe on the other end, use a plain prompt as before.
const prompt = () => {
  if (closed || !bootDone) return;
  endStreamLine(); // never paint the prompt onto an unfinished streamed line
  if (!TTY) return rl.prompt();
  const body = statusBody();
  const budget =
    (stdout.columns || 80) -
    dispWidth(body) -
    dispWidth(basePrompt) -
    1 - // the space between the status/usage segment and basePrompt
    INPUT_ROOM;
  const status = `${statusWait ? C.warn : C.dim}${body}${C.off}`;
  rl.setPrompt(`${status}${usageText(budget)} ${basePrompt}`);
  rl.prompt(true); // redraw while preserving the characters being typed
  shown = true;
};
const question = (q) => new Promise((r) => rl.question(q, r));
// Don't advance reading stdin until the line handler is registered.
// If we do advance, the first line of piped input is picked up by no one and vanishes.
rl.pause();
let bootDone = false;
rl.on("close", () => {
  closed = true;
  // If startup is still in progress (fetching the listing or showing history), don't finish yet.
  // If waiting for a response, wait until it finishes streaming. Otherwise, exit immediately (Ctrl+D).
  if (bootDone && !awaiting) exit(0);
});

// ── Show the actually-connected backend first ────────────────
// provider can fall back. Even if you request "claude", the real backend may be a local LLM,
// so show the true connection target before starting the conversation.
try {
  const i = await api(`/api/info?provider=${encodeURIComponent(provider)}`);
  const b = i.backend ?? {};
  const where = b.endpoint && b.endpoint !== "-" ? ` @ ${b.endpoint}` : "";
  // When the backend is known to be unreachable, do not present it in the normal style.
  // Neither the label nor the model came from the backend, so it must not look configured.
  if (b.reachable === false) {
    say(`${C.err}backend: ${t("backend.unreachable")}${where}${C.off}`);
    say(`${C.dim}${t("backend.unreachableHint")}${C.off}`);
  } else {
    say(
      `${C.dim}backend: ${b.label ?? i.provider} / ${b.model ?? ""}${where}${
        i.provider !== provider
          ? t("cli.reqRoute", { req: provider, got: i.provider })
          : ""
      }${C.off}`,
    );
  }
  if (model) say(`${C.dim}${t("cli.modelHint", { model })}${C.off}`);
} catch {
  /* even if it can't be shown, the conversation can continue */
}

// ── Session selection ────────────────────────────────────
// If --session / --new is given explicitly, don't ask. Otherwise, let the user pick from a listing.
// Silently connecting to the most recent one would merge into an unintended conversation.
// Let the user choose the working directory for a new session. Pick an existing cwd by number, or
// type a path directly (free input). Empty means the server default (the server's startup directory).
async function pickNewCwd(cwds) {
  if (cwds.length) {
    say(`${C.dim}${t("cli.cwdCandidates")}${C.off}`);
    cwds.forEach((c, i) =>
      say(`  ${String(i + 1).padStart(2)}) ${C.dim}${c}${C.off}`),
    );
  }
  completePaths = true; // only here, Tab completes directories that actually exist on the server
  const a = (await question(t("cli.cwdPrompt"))).trim();
  completePaths = false;
  if (closed || !a) return null;
  const i = parseInt(a, 10);
  if (String(i) === a && i >= 1 && i <= cwds.length) return cwds[i - 1];
  return a; // if not a number, treat as a path (allows specifying a directory not in the history)
}

// Whether it can be regarded as an absolute path. Decides whether to put --cwd on the dir-scoped fetch (?cwd=).
const isAbsPath = (v) => /^(\/|~|[A-Za-z]:[\\/])/.test(v || "");
// Comparison key for a cwd: lowercased, \ unified to /, trailing separators dropped (keep a root like
// "/" or "c:/"). A session's cwd has no trailing separator, so this prevents a filter like "…/urdwell/"
// from failing to match under includes(), and folds "C:/x" and "C:\x" together for a Windows server.
const cwdKey = (v) =>
  (v || "")
    .replace(/\\/g, "/")
    .toLowerCase()
    .replace(/(?<=[^/:])\/+$/, "");

if (!sessionId && !wantNew) {
  try {
    const lim = cwdArg ? 50 : 20; // when filtering, increase the pool to reduce misses
    // If --cwd is an absolute path, fetch scoped to that cwd (equivalent to claude's
    // listSessions({dir})). This reliably picks up even stale sessions that fell off the overall recent listing.
    const scoped = isAbsPath(cwdArg)
      ? `&cwd=${encodeURIComponent(cwdArg)}`
      : "";
    const { sessions = [] } = await api(
      `/api/sessions?provider=${encodeURIComponent(provider)}&limit=${lim}${scoped}`,
    );
    // When --cwd is given, narrow to candidates in that working directory (substring match, case-insensitive).
    const needle = cwdKey(cwdArg);
    const shown = cwdArg
      ? sessions.filter((s) => cwdKey(s.cwd).includes(needle))
      : sessions;
    if (sessions.length) {
      if (cwdArg)
        say(
          `\n${C.dim}${t("cli.cwdFilter", { needle: cwdArg, shown: shown.length, total: sessions.length })}${C.off}`,
        );
      say("");
      shown.forEach((s, i) => {
        const when = String(s.timestamp ?? "")
          .slice(0, 16)
          .replace("T", " ");
        const where = s.cwd ? `  ${C.dim}${s.cwd}${C.off}` : "";
        say(
          `  ${String(i + 1).padStart(2)}) ${C.dim}${when}${C.off}  ${(s.title || s.id).slice(0, 52)}${where}`,
        );
      });
      if (!shown.length) say(`${C.dim}${t("cli.noCwdMatch")}${C.off}`);
      say(`   ${C.info}n${C.off}) ${t("cli.newSessionItem")}`);
      // Working-directory candidates for a new session (cwds seen in the history, deduplicated)
      const cwds = [...new Set(sessions.map((s) => s.cwd).filter(Boolean))];
      for (;;) {
        const a = (await question(t("cli.pickNumber"))).trim();
        if (closed) break;
        if (a === "n" || a === "N") {
          // leave sessionId unset → new
          cwd = cwdArg || (await pickNewCwd(cwds));
          break;
        }
        const i = parseInt(a, 10);
        if (i >= 1 && i <= shown.length) {
          sessionId = shown[i - 1].id;
          cwd = shown[i - 1].cwd || null;
          say(`${C.info}${shown[i - 1].title || sessionId}${C.off}`);
          break;
        }
        say(`${C.dim}${t("cli.enterNumOrN", { n: shown.length })}${C.off}`);
      }
    }
  } catch (e) {
    say(`${C.err}${t("cli.sessListFail", { msg: e.message })}${C.off}`);
  }
}
if (!sessionId) {
  sessionId = crypto.randomUUID();
  if (!cwd) cwd = cwdArg; // even with --new / direct launch, use --cwd as the working directory
  say(
    `${C.info}${t("cli.newSessionColon")} ${sessionId}${cwd ? `  ${C.dim}(cwd: ${cwd})` : ""}${C.off}`,
  );
}

// Even when only an ID is passed via --session, look up the cwd.
// Without cwd, the server uses its own startup directory and fails to resume a session
// from a different project.
if (sessionId && !cwd) {
  try {
    const { sessions = [] } = await api(
      `/api/sessions?provider=${encodeURIComponent(provider)}&limit=50`,
    );
    const selected = sessions.find((s) => s.id === sessionId);
    cwd = selected?.cwd || null;
  } catch {
    /* if the lookup fails, it's fine for a new session */
  }
}

// Print the recent history, then follow along (context is visible even after reconnecting)
try {
  // provider is required. Without it, the default backend is queried and the history comes back empty.
  const { history = [] } = await api(
    `/api/sessions/${encodeURIComponent(sessionId)}/history?limit=50&provider=${encodeURIComponent(provider)}`,
  );
  for (const m of history)
    say(m.role === "user" ? `${C.user}› ${m.text}${C.off}` : m.text);
} catch {
  /* for a new session, no history is normal */
}

// ── SSE (parsed by hand, zero dependencies) ──────────────────────
let pendingAnswer = null; // awaiting a permission/question response
let streaming = false;

let markReady;
const ready = new Promise((r) => {
  markReady = r;
}); // completion of the first SSE connection

async function subscribe() {
  const res = await fetch(
    `${url}/api/events?token=${encodeURIComponent(token)}&sessionId=${encodeURIComponent(sessionId)}`,
    {
      headers: { Accept: "text/event-stream" },
    },
  );
  if (!res.ok || !res.body) throw new Error(`SSE ${res.status}`);
  markReady();
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    const parts = buf.split("\n\n");
    buf = parts.pop() ?? "";
    for (const part of parts) {
      for (const line of part.split("\n")) {
        if (!line.startsWith("data:")) continue;
        try {
          handle(JSON.parse(line.slice(5).trim()));
        } catch {
          /* heartbeat etc. */
        }
      }
    }
  }
}

function handle(e) {
  switch (e.type) {
    case "user_prompt":
      say(`\n${C.user}› ${e.text}${C.off}`);
      prompt();
      break;
    case "status":
      if (e.state === "busy") setStatus(t("state.running"));
      else if (e.state === "think_start") setStatus(t("state.thinking"));
      else if (e.state === "think_end") setStatus(t("state.running"));
      else if (e.state === "text_start") {
        setStatus(t("state.responding"));
        unpaint();
        streaming = true;
      } else if (e.state === "text_end") {
        streaming = false;
        endStreamLine(); // finish the streamed line (adds \n only if it didn't already end in one)
        prompt();
      }
      // The server is waiting on our response. It doesn't time out, so keep showing it.
      else if (e.state === "waiting")
        setStatus(t("state.waitingAnswer", { what: e.label ?? "" }), {
          wait: true,
        });
      else if (e.state === "idle") {
        awaiting = false;
        if (closed) exit(0);
        setStatus(t("state.waitingInput"), { running: false });
        loadUsage(); // the turn is over: pick up the new context / plan usage
      }
      break;
    case "text_delta":
      // The backend emits text_start only once per turn, so a text segment that resumes AFTER a tool call
      // gets no fresh text_start — clear any prompt painted by the tool line before writing, or the text
      // would land on the "[status] ›" line and be overwritten. During an uninterrupted stream shown is
      // already false, so this is a no-op.
      unpaint();
      if (e.text) {
        stdout.write(e.text);
        midLine = !e.text.endsWith("\n");
      }
      break;
    // Turn complete. If the concrete model ID actually used is present (extension field), show it in dim text.
    case "result":
      if (e.model) say(`${C.dim}› model: ${e.model}${C.off}`);
      prompt();
      break;
    case "tool_end":
      say(`${C.dim}› ${e.name}${e.summary ? " " + e.summary : ""}${C.off}`);
      prompt();
      break;
    case "notification":
      say(`${C.dim}› ${e.title ?? ""} ${e.message ?? ""}${C.off}`);
      prompt();
      break;
    case "error":
      say(`${C.err}${e.message}${C.off}`);
      prompt();
      break;
    case "permission_request":
      askPermission(e);
      break;
    case "user_question":
      askQuestion(e);
      break;
    // If another client answered first, fold up our wait.
    // If it was released by an interrupt, no one answered, so say so (don't mislead into thinking someone answered).
    case "permission_result":
    case "question_answer":
      if (pendingAnswer) {
        say(
          `${C.dim}(${e.cancelled ? t("result.cancelled") : t("cli.answeredByOther")})${C.off}`,
        );
        pendingAnswer = null;
        basePrompt = "› ";
        prompt();
      }
      break;
  }
}

// ── Permission / question ────────────────────────────────────────
function choose(title, detail, options, send) {
  say(`\n${C.info}${title}${C.off}`);
  if (detail) say(`${C.dim}${detail}${C.off}`);
  options.forEach((o, i) =>
    say(`  ${i + 1}) ${o.label}${o.sub ? C.dim + " — " + o.sub + C.off : ""}`),
  );
  pendingAnswer = (input) => {
    const i = parseInt(input, 10);
    if (!(i >= 1 && i <= options.length)) {
      say(
        `${C.dim}${t("cli.enterNumToAnswer", { n: options.length })}${C.off}`,
      );
      return false;
    }
    send(options[i - 1].value);
    return true;
  };
  basePrompt = t("cli.numPrompt");
  rl.setPrompt(basePrompt);
  prompt();
}

function askPermission(e) {
  choose(
    t("permission.title", { tool: e.toolName ?? "" }),
    [e.description, e.detail].filter(Boolean).join("\n"),
    (e.options ?? []).map((o) => ({ label: o.text, value: o.key })),
    (decision) =>
      api("/api/permission-response", {
        method: "POST",
        body: JSON.stringify({ sessionId, decision }),
      }).catch(() => {}),
  );
}

function askQuestion(e) {
  const qs = e.questions ?? [];
  const answers = {};
  let i = 0;
  const next = () => {
    if (i >= qs.length) {
      // send answer as a double-encoded string (same shape as the original app)
      api("/api/question-response", {
        method: "POST",
        body: JSON.stringify({ sessionId, answer: JSON.stringify(answers) }),
      }).catch(() => {});
      basePrompt = "› ";
      rl.setPrompt(basePrompt);
      prompt();
      return;
    }
    const q = qs[i++];
    choose(
      q.header || t("cli.questionHeader"),
      q.question,
      (q.options ?? []).map((o) => ({
        label: o.label,
        sub: o.description,
        value: o.label,
      })),
      (label) => {
        answers[q.question] = label;
        next();
      },
    );
  };
  next();
}

// ── Input ──────────────────────────────────────────────
// Buffering for multi-line paste: collect lines until a silent gap (no new input for DEBOUNCE_MS).
// Paste events produce lines in rapid succession; manual input has a perceptible delay after Enter.
// This lets us join pasted lines without affecting single-line or manual-entry latency.
let inputBuffer = [];
let lineTimeout = null;
const DEBOUNCE_MS = 50; // silent gap (ms) that signals end of paste and start of manual input

async function processInput(text) {
  shown = false; // the displayed prompt is finalized. Don't go clear it (it would erase the input echo)
  if (pendingAnswer) {
    if (pendingAnswer(text)) {
      pendingAnswer = null;
      basePrompt = "› ";
      rl.setPrompt(basePrompt);
    } else prompt();
    return;
  }
  if (!text) return prompt();
  if (text === "/quit" || text === "/exit") {
    rl.close();
    exit(0);
  }
  // /model <name> switches the model from here on (also remembered on the server and carried over to other clients).
  // /model on its own means "auto" = clearing the memory. Make it mean the same as "auto" in the WebUI dropdown
  // (if only this side stops sending locally, a lingering server-side memory would keep being carried over).
  if (text === "/model" || text.startsWith("/model ")) {
    model = text.slice("/model".length).trim() || null;
    try {
      // model:"" is a clear request. As with setting it, both the session and global defaults are targeted.
      await api("/api/model", {
        method: "POST",
        body: JSON.stringify({ sessionId, provider, model: model ?? "" }),
      });
    } catch {
      /* even if remembering fails, if specified, model is included when sending */
    }
    say(
      model
        ? `${C.info}${t("cli.modelSet", { model })}${C.off}`
        : `${C.info}${t("cli.modelAuto")}${C.off}`,
    );
    return prompt();
  }
  awaiting = true;
  try {
    const r = await api("/api/prompt", {
      method: "POST",
      body: JSON.stringify({
        text,
        sessionId,
        cwd,
        provider,
        model: model || undefined,
      }),
    });
    if (r.queued > 0)
      say(`${C.dim}${t("cli.queued", { count: r.queued })}${C.off}`);
  } catch (e) {
    awaiting = false;
    say(`${C.err}${t("cli.sendFail", { msg: e.message })}${C.off}`);
  }
  prompt();
}

rl.on("line", (line) => {
  inputBuffer.push(line);
  clearTimeout(lineTimeout);
  // Set a timer. If no more lines arrive within DEBOUNCE_MS, treat the buffered lines as complete input.
  lineTimeout = setTimeout(() => {
    const text = inputBuffer.join("\n").trim();
    inputBuffer = [];
    if (text) processInput(text);
  }, DEBOUNCE_MS);
});

let interrupted = false;
rl.on("SIGINT", () => {
  if (interrupted) {
    rl.close();
    exit(0);
  }
  interrupted = true;
  setTimeout(() => {
    interrupted = false;
  }, 1500);
  api("/api/interrupt", {
    method: "POST",
    body: JSON.stringify({ sessionId }),
  }).catch(() => {});
  say(`${C.dim}${t("cli.interrupted")}${C.off}`);
  prompt();
});

// Even if SSE drops, reconnect. State lives on the server, so reconnecting recovers it.
(async function loop() {
  for (;;) {
    try {
      await subscribe();
    } catch (e) {
      say(`${C.dim}${t("cli.disconnected", { msg: e.message })}${C.off}`);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
})();

// Don't accept input until SSE is fully established.
// Sending earlier would miss that turn's events entirely (the same trap as the original app).
await ready;
bootDone = true;
// Reflect the state at the moment of opening. SSE only streams "changes", so without this,
// connecting to a running session would stay at Waiting input.
try {
  const st = await api(
    `/api/status?sessionId=${encodeURIComponent(sessionId)}&provider=${encodeURIComponent(provider)}`,
  );
  if (st.state === "busy" && !statusWait) setStatus(t("state.running"));
} catch {
  /* even if it can't be fetched, the conversation still works */
}
if (closed) {
  if (!awaiting) exit(0);
} // stdin is already closed (e.g. </dev/null)
else {
  rl.resume();
  prompt();
  // First paint of Ctx / 5h / 1w. Not awaited: this opens a backend child process, and the prompt
  // must not wait on that — the cells appear on the next redraw once the numbers arrive.
  loadUsage();
}
