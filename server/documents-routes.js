import { Router } from "express";
import { randomBytes } from "node:crypto";
import { createDocument, listDocumentsOf, getDocumentAccess } from "../db/db.js";

export const DOC_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_TITLE_LENGTH = 100;
const MAX_DOCUMENTS_PER_USER = 100;

export const documentsRouter = Router();

// Every route here needs a logged-in user (req.user is set earlier, in app.js).
documentsRouter.use((req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ error: "Not logged in." });
  }
  next();
});

// Create a document. The server picks the id: 16 random bytes, impossible to guess.
documentsRouter.post("/documents", async (req, res) => {
  let title = req.body?.title;
  if (title === undefined || title === null || (typeof title === "string" && title.trim() === "")) {
    title = "Untitled";
  }
  if (typeof title !== "string" || title.trim().length > MAX_TITLE_LENGTH) {
    return res.status(400).json({ error: `Title must be up to ${MAX_TITLE_LENGTH} characters.` });
  }

  const id = randomBytes(16).toString("base64url");
  const created = await createDocument(id, req.user.id, title.trim(), MAX_DOCUMENTS_PER_USER);
  if (!created) {
    return res.status(403).json({ error: `You can have up to ${MAX_DOCUMENTS_PER_USER} documents.` });
  }
  res.status(201).json({ document: { id: created.id, title: created.title } });
});

// Only my own documents.
documentsRouter.get("/documents", async (req, res) => {
  const rows = await listDocumentsOf(req.user.id);
  res.json({
    documents: rows.map((row) => ({ id: row.id, title: row.title, createdAt: row.created_at })),
  });
});

// One document, if I may see it. Someone else's document looks exactly like one that
// does not exist (404, not 403), so ids cannot be probed.
documentsRouter.get("/documents/:id", async (req, res) => {
  const access = DOC_ID_PATTERN.test(req.params.id)
    ? await getDocumentAccess(req.params.id, req.user.id)
    : null;
  if (!access) {
    return res.status(404).json({ error: "Document not found." });
  }
  res.json({ document: { id: access.id, title: access.title, role: access.role } });
});