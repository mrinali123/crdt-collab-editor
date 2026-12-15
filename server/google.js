import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { log } from "./log.js";

// "Sign in with Google" (OpenID Connect, authorization code flow with PKCE).
// Settings come from environment variables, never from the code:
//   GOOGLE_CLIENT_ID      from the Google Cloud console
//   GOOGLE_CLIENT_SECRET  from the Google Cloud console (a real secret: never commit it)
//   PUBLIC_URL            the address of this site, e.g. http://localhost:8080 or https://your-app.onrender.com
// If any of the three is missing, the Google button is simply not offered.

const IS_PRODUCTION = process.env.NODE_ENV === "production";

// Google's real addresses. Only when NOT in production can they be pointed at a fake Google
// (that is how the automatic tests work). In production the overrides are ignored.
const AUTH_URL =
  (!IS_PRODUCTION && process.env.GOOGLE_AUTH_URL) || "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL =
  (!IS_PRODUCTION && process.env.GOOGLE_TOKEN_URL) || "https://oauth2.googleapis.com/token";
const ISSUERS = ["https://accounts.google.com", "accounts.google.com"];

function readConfig() {
  const clientId = (process.env.GOOGLE_CLIENT_ID || "").trim();
  const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || "").trim();
  const publicUrl = (process.env.PUBLIC_URL || "").trim().replace(/\/+$/, "");
  const given = [clientId, clientSecret, publicUrl].filter(Boolean).length;
  if (given === 0) {
    return null;
  }
  if (given < 3) {
    log.warn("google_disabled", { reason: "set all of GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and PUBLIC_URL" });
    return null;
  }
  let url;
  try {
    url = new URL(publicUrl);
  } catch {
    log.warn("google_disabled", { reason: "PUBLIC_URL is not a valid address" });
    return null;
  }
  if (!["http:", "https:"].includes(url.protocol) || url.pathname !== "/" || url.search || url.hash) {
    log.warn("google_disabled", { reason: "PUBLIC_URL must look like https://your-site.com (no path)" });
    return null;
  }
  if (IS_PRODUCTION && url.protocol !== "https:") {
    log.warn("google_disabled", { reason: "PUBLIC_URL must start with https:// in production" });
    return null;
  }
  return { clientId, clientSecret, redirectUri: `${url.origin}/api/auth/google/callback` };
}

const config = readConfig();

export const googleEnabled = config !== null;

const sha256 = (text) => createHash("sha256").update(text).digest();
const random = () => randomBytes(32).toString("base64url");

// Everything we must remember between sending the user to Google and getting them back.
//   state    : a random value that Google hands back; proves the return trip belongs to THIS browser
//   nonce    : a random value that Google puts inside the ID token; proves the token is fresh
//   verifier : the PKCE secret; Google only gives the code to whoever can show it
export function newLoginAttempt() {
  const state = random();
  const nonce = random();
  const verifier = random();
  return { state, nonce, verifier, cookieValue: `${state}.${nonce}.${verifier}` };
}

export function readLoginAttempt(cookieValue) {
  if (typeof cookieValue !== "string") return null;
  const parts = cookieValue.split(".");
  if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]{20,100}$/.test(part))) {
    return null;
  }
  const [state, nonce, verifier] = parts;
  return { state, nonce, verifier };
}

export function sameText(a, b) {
  const left = sha256(String(a));
  const right = sha256(String(b));
  return timingSafeEqual(left, right);
}

// The address we send the browser to.
export function googleLoginUrl({ state, nonce, verifier }) {
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: "code",
    scope: "openid email profile",
    state,
    nonce,
    code_challenge: sha256(verifier).toString("base64url"),
    code_challenge_method: "S256",
    prompt: "select_account", // always let the person choose which Google account
  });
  return `${AUTH_URL}?${params}`;
}

// Swap the one-time code for an ID token. This call goes from OUR SERVER straight to Google
// over HTTPS, using our client secret, so what comes back really is from Google.
export async function exchangeCode(code, verifier) {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: config.clientId,
      client_secret: config.clientSecret,
      redirect_uri: config.redirectUri,
      grant_type: "authorization_code",
      code_verifier: verifier,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || typeof data.id_token !== "string") {
    throw new GoogleError("token_exchange_failed");
  }
  return data.id_token;
}

export class GoogleError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

// Read the ID token (a JWT: three base64url parts joined by dots) and check every claim.
// We do not check the signature because the token came straight from Google's token endpoint
// over TLS (OpenID Connect allows this); everything else we check ourselves.
export function checkIdToken(idToken, expectedNonce, now = Date.now()) {
  const parts = String(idToken).split(".");
  if (parts.length !== 3) throw new GoogleError("bad_token");

  let claims;
  try {
    claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    throw new GoogleError("bad_token");
  }
  if (!claims || typeof claims !== "object") throw new GoogleError("bad_token");

  if (!ISSUERS.includes(claims.iss)) throw new GoogleError("wrong_issuer");
  if (claims.aud !== config.clientId) throw new GoogleError("wrong_audience");
  if (typeof claims.exp !== "number" || claims.exp * 1000 <= now) throw new GoogleError("token_expired");
  if (typeof claims.nonce !== "string" || !sameText(claims.nonce, expectedNonce)) {
    throw new GoogleError("wrong_nonce");
  }
  if (typeof claims.sub !== "string" || claims.sub.length < 1 || claims.sub.length > 255) {
    throw new GoogleError("bad_token");
  }
  if (typeof claims.email !== "string" || claims.email.length > 254) throw new GoogleError("bad_token");
  // Without this check, anyone could claim someone else's address.
  if (claims.email_verified !== true) throw new GoogleError("email_not_verified");

  const email = claims.email.trim().toLowerCase();
  const rawName = typeof claims.name === "string" ? claims.name.trim() : "";
  const name = (rawName || email.split("@")[0]).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 50) || "User";
  return { sub: claims.sub, email, name };
}