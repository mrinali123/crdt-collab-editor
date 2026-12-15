// Rate limiting with token buckets. Each key (an IP, an email, a user id...) has a bucket
// that holds up to `burst` tokens and gets `refillPerSecond` new tokens every second.
// An action costs one token; with an empty bucket the action is refused.

import { log } from "./log.js";

// Development switch: RATE_LIMITS=off in .env turns every limit off. Never use it when deployed.
const DISABLED = process.env.RATE_LIMITS === "off";
if (DISABLED) {
  log.warn("rate_limits_off", { warning: "RATE_LIMITS=off: do not run like this in production" });
}

const allLimiters = [];

export class TokenBucketLimiter {
  constructor({ name, burst, refillPerSecond, maxKeys = 200_000 }) {
    this.name = name;
    this.burst = burst;
    this.refillPerSecond = refillPerSecond;
    this.maxKeys = maxKeys;
    this.buckets = new Map(); // key -> { tokens, updated }
    this.blocked = 0;         // how many actions were refused since the last report
    this.blockedTotal = 0;    // how many were refused since the server started (for /metrics)
    allLimiters.push(this);
  }

  // Bucket for this key, refilled up to `now` (a brand new key starts full).
  #bucket(key, now) {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      if (this.buckets.size >= this.maxKeys) {
        this.sweep(now);
        if (this.buckets.size >= this.maxKeys) {
          // still full of active keys: drop the oldest one so memory cannot grow forever
          this.buckets.delete(this.buckets.keys().next().value);
        }
      }
      bucket = { tokens: this.burst, updated: now };
      this.buckets.set(key, bucket);
      return bucket;
    }
    const elapsedSeconds = Math.max(0, now - bucket.updated) / 1000;
    bucket.tokens = Math.min(this.burst, bucket.tokens + elapsedSeconds * this.refillPerSecond);
    bucket.updated = now;
    return bucket;
  }

  #secondsUntil(tokensNeeded, bucket) {
    return Math.max(1, Math.ceil((tokensNeeded - bucket.tokens) / this.refillPerSecond));
  }

  // Take `cost` tokens. Returns { allowed, retryAfterSeconds }.
  consume(key, cost = 1, now = Date.now()) {
    if (DISABLED) return { allowed: true, retryAfterSeconds: 0 };
    const bucket = this.#bucket(key, now);
    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;
      return { allowed: true, retryAfterSeconds: 0 };
    }
    this.blocked++;
    this.blockedTotal++;
    return { allowed: false, retryAfterSeconds: this.#secondsUntil(cost, bucket) };
  }

  // Would one action be allowed right now? Takes nothing.
  peek(key, now = Date.now()) {
    if (DISABLED) return { allowed: true, retryAfterSeconds: 0 };
    const bucket = this.#bucket(key, now);
    if (bucket.tokens >= 1) {
      return { allowed: true, retryAfterSeconds: 0 };
    }
    this.blocked++;
    this.blockedTotal++;
    return { allowed: false, retryAfterSeconds: this.#secondsUntil(1, bucket) };
  }

  reset(key) {
    this.buckets.delete(key);
  }

  // Forget keys whose bucket is full again: they behave like brand new keys anyway.
  sweep(now = Date.now()) {
    for (const [key, bucket] of this.buckets) {
      const tokens = bucket.tokens + (Math.max(0, now - bucket.updated) / 1000) * this.refillPerSecond;
      if (tokens >= this.burst) {
        this.buckets.delete(key);
      }
    }
  }
}

// Clean up all limiters once a minute (unref: this timer never keeps the server alive).
setInterval(() => {
  for (const limiter of allLimiters) {
    limiter.sweep();
  }
}, 60 * 1000).unref();

// For the once-a-minute log line: { limiterName: refusedCount }, then start counting again.
export function takeBlockedCounts() {
  const counts = {};
  for (const limiter of allLimiters) {
    if (limiter.blocked > 0) {
      counts[limiter.name] = limiter.blocked;
      limiter.blocked = 0;
    }
  }
  return counts;
}

// For /metrics: how many actions each limiter has refused since the server started.
export function limiterStats() {
  return allLimiters.map((limiter) => ({ name: limiter.name, refused: limiter.blockedTotal }));
}

// ---------- who is this client? ----------

