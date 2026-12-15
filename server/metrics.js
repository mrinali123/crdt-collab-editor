// Numbers about the running server, kept in memory and shown at /metrics in the
// standard Prometheus text format (a tool like Grafana can read it later).
//
// Three kinds of numbers:
//   counter    only goes up           ("ops saved so far")
//   gauge      goes up and down       ("ops waiting to be saved right now")
//   histogram  counts how many values fell into each size bucket ("how long saves take"),
//              from which a tool can estimate averages and percentiles
//
// One rule for labels (the {key="value"} parts): their values must come from a SMALL FIXED
// SET we choose, never from user input. Every new value creates a new number that stays in
// memory forever, so a label like "document id" or "close code the client picked" would let
// anyone grow the server's memory at will.

import { monitorEventLoopDelay } from "node:perf_hooks";

const families = []; // everything we know how to print, in order

function escapeLabel(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function labelText(labels) {
  const entries = Object.entries(labels || {});
  if (entries.length === 0) {
    return "";
  }
  return "{" + entries.map(([key, value]) => `${key}="${escapeLabel(value)}"`).join(",") + "}";
}

// knownLabels: label sets that should show up (as 0) before anything happened.
export function counter(name, help, knownLabels = [{}]) {
  const values = new Map(); // "{label="x"}" -> number
  for (const labels of knownLabels) {
    values.set(labelText(labels), 0);
  }
  families.push({
    name,
    help,
    type: "counter",
    lines: () => [...values].map(([labels, value]) => `${name}${labels} ${value}`),
  });
  return {
    inc(labels = {}, amount = 1) {
      const key = labelText(labels);
      values.set(key, (values.get(key) || 0) + amount);
    },
  };
}

// read() returns a number, or a list of { labels, value }, and is called when /metrics is asked for.
// type "counter" is for numbers that only ever go up but are kept somewhere else.
export function gauge(name, help, read, type = "gauge") {
  families.push({
    name,
    help,
    type,
    lines: () => {
      const result = read();
      const list = Array.isArray(result) ? result : [{ labels: {}, value: result }];
      return list
        .filter((item) => Number.isFinite(item.value))
        .map((item) => `${name}${labelText(item.labels)} ${item.value}`);
    },
  });
}

export function histogram(name, help, bounds) {
  const counts = new Array(bounds.length).fill(0); // how many values fell in each bucket
  let total = 0;
  let sum = 0;
  families.push({
    name,
    help,
    type: "histogram",
    lines: () => {
      const lines = [];
      let running = 0;
      bounds.forEach((bound, i) => {
        running += counts[i];
        lines.push(`${name}_bucket{le="${bound}"} ${running}`);
      });
      lines.push(`${name}_bucket{le="+Inf"} ${total}`);
      lines.push(`${name}_sum ${sum}`);
      lines.push(`${name}_count ${total}`);
      return lines;
    },
  });
  return {
    observe(value) {
      total++;
      sum += value;
      const i = bounds.findIndex((bound) => value <= bound);
      if (i !== -1) {
        counts[i]++;
      }
    },
  };
}

// The text /metrics sends.
export function renderMetrics() {
  const out = [];
  for (const family of families) {
    out.push(`# HELP ${family.name} ${family.help}`);
    out.push(`# TYPE ${family.name} ${family.type}`);
    out.push(...family.lines());
  }
  return out.join("\n") + "\n";
}

// ---------- the numbers this server keeps ----------

const MS_BUCKETS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];

// WebSocket close codes we use ourselves. A client can pick any code it likes when it
// hangs up, so anything else is counted together as "other" (see the label rule above).
const KNOWN_CLOSE_CODES = [1000, 1001, 1005, 1006, 1011, 1013, 4400, 4401, 4403, 4429];
export function closeCodeLabel(code) {
  return KNOWN_CLOSE_CODES.includes(code) ? String(code) : "other";
}

