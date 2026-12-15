import express from "express";
import path from "node:path";
import { createHash, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { authRouter } from "./auth-routes.js";
import { documentsRouter } from "./documents-routes.js";
import { loadUser } from "./auth.js";
import { limitRequests, limits, clientIp } from "./ratelimit.js";
import { log } from "./log.js";
import { m, renderMetrics } from "./metrics.js";
import { ping } from "../db/db.js";

const root = fileURLToPath(new URL("..", import.meta.url));

export const app = express();
app.disable("x-powered-by");

// server.js sets this, so /readyz can say "not ready" while the server is shutting down.
app.locals.isShuttingDown = () => false;

// One log line (and a few numbers) for every request that is not just a file or a health check.
const QUIET_PATHS = ["/healthz", "/readyz", "/metrics"];
const SLOW_REQUEST_MS = 1000;

app.use((req, res, next) => {
  const started = process.hrtime.bigint();
  res.on("finish", () => {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    m.httpRequests.inc({ status: `${Math.floor(res.statusCode / 100)}xx` });
    m.httpMs.observe(ms);
    // originalUrl is the full address; req.path would lose the "/api" part inside the routers.
    const fullPath = req.originalUrl.split("?")[0];
    const quiet =
      QUIET_PATHS.includes(fullPath) || fullPath.startsWith("/client/") || fullPath.startsWith("/core/");
    if (quiet) {
      return;
    }
    const level = res.statusCode >= 500 ? "error" : ms >= SLOW_REQUEST_MS || res.statusCode >= 400 ? "warn" : "info";
    log[level]("http_request", {
      method: req.method,
      path: fullPath,
      status: res.statusCode,
      ms: Math.round(ms),
      user: req.user?.id,
      ip: clientIp(req),
    });
  });
  next();
});

// A few simple safety headers on every response.
app.use((req, res, next) => {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  });
  next();
});

// ---------- health checks and metrics ----------
// These sit BEFORE the /api rate limit on purpose: a hosting platform asks for them every
// few seconds from the same address, and must never get a 429 and decide we are dead.

// "Is the process running?" Never touches the database. If this fails, restart the server.
app.get("/healthz", (req, res) => {
  res.set("Cache-Control", "no-store").json({ status: "ok" });
});

// "Can the server do its job?" Needs the database. 503 means: do not send me users right now.
app.get("/readyz", async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (app.locals.isShuttingDown()) {
    return res.status(503).json({ status: "shutting_down" });
  }
  try {
    await ping(2000);
    res.json({ status: "ready" });
  } catch (error) {
    log.warn("not_ready", { error });
    res.status(503).json({ status: "database_unavailable" });
  }
});

// Numbers about the server. It shows internals, so it only exists when METRICS_TOKEN is set
// (at least 16 characters, kept in .env like every secret) and every request must send it:
//   Authorization: Bearer <METRICS_TOKEN>
const METRICS_TOKEN = process.env.METRICS_TOKEN || "";
const metricsEnabled = METRICS_TOKEN.length >= 16;
if (METRICS_TOKEN && !metricsEnabled) {
  log.warn("metrics_disabled", { reason: "METRICS_TOKEN is shorter than 16 characters" });
}

// Compare two secrets without leaking, through timing, how many leading characters matched.
function sameSecret(given, expected) {
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

app.get("/metrics", limitRequests(limits.api, clientIp), (req, res) => {
  if (!metricsEnabled) {
    return res.status(404).send("not found");
  }
  if (!sameSecret(req.get("authorization") || "", `Bearer ${METRICS_TOKEN}`)) {
    return res.status(401).send("unauthorized");
  }
  res.set("Cache-Control", "no-store").type("text/plain; version=0.0.4").send(renderMetrics());
});

export const metricsAreEnabled = metricsEnabled;

app.use(express.json({ limit: "10kb" }));

// Cheapest check first: too many requests from one IP? Then answer 429 right away.
app.use("/api", limitRequests(limits.api, clientIp));

// For every /api request: find out who is logged in (sets req.user), once.
app.use("/api", loadUser);
app.use("/api", authRouter);
app.use("/api", documentsRouter);

// Only these places are public. Everything else is a 404.
app.get("/", (req, res) => res.sendFile(path.join(root, "client", "documents.html")));
app.get("/editor", (req, res) => res.sendFile(path.join(root, "client", "index.html")));
app.get("/core/crdt.js", (req, res) => res.sendFile(path.join(root, "core", "crdt.js")));
app.use("/client", express.static(path.join(root, "client"), { index: false }));

app.use((req, res) => {
  res.status(404).send("not found");
});

// Last resort for errors: never show internal details to the client.
app.use((error, req, res, next) => {
  if (error.status === 400) return res.status(400).json({ error: "Bad request." });
  if (error.status === 413) return res.status(413).json({ error: "Request too large." });
  log.error("request_failed", { method: req.method, path: req.path, error });
  res.status(500).json({ error: "Something went wrong." });
});