// How many proxies sit between the internet and this server (Render, Railway, nginx...).
// 0 = none: use the real connection address. The X-Forwarded-For header is only
// believed when this is set, because anyone can send a fake one.
const TRUSTED_PROXIES = Number.parseInt(process.env.TRUST_PROXY || "0", 10) || 0;

function normalizeIp(raw) {
  const ip = String(raw).split("%")[0];
  if (ip.startsWith("::ffff:") && ip.includes(".")) {
    return ip.slice(7); // IPv4 written in IPv6 form
  }
  if (!ip.includes(":")) {
    return ip;
  }
  // IPv6: one person usually controls a whole /64 block, so count its first 4 groups together.
  const [head, tail = ""] = ip.split("::");
  const before = head ? head.split(":") : [];
  const after = tail ? tail.split(":") : [];
  const groups = ip.includes("::")
    ? [...before, ...Array(Math.max(0, 8 - before.length - after.length)).fill("0"), ...after]
    : before;
  return groups.slice(0, 4).map((group) => group.toLowerCase().replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

// Works for both Express requests and the raw WebSocket handshake request.
export function clientIp(request) {
  let ip = request.socket?.remoteAddress || "unknown";
  if (TRUSTED_PROXIES > 0) {
    const forwarded = String(request.headers["x-forwarded-for"] || "")
      .split(",").map((part) => part.trim()).filter(Boolean);
    // Each proxy adds the address it received the request from. With N proxies in front of
    // us, the Nth entry from the right is the real client; anything left of it could be faked.
    ip = forwarded[forwarded.length - TRUSTED_PROXIES] || ip;
  }
  return normalizeIp(ip);
}

// ---------- 429 answers for Express ----------

function waitText(seconds) {
  return seconds < 90 ? `${seconds} seconds` : `${Math.ceil(seconds / 60)} minutes`;
}

export function tooMany(res, retryAfterSeconds) {
  res.set("Retry-After", String(retryAfterSeconds));
  res.status(429).json({ error: `Too many requests. Try again in ${waitText(retryAfterSeconds)}.` });
}

// Express middleware: spend one token of the key's bucket, or answer 429.
export function limitRequests(limiter, keyOf) {
  return (req, res, next) => {
    const result = limiter.consume(keyOf(req));
    if (!result.allowed) {
      return tooMany(res, result.retryAfterSeconds);
    }
    next();
  };
}

// ---------- the limits ----------

export const limits = {
  // every /api request, per IP: burst 300, then 5 per second
  api: new TokenBucketLimiter({ name: "api", burst: 300, refillPerSecond: 5 }),
  // login attempts, per IP: 50 per 15 minutes
  loginIp: new TokenBucketLimiter({ name: "login-ip", burst: 50, refillPerSecond: 50 / (15 * 60) }),
  // FAILED logins, per email: 10 quick tries, then one every 90 seconds
  loginFails: new TokenBucketLimiter({ name: "login-fails", burst: 10, refillPerSecond: 1 / 90 }),
  // registrations, per IP: 10 per hour
  registerIp: new TokenBucketLimiter({ name: "register-ip", burst: 10, refillPerSecond: 10 / 3600 }),
  // creating documents, per user: burst 20, then one per 3 seconds
  createDoc: new TokenBucketLimiter({ name: "create-doc", burst: 20, refillPerSecond: 1 / 3 }),
  // sharing and unsharing, per user: burst 30, then one per 2 seconds
  share: new TokenBucketLimiter({ name: "share", burst: 30, refillPerSecond: 1 / 2 }),
  // new WebSocket connections, per IP: 30 per minute
  wsConnect: new TokenBucketLimiter({ name: "ws-connect", burst: 30, refillPerSecond: 0.5 }),
  // edits over WebSockets, per user (all their tabs together): a paste of 10,000 letters
  // is fine, then 200 per second
  edits: new TokenBucketLimiter({ name: "edits", burst: 10_000, refillPerSecond: 200 }),
  // cursor / presence messages, per user (all tabs together). A real page sends at most
  // 10 per second per tab, so this is generous; it only stops floods.
  presence: new TokenBucketLimiter({ name: "presence", burst: 60, refillPerSecond: 30 }),
};

export const MAX_SOCKETS_PER_USER = 20;
export const MAX_STRIKES_PER_CONNECTION = 20;