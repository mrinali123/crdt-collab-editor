import { Router } from "express";
import { randomBytes } from "node:crypto";
import {
  createDocument, listDocumentsFor, getDocumentAccess,
  listMembers, setMember, removeMember, findUserByEmail,
} from "../db/db.js";
import { accessEvents } from "./events.js";
import { limitRequests, limits } from "./ratelimit.js";

export const DOC_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_TITLE_LENGTH = 100;
const MAX_DOCUMENTS_PER_USER = 100;
const MAX_MEMBERS_PER_DOCUMENT = 50;
const SHAREABLE_ROLES = ["editor", "viewer"];

const perUser = (req) => String(req.user.id);

export const documentsRouter = Router();

// Every route here needs a logged-in user (req.user is set earlier, in app.js).
documentsRouter.use((req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ error: "Not logged in." });
  }
  next();
});

// Create a document. The server picks the id: 16 random bytes, impossible to guess.
documentsRouter.post("/documents", limitRequests(limits.createDoc, perUser), async (req, res) => {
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

// My documents and the ones shared with me, each with my role.
documentsRouter.get("/documents", async (req, res) => {
  const rows = await listDocumentsFor(req.user.id);
  res.json({
    documents: rows.map((row) => ({
      id: row.id,
      title: row.title,
      createdAt: row.created_at,
      role: row.role,
      ownerName: row.owner_name,
    })),
  });
});

// Looks up the document and my role. Answers 404 itself when I have no access at all
// (someone else's document looks exactly like one that does not exist), and 403 when
// `ownerOnly` is set and I am only an editor or viewer. Returns null after answering.
async function accessOr404(req, res, { ownerOnly = false } = {}) {
  const access = DOC_ID_PATTERN.test(req.params.id)
    ? await getDocumentAccess(req.params.id, req.user.id)
    : null;
  if (!access) {
    res.status(404).json({ error: "Document not found." });
    return null;
  }
  if (ownerOnly && access.role !== "owner") {
    res.status(403).json({ error: "Only the owner can do that." });
    return null;
  }
  return access;
}

documentsRouter.get("/documents/:id", async (req, res) => {
  const access = await accessOr404(req, res);
  if (!access) return;
  res.json({ document: { id: access.id, title: access.title, role: access.role } });
});

// ---- sharing (owner only) ----

documentsRouter.get("/documents/:id/members", async (req, res) => {
  const access = await accessOr404(req, res, { ownerOnly: true });
  if (!access) return;
  const rows = await listMembers(access.id);
  res.json({
    members: rows.map((row) => ({
      userId: String(row.user_id), email: row.email, name: row.name, role: row.role,
    })),
  });
});

// Add someone by email, or change their role.
documentsRouter.put("/documents/:id/members", limitRequests(limits.share, perUser), async (req, res) => {
  const access = await accessOr404(req, res, { ownerOnly: true });
  if (!access) return;

  const { email, role } = req.body ?? {};
  if (typeof email !== "string" || email.trim() === "" || email.length > 254) {
    return res.status(400).json({ error: "Enter an email address." });
  }
  if (!SHAREABLE_ROLES.includes(role)) {
    return res.status(400).json({ error: "Role must be editor or viewer." });
  }

  const person = await findUserByEmail(email.trim().toLowerCase());
  if (!person) {
    return res.status(404).json({ error: "No user with that email. They need to register first." });
  }
  if (String(person.id) === String(req.user.id)) {
    return res.status(400).json({ error: "You already own this document." });
  }

  const members = await listMembers(access.id);
  const alreadyMember = members.some((member) => String(member.user_id) === String(person.id));
  if (!alreadyMember && members.length >= MAX_MEMBERS_PER_DOCUMENT) {
    return res.status(403).json({ error: `At most ${MAX_MEMBERS_PER_DOCUMENT} people per document.` });
  }

  await setMember(access.id, person.id, role);
  // Their open editors reconnect, so the new role applies right away.
  accessEvents.emit("access-changed", access.id, String(person.id));
  res.json({ member: { userId: String(person.id), email: person.email, name: person.name, role } });
});

documentsRouter.delete("/documents/:id/members/:userId", limitRequests(limits.share, perUser), async (req, res) => {
  const access = await accessOr404(req, res, { ownerOnly: true });
  if (!access) return;
  if (!/^[0-9]{1,18}$/.test(req.params.userId)) {
    return res.status(404).json({ error: "Not a member." });
  }
  const removed = await removeMember(access.id, req.params.userId);
  if (!removed) {
    return res.status(404).json({ error: "Not a member." });
  }
  accessEvents.emit("access-changed", access.id, req.params.userId);
  res.json({ ok: true });
});