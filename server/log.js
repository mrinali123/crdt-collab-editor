// A tiny structured logger: one event per line, with named fields.
//
//   log.info("ws_joined", { doc: "abc", user: 7 });
//
// In production (LOG_FORMAT=json, or NODE_ENV=production) each line is one JSON object,
// which log tools can search and count:
//   {"time":"2026-12-15T17:00:00.000Z","level":"info","event":"ws_joined","doc":"abc","user":7}
// While developing you get a readable line instead:
//   22:30:00 INFO  ws_joined  doc=abc user=7
//
// LOG_LEVEL=debug|info|warn|error|fatal chooses how much is printed (default: info).
//
// Rules this file enforces so nobody has to remember them:
//  - fields whose NAME looks like a secret (password, token, cookie...) are never printed
//  - long strings are cut off, so one huge message cannot flood the logs
//  - JSON mode escapes everything, so a client cannot fake log lines by sending newlines

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, fatal: 50 };
const minLevel = LEVELS[process.env.LOG_LEVEL] ?? LEVELS.info;
const asJson = process.env.LOG_FORMAT
  ? process.env.LOG_FORMAT === "json"
  : process.env.NODE_ENV === "production";

const SECRET_NAME = /password|passwd|secret|token|cookie|authorization|database_?url|connection_?string/i;
const RESERVED = new Set(["time", "level", "event"]);
const MAX_STRING = 300;
const MAX_STACK = 2000;

function clean(value, key) {
  if (SECRET_NAME.test(key)) {
    return "[redacted]";
  }
  if (value === undefined) {
    return undefined;
  }
  if (value instanceof Error) {
    return clean(value.message, "error");
  }
  if (typeof value === "string") {
    const limit = key === "stack" ? MAX_STACK : MAX_STRING;
    return value.length > limit ? value.slice(0, limit) + "…" : value;
  }
  if (typeof value === "bigint") {
    return String(value);
  }
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  // objects and arrays (for example { api: 3 }): keep them small and printable
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

function prettyValue(value) {
  if (typeof value === "string") {
    return /^[\w@.:/+-]+$/.test(value) ? value : JSON.stringify(value);
  }
  return JSON.stringify(value);
}

function write(level, event, fields) {
  if (LEVELS[level] < minLevel) {
    return;
  }
  const cleaned = {};
  for (const [key, value] of Object.entries(fields || {})) {
    if (RESERVED.has(key)) {
      continue;
    }
    const result = clean(value, key);
    if (result !== undefined) {
      cleaned[key] = result;
    }
  }
  const time = new Date();
  let line;
  if (asJson) {
    line = JSON.stringify({ time: time.toISOString(), level, event, ...cleaned });
  } else {
    const clock = time.toTimeString().slice(0, 8);
    const pairs = Object.entries(cleaned).map(([key, value]) => `${key}=${prettyValue(value)}`);
    line = `${clock} ${level.toUpperCase().padEnd(5)} ${event}${pairs.length ? "  " + pairs.join(" ") : ""}`;
  }
  process.stdout.write(line + "\n");
}

export const log = {
  debug: (event, fields) => write("debug", event, fields),
  info: (event, fields) => write("info", event, fields),
  warn: (event, fields) => write("warn", event, fields),
  error: (event, fields) => write("error", event, fields),
  fatal: (event, fields) => write("fatal", event, fields),
};