import { Router } from "express";
import { createUser, findUserByEmail } from "../db/db.js";
import {
  hashPassword, verifyPassword, burnTimeLikeAPasswordCheck,
  startSession, loadUser, sessionCookieOptions, clearCookieOptions, SESSION_COOKIE,
  endSession, endAllSessions,
} from "./auth.js";

export const authRouter = Router();
authRouter.use(loadUser);

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function cleanEmail(value) {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && EMAIL_PATTERN.test(email) ? email : null;
}

function cleanPassword(value) {
  // upper limit: hashing is deliberately slow, so do not let anyone send huge passwords
  return typeof value === "string" && value.length >= 8 && value.length <= 128 ? value : null;
}

function cleanName(value) {
  if (typeof value !== "string") return null;
  const name = value.trim();
  return name.length >= 1 && name.length <= 50 ? name : null;
}

authRouter.post("/register", async (req, res) => {
  const { email: rawEmail, password: rawPassword, name: rawName } = req.body ?? {};
  const email = cleanEmail(rawEmail);
  const password = cleanPassword(rawPassword);
  const name = cleanName(rawName);

  if (!email) return res.status(400).json({ error: "Enter a valid email address." });
  if (!password) return res.status(400).json({ error: "Password must be 8 to 128 characters." });
  if (!name) return res.status(400).json({ error: "Enter your name (up to 50 characters)." });

  let user;
  try {
    user = await createUser(email, name, await hashPassword(password));
  } catch (error) {
    if (error.code === "23505") {
      return res.status(409).json({ error: "That email is already registered." });
    }
    throw error;
  }

  const token = await startSession(user.id);
  res.cookie(SESSION_COOKIE, token, sessionCookieOptions());
  res.status(201).json({ user });
});

authRouter.post("/login", async (req, res) => {
  const email = cleanEmail(req.body?.email);
  const password = cleanPassword(req.body?.password);
  const wrong = { error: "Wrong email or password." };

  if (!email || !password) {
    return res.status(401).json(wrong);
  }

  const found = await findUserByEmail(email);
  if (!found || !found.password_hash) {
    await burnTimeLikeAPasswordCheck(password);
    return res.status(401).json(wrong); // same answer as a wrong password
  }
  if (!(await verifyPassword(password, found.password_hash))) {
    return res.status(401).json(wrong);
  }

  const token = await startSession(found.id);
  res.cookie(SESSION_COOKIE, token, sessionCookieOptions());
  res.json({ user: { id: found.id, email: found.email, name: found.name } });
});

authRouter.get("/me", (req, res) => {
  if (!req.user) {
    return res.status(401).json({ error: "Not logged in." });
  }
  res.json({ user: req.user });
});

authRouter.post("/logout", async (req, res) => {
  await endSession(req.headers.cookie);
  res.clearCookie(SESSION_COOKIE, clearCookieOptions());
  res.json({ ok: true });
});

authRouter.post("/logout-all", async (req, res) => {
  if (!req.user) {
    return res.status(401).json({ error: "Not logged in." });
  }
  const count = await endAllSessions(req.user.id);
  res.clearCookie(SESSION_COOKIE, clearCookieOptions());
  res.json({ ok: true, sessionsEnded: count });
});