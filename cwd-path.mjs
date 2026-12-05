// Working-directory path helpers shared by the server and the backends.
//
// A cwd reaches the server in whatever shape the client typed or picked: a
// trailing separator from a completion ("…/proj/"), forward slashes on Windows
// ("C:/Users/…"), a leading "~". The backends, however, key sessions by the
// exact cwd string (Claude's project directory, Codex's session metadata), so
// "C:/x/proj/" would never match a session recorded under "C:\x\proj". Every
// cwd entering the server is therefore normalized here, and comparisons go
// through cwdEquals, which is also case-insensitive on Windows (drive letters
// and paths there are not case-sensitive).

import { isAbsolute, resolve } from "node:path";
import { homedir } from "node:os";

const IS_WIN = process.platform === "win32";

/** Expand "~" / "~/…" / "~\…" to the home directory. */
export function expandHome(v) {
  if (v === "~" || /^~[\\/]/.test(v)) return homedir() + v.slice(1);
  return v;
}

/** Normalize a cwd to the platform's native form: "~" expanded, native
 *  separators, no trailing separator (except the root). Relative paths are
 *  left as-is (they are resolved by whoever spawns the process). */
export function normalizeCwd(v) {
  if (typeof v !== "string") return v;
  v = expandHome(v.trim());
  if (!v || !isAbsolute(v)) return v;
  v = resolve(v);
  // Windows: upper-case the drive letter, as process.cwd() (and so the cwd the
  // backends record) has it — "c:\x" would otherwise be a different string.
  return IS_WIN ? v.replace(/^[a-z](?=:)/, (d) => d.toUpperCase()) : v;
}

/** Whether two cwds name the same directory (after normalization). */
export function cwdEquals(a, b) {
  const x = normalizeCwd(a || ""),
    y = normalizeCwd(b || "");
  return IS_WIN ? x.toLowerCase() === y.toLowerCase() : x === y;
}