export const m = {
  // saving
  opsReceived: counter("collab_ops_received_total", "Edit operations accepted from clients"),
  opsSaved: counter("collab_ops_saved_total", "Operations written to the database"),
  opsLost: counter("collab_ops_lost_total", "Operations given up on after failed saves (should stay 0)"),
  saveFailures: counter("collab_save_failures_total", "Failed attempts to save a batch", [
    { kind: "temporary" },
    { kind: "permanent" },
  ]),
  saveBatchSize: histogram("collab_save_batch_size", "Operations per database write", [1, 2, 5, 10, 25, 50, 100, 250, 500]),
  saveMs: histogram("collab_save_duration_ms", "Time to write one batch to the database (milliseconds)", MS_BUCKETS),
  snapshotMs: histogram("collab_snapshot_duration_ms", "Time to save one snapshot (milliseconds)", MS_BUCKETS),
  snapshotBytes: histogram("collab_snapshot_bytes", "Size of a saved snapshot (bytes)", [
    10_000, 100_000, 500_000, 1_000_000, 5_000_000, 20_000_000,
  ]),
  roomLoadMs: histogram("collab_room_load_duration_ms", "Time to load a document from the database (milliseconds)", MS_BUCKETS),

  // connections
  wsJoined: counter("collab_ws_joined_total", "WebSocket connections that joined a document"),
  wsRefused: counter("collab_ws_refused_total", "WebSocket connections refused before they started", [
    { reason: "rate_limited" },
    { reason: "bad_origin" },
    { reason: "not_logged_in" },
    { reason: "bad_document" },
    { reason: "no_access" },
    { reason: "error" },
  ]),
  wsClosed: counter(
    "collab_ws_closed_total",
    "WebSocket connections that ended, by close code",
    [...KNOWN_CLOSE_CODES.map(String), "other"].map((code) => ({ code }))
  ),
  wsStrikes: counter("collab_ws_strikes_total", "Invalid messages from clients", [
    { kind: "bad_json" },
    { kind: "bad_cursor" },
    { kind: "bad_op" },
    { kind: "viewer_edit" },
    { kind: "foreign_id" },
  ]),

  // web requests (by status class only: "2xx", never by path)
  httpRequests: counter("collab_http_requests_total", "HTTP requests answered", [
    { status: "2xx" },
    { status: "3xx" },
    { status: "4xx" },
    { status: "5xx" },
  ]),
  httpMs: histogram("collab_http_request_duration_ms", "Time to answer an HTTP request (milliseconds)", MS_BUCKETS),
};

// ---------- the process itself ----------

// How late does the event loop run? When this grows, the server is saturated: it cannot
// get to its work on time. (This is the live version of the "knee" in the load tests.)
// Node measures it with a 10 ms timer and reports the whole time, so an idle server shows
// about 0.010 s; we subtract that, so idle reads 0.
const LOOP_RESOLUTION_MS = 10;
const loopDelay = monitorEventLoopDelay({ resolution: LOOP_RESOLUTION_MS });
loopDelay.enable();
let lastWindow = { p50: 0, p99: 0, max: 0 };
const lagSeconds = (nanoseconds) => Math.max(0, nanoseconds / 1e9 - LOOP_RESOLUTION_MS / 1000);
setInterval(() => {
  lastWindow = {
    p50: lagSeconds(loopDelay.percentile(50)),
    p99: lagSeconds(loopDelay.percentile(99)),
    max: lagSeconds(loopDelay.max),
  };
  loopDelay.reset();
}, 10_000).unref();

gauge("collab_eventloop_lag_seconds", "Event loop delay over the last 10 seconds", () => [
  { labels: { quantile: "0.5" }, value: lastWindow.p50 },
  { labels: { quantile: "0.99" }, value: lastWindow.p99 },
  { labels: { quantile: "max" }, value: lastWindow.max },
]);
gauge("collab_process_uptime_seconds", "Seconds since the server started", () => process.uptime());
gauge("collab_process_memory_bytes", "Memory used by the server", () => {
  const usage = process.memoryUsage();
  return [
    { labels: { kind: "rss" }, value: usage.rss },
    { labels: { kind: "heap_used" }, value: usage.heapUsed },
  ];
});