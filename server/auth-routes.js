import { Router } from "express";
import { createUser, findUserByEmail, findOrCreateGoogleUser } from "../db/db.js";
import {
  hashPassword, verifyPassword, burnTimeLikeAPasswordCheck,
  startSession, sessionCookieOptions, clearCookieOptions, SESSION_COOKIE,
  endSession, endAllSessions, readCookie,
} from "./auth.js";
import { limitRequests, limits, clientIp, tooMany } from "./ratelimit.js";
import {
  googleEnabled, newLoginAttempt, readLoginAttempt, googleLoginUrl,
  exchangeCode, checkIdToken, sameText, GoogleError,
} from "./google.js";
import { log } from "./log.js";

export const authRouter = Router();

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

authRouter.post("/register", limitRequests(limits.registerIp, clientIp), async (req, res) => {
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

authRouter.post("/login", limitRequests(limits.loginIp, clientIp), async (req, res) => {
  const email = cleanEmail(req.body?.email);
  const password = cleanPassword(req.body?.password);
  const wrong = { error: "Wrong email or password." };

  if (!email || !password) {
    return res.status(401).json(wrong);
  }

  // Too many FAILED tries for this email? Say so before doing any slow hashing.
  const allowed = limits.loginFails.peek(email);
  if (!allowed.allowed) {
    return tooMany(res, allowed.retryAfterSeconds);
  }

  const found = await findUserByEmail(email);
  if (!found || !found.password_hash) {
    await burnTimeLikeAPasswordCheck(password);
    limits.loginFails.consume(email); // unknown emails count too, so attackers learn nothing
    return res.status(401).json(wrong); // same answer as a wrong password
  }
  if (!(await verifyPassword(password, found.password_hash))) {
    limits.loginFails.consume(email);
    return res.status(401).json(wrong);
  }
  limits.loginFails.reset(email); // a correct password clears the failures

  const token = await startSession(found.id);
  res.cookie(SESSION_COOKIE, token, sessionCookieOptions());
  res.json({ user: { id: found.id, email: found.email, name: found.name } });
});

// ---------- Sign in with Google ----------

const GOOGLE_COOKIE = "oauth";
const GOOGLE_COOKIE_PATH = "/api/auth/google";
const LOGIN_PAGE = "/client/login.html";

function googleCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax", // must be lax (not strict): the browser comes back from google.com
    secure: process.env.NODE_ENV === "production",
    path: GOOGLE_COOKIE_PATH, // only sent to the Google routes
  };
}

// Failures send the person back to the login page with a short code that the page turns into
// a friendly sentence. Nothing from Google or from the request is ever put in the address.
function backToLogin(res, code) {
  res.redirect(`${LOGIN_PAGE}?error=${code}`);
}

// Does the login page need to show the Google button?
authRouter.get("/auth/providers", (req, res) => {
  res.json({ google: googleEnabled });
});

// Step 1: remember a fresh state, nonce and verifier in a short-lived cookie, then go to Google.
authRouter.get("/auth/google", limitRequests(limits.loginIp, clientIp), (req, res) => {
  if (!googleEnabled) {
    return res.status(404).json({ error: "Google sign-in is not set up." });
  }
  const attempt = newLoginAttempt();
  res.cookie(GOOGLE_COOKIE, attempt.cookieValue, { ...googleCookieOptions(), maxAge: 10 * 60 * 1000 });
  res.set("Cache-Control", "no-store");
  res.redirect(googleLoginUrl(attempt));
});

// Step 2: Google sends the browser back here with ?code=...&state=...
authRouter.get("/auth/google/callback", limitRequests(limits.loginIp, clientIp), async (req, res) => {
  if (!googleEnabled) {
    return res.status(404).json({ error: "Google sign-in is not set up." });
  }
  res.set("Cache-Control", "no-store");

  // The cookie is good for exactly one trip back, however it ends.
  const attempt = readLoginAttempt(req.headers.cookie && readCookie(req.headers.cookie, GOOGLE_COOKIE));
  res.clearCookie(GOOGLE_COOKIE, googleCookieOptions());

  const { code, state, error } = req.query;
  if (typeof error === "string") {
    return backToLogin(res, error === "access_denied" ? "google_cancelled" : "google_failed");
  }
  if (!attempt || typeof state !== "string" || !sameText(state, attempt.state)) {
    log.warn("google_failed", { reason: "bad_state" });
    return backToLogin(res, "google_failed");
  }
  if (typeof code !== "string" || code.length < 1 || code.length > 2000) {
    log.warn("google_failed", { reason: "no_code" });
    return backToLogin(res, "google_failed");
  }

  try {
    const idToken = await exchangeCode(code, attempt.verifier);
    const person = checkIdToken(idToken, attempt.nonce);

    let result;
    try {
      result = await findOrCreateGoogleUser(person.sub, person.email, person.name);
    } catch (error) {
      if (error.code !== "23505") throw error;
      result = await findOrCreateGoogleUser(person.sub, person.email, person.name); // two first logins at once
    }
    if (result.conflict) {
      log.warn("google_failed", { reason: "email_belongs_to_other_google_account" });
      return backToLogin(res, "google_conflict");
    }

    if (result.linked) {
      // The old password is gone (see findOrCreateGoogleUser); also end every old session.
      await endAllSessions(result.user.id);
    }
    const token = await startSession(result.user.id);
    res.cookie(SESSION_COOKIE, token, sessionCookieOptions());
    log.info("google_login", { user: result.user.id, created: result.created, linked: result.linked });
    res.redirect("/");
  } catch (error) {
    const reason = error instanceof GoogleError ? error.reason : "unexpected";
    if (reason === "email_not_verified") {
      return backToLogin(res, "google_unverified");
    }
    log.warn("google_failed", { reason, ...(reason === "unexpected" ? { error } : {}) });
    backToLogin(res, "google_failed");
  }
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