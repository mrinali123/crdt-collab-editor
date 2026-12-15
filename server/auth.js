import { randomBytes, scrypt, timingSafeEqual, createHash } from "node:crypto";
import { promisify } from "node:util";
import {
  createSession, findUserBySession, deleteSession, deleteAllSessionsOfUser,
} from "../db/db.js";
import { sessionEvents } from "./events.js";

const scryptAsync = promisify(scrypt);

// scrypt settings (N = 2^15, r = 8, p = 3 is an accepted minimum for passwords).
// They are stored inside every hash, so they can be raised later without breaking old users.
const SCRYPT = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const KEY_LENGTH = 64;

export const SESSION_DAYS = 7;
export const SESSION_COOKIE = "sid";

// Result looks like: scrypt$32768$8$3$<salt in hex>$<hash in hex>
export async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, KEY_LENGTH, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export async function verifyPassword(password, stored) {
  const parts = String(stored).split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") {
    return false;
  }
  const [, N, r, p, saltHex, hashHex] = parts;
  const expected = Buffer.from(hashHex, "hex");
  const actual = await scryptAsync(password, Buffer.from(saltHex, "hex"), expected.length, {
    N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem,
  });
  return timingSafeEqual(actual, expected); // constant-time comparison
}

// Used when the email is unknown, so "no such user" takes as long as "wrong password".
let dummyHash = null;
export async function burnTimeLikeAPasswordCheck(password) {
  dummyHash ??= await hashPassword("not-a-real-password");
  await verifyPassword(password, dummyHash);
}

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

// Make a session: the random token goes to the browser, only its hash is stored.
export async function startSession(userId) {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000);
  await createSession(hashToken(token), userId, expiresAt);
  return token;
}

export function readCookie(header, name) {
  if (!header) {
    return null;
  }
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) {
      try {
        return decodeURIComponent(rest.join("="));
      } catch {
        return null;
      }
    }
  }
  return null;
}

// Who is this, and which session is it? Works from a raw Cookie header,
// so the WebSocket can use it too. Returns null if not logged in.
export async function getSessionFromCookieHeader(cookieHeader) {
  const token = readCookie(cookieHeader, SESSION_COOKIE);
  if (!token) {
    return null;
  }
  const tokenHash = hashToken(token);
  const row = await findUserBySession(tokenHash);
  if (!row) {
    return null;
  }
  const { expires_at, ...user } = row;
  return { user, tokenHash, expiresAt: expires_at };
}

export async function getUserFromCookieHeader(cookieHeader) {
  const session = await getSessionFromCookieHeader(cookieHeader);
  return session ? session.user : null;
}

// Log out this browser: kill its session on the server, and tell the WebSocket part.
export async function endSession(cookieHeader) {
  const token = readCookie(cookieHeader, SESSION_COOKIE);
  if (token) {
    const tokenHash = hashToken(token);
    await deleteSession(tokenHash);
    sessionEvents.emit("session-ended", tokenHash);
  }
}

// Log out everywhere: kill every session of this user, and tell the WebSocket part.
export async function endAllSessions(userId) {
  const count = await deleteAllSessionsOfUser(userId);
  sessionEvents.emit("user-sessions-ended", String(userId));
  return count;
}

// Express middleware: sets req.user to the logged-in user, or null.
export async function loadUser(req, res, next) {
  req.user = await getUserFromCookieHeader(req.headers.cookie);
  next();
}

export function sessionCookieOptions() {
  return {
    httpOnly: true,                                  // JavaScript on the page cannot read it
    sameSite: "lax",                                 // not sent on cross-site form posts
    secure: process.env.NODE_ENV === "production",   // HTTPS only when deployed
    maxAge: SESSION_DAYS * 24 * 60 * 60 * 1000,
    path: "/",
  };
}

// Options for removing the cookie: must match path/flags used when it was set.
export function clearCookieOptions() {
  const { maxAge, ...rest } = sessionCookieOptions();
  return rest;
}