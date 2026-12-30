/**
 * File logger. OpenCode swallows plugin stdout/stderr, so the plugin appends compact,
 * secret-free status lines to a small log file (rotated at 1 MB, mode 0600).
 */

import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const DEFAULT_LOG_FILE = "~/.local/share/opencode-jb-proxy/proxy.log";
const MAX_LOG_BYTES = 1024 * 1024;

export function expandHome(file: string): string {
  if (file === "~") return homedir();
  if (file.startsWith("~/")) return path.join(homedir(), file.slice(2));
  return file;
}

function rotateIfLarge(file: string): void {
  try {
    if (statSync(file).size > MAX_LOG_BYTES) renameSync(file, file + ".1");
  } catch {
    /* missing file or rename failure: keep appending */
  }
}

/** Create a small append-only file logger. Returns a no-op logger if disabled or unwritable. */
export function createFileLogger(file: string | false | undefined, enabled = true): (line: string) => void {
  if (!enabled || !file) return () => {};
  const target = path.resolve(expandHome(file));
  let ready = false;
  try {
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    rotateIfLarge(target);
    ready = true;
  } catch {
    ready = false;
  }
  return (line: string) => {
    if (!ready) return;
    try {
      appendFileSync(target, `${new Date().toISOString()} [jb-proxy] ${line}\n`, { mode: 0o600 });
    } catch {
      ready = false;
    }
  };
}
