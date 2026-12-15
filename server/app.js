import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { authRouter } from "./auth-routes.js";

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

app.use("/api", authRouter);

// Only these places are public. Everything else is a 404.
app.get("/", (req, res) => res.sendFile(path.join(root, "client", "index.html")));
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