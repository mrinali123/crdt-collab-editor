import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { authRouter } from "./auth-routes.js";
import { documentsRouter } from "./documents-routes.js";
import { loadUser } from "./auth.js";
import { limitRequests, limits, clientIp } from "./ratelimit.js";

const root = fileURLToPath(new URL("..", import.meta.url));

export const app = express();
app.disable("x-powered-by");

// A few simple safety headers on every response.
app.use((req, res, next) => {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  });
  next();
});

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
  console.log(`request failed: ${error.message}`);
  res.status(500).json({ error: "Something went wrong." });
});