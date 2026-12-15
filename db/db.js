import pg from "pg";
import { log } from "../server/log.js";

if (!process.env.DATABASE_URL) {
  log.fatal("config_missing", { name: "DATABASE_URL", hint: "start the server with: npm start" });
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

// An idle connection can fail (for example if the database restarts).
// Without this handler, that error would crash the whole server.
pool.on("error", (error) => {
  log.error("db_pool_error", { error });
});

// Errors that are worth trying again (the database is restarting, the network blipped).
export function isTemporary(error) {
  const code = String(error.code || "");
  return (
    ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE"].includes(code) ||
    code.startsWith("08") || // connection problems
    code.startsWith("57P") || // database shutting down or restarting
    code.startsWith("53") || // out of resources
    /Connection terminated|timeout/i.test(error.message)
  );
}

// Run a database action; on a temporary error wait a bit and try again.
// If the first try actually worked but its answer got lost, the retry writes a
// duplicate row. That is harmless: replaying a duplicate op changes nothing.
const RETRY_DELAYS_MS = [250, 500, 1000, 2000];

async function withRetry(action) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await action();
    } catch (error) {
      if (!isTemporary(error) || attempt >= RETRY_DELAYS_MS.length) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
    }
  }
}

// Saves many ops of one document in ONE statement (one trip to the database).
// The ops go in as a single JSON array; the database unpacks it into rows, in order.
// Returns the id of the newest row: the log position after this batch.
export async function saveOps(docId, ops) {
  const result = await withRetry(() =>
    pool.query(
      `WITH inserted AS (
         INSERT INTO ops (doc_id, op)
         SELECT $1, t.op
           FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS t(op, n)
          ORDER BY t.n
         RETURNING id
       )
       SELECT max(id) AS id FROM inserted`,
      [docId, JSON.stringify(ops)]
    )
  );
  return result.rows[0].id;
}

// All ops of a document after a given log position, oldest first.
export async function loadOps(docId, afterId = "0") {
  const result = await pool.query(
    "SELECT id, op FROM ops WHERE doc_id = $1 AND id > $2 ORDER BY id",
    [docId, afterId]
  );
  return result.rows;
}

// The latest snapshot of a document, or null if it has none yet.
export async function loadSnapshot(docId) {
  const result = await pool.query(
    "SELECT up_to_op_id, doc FROM snapshots WHERE doc_id = $1",
    [docId]
  );
  return result.rows[0] || null;
}

// Keep only the newest snapshot per document (never go backwards).
// Returns the size of the saved snapshot in bytes.
export async function saveSnapshot(docId, upToOpId, doc) {
  const json = JSON.stringify(doc);
  await withRetry(() =>
    pool.query(
      `INSERT INTO snapshots (doc_id, up_to_op_id, doc)
       VALUES ($1, $2, $3)
       ON CONFLICT (doc_id) DO UPDATE
         SET up_to_op_id = EXCLUDED.up_to_op_id, doc = EXCLUDED.doc, created_at = now()
         WHERE snapshots.up_to_op_id < EXCLUDED.up_to_op_id`,
      [docId, upToOpId, json]
    )
  );
  return Buffer.byteLength(json);
}

// Is the database reachable right now? Resolves if it answers in time, otherwise throws.
// (Used by /readyz. The timer matters: with all connections busy, a plain query would just wait.)
export async function ping(timeoutMs = 2000) {
  let timer;
  const tooSlow = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("database did not answer in time")), timeoutMs);
  });
  try {
    await Promise.race([pool.query("SELECT 1"), tooSlow]);
  } finally {
    clearTimeout(timer);
  }
}

// How busy is the connection pool? (Shown at /metrics.)
export function poolStats() {
  return { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount };
}

// Close all database connections (used when the server shuts down).
export async function closeDatabase() {
  await pool.end();
}

// ---------- users and sessions ----------

// Returns the new user, or throws an error with code "23505" if the email is taken.
export async function createUser(email, name, passwordHash) {
  const result = await pool.query(
    "INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3) RETURNING id, email, name",
    [email, name, passwordHash]
  );
  return result.rows[0];
}

export async function findUserByEmail(email) {
  const result = await pool.query(
    "SELECT id, email, name, password_hash FROM users WHERE email = $1",
    [email]
  );
  return result.rows[0] || null;
}

// Sign in with Google. One transaction decides who this Google account is:
//   1. we have seen this Google id before          -> that user
//   2. no, but a user with this (Google-verified) email exists -> link Google to that user,
//      and DELETE its password: anyone could have registered that email earlier without
//      proving they own it, so an old password must not keep working
//   3. neither -> create a new user without a password
// Returns { user, created, linked }, or { conflict: true } if the email belongs to a
// different Google account.
export async function findOrCreateGoogleUser(googleSub, email, name) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const bySub = await client.query(
      "SELECT id, email, name FROM users WHERE google_sub = $1",
      [googleSub]
    );
    if (bySub.rows[0]) {
      await client.query("COMMIT");
      return { user: bySub.rows[0], created: false, linked: false };
    }

    // FOR UPDATE: lock the row, so two logins at the same moment cannot both link it.
    const byEmail = await client.query(
      "SELECT id, email, name, google_sub FROM users WHERE email = $1 FOR UPDATE",
      [email]
    );
    const existing = byEmail.rows[0];
    if (existing) {
      if (existing.google_sub) {
        await client.query("ROLLBACK");
        return { conflict: true };
      }
      await client.query(
        "UPDATE users SET google_sub = $1, password_hash = NULL WHERE id = $2",
        [googleSub, existing.id]
      );
      await client.query("COMMIT");
      return {
        user: { id: existing.id, email: existing.email, name: existing.name },
        created: false,
        linked: true,
      };
    }

    const inserted = await client.query(
      "INSERT INTO users (email, name, password_hash, google_sub) VALUES ($1, $2, NULL, $3) RETURNING id, email, name",
      [email, name, googleSub]
    );
    await client.query("COMMIT");
    return { user: inserted.rows[0], created: true, linked: false };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function createSession(tokenHash, userId, expiresAt) {
  await pool.query(
    "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)",
    [tokenHash, userId, expiresAt]
  );
}

// The user a session token belongs to (and when it expires), or null if unknown or expired.
export async function findUserBySession(tokenHash) {
  const result = await pool.query(
    `SELECT u.id, u.email, u.name, s.expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [tokenHash]
  );
  return result.rows[0] || null;
}

// Log out: remove one session.
export async function deleteSession(tokenHash) {
  await pool.query("DELETE FROM sessions WHERE token_hash = $1", [tokenHash]);
}

// Log out everywhere: remove every session of one user. Returns how many were removed.
export async function deleteAllSessionsOfUser(userId) {
  const result = await pool.query("DELETE FROM sessions WHERE user_id = $1", [userId]);
  return result.rowCount;
}

// Housekeeping: remove sessions that have already expired. Returns how many.
export async function deleteExpiredSessions() {
  const result = await pool.query("DELETE FROM sessions WHERE expires_at < now()");
  return result.rowCount;
}

// ---------- documents ----------

// Creates a document owned by ownerId. Returns it, or null if the owner already has
// `maxDocuments` of them (checked in the same statement as the insert).
export async function createDocument(id, ownerId, title, maxDocuments) {
  const result = await pool.query(
    `INSERT INTO documents (id, owner_id, title)
     SELECT $1, $2, $3
      WHERE (SELECT count(*) FROM documents WHERE owner_id = $2) < $4
     RETURNING id, title, created_at`,
    [id, ownerId, title, maxDocuments]
  );
  return result.rows[0] || null;
}

// Every document this user can open: the ones they own and the ones shared with them.
export async function listDocumentsFor(userId) {
  const result = await pool.query(
    `SELECT d.id, d.title, d.created_at, 'owner' AS role, u.name AS owner_name
       FROM documents d JOIN users u ON u.id = d.owner_id
      WHERE d.owner_id = $1
     UNION ALL
     SELECT d.id, d.title, d.created_at, m.role, u.name AS owner_name
       FROM document_members m
       JOIN documents d ON d.id = m.doc_id
       JOIN users u ON u.id = d.owner_id
      WHERE m.user_id = $1
     ORDER BY created_at DESC`,
    [userId]
  );
  return result.rows;
}

// What may this user do with this document? Returns { id, title, role } or null.
// role is "owner", "editor" or "viewer". Everything that checks access goes through here.
export async function getDocumentAccess(docId, userId) {
  const result = await pool.query(
    `SELECT d.id, d.title,
            CASE WHEN d.owner_id = $2 THEN 'owner' ELSE m.role END AS role
       FROM documents d
       LEFT JOIN document_members m ON m.doc_id = d.id AND m.user_id = $2
      WHERE d.id = $1 AND (d.owner_id = $2 OR m.user_id IS NOT NULL)`,
    [docId, userId]
  );
  return result.rows[0] || null;
}

// The people a document is shared with (the owner is not in this list).
export async function listMembers(docId) {
  const result = await pool.query(
    `SELECT u.id AS user_id, u.email, u.name, m.role
       FROM document_members m JOIN users u ON u.id = m.user_id
      WHERE m.doc_id = $1
      ORDER BY m.created_at`,
    [docId]
  );
  return result.rows;
}

// Add someone, or change their role if they are already a member.
export async function setMember(docId, userId, role) {
  await pool.query(
    `INSERT INTO document_members (doc_id, user_id, role)
     VALUES ($1, $2, $3)
     ON CONFLICT (doc_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
    [docId, userId, role]
  );
}

// Returns true if there was such a member.
export async function removeMember(docId, userId) {
  const result = await pool.query(
    "DELETE FROM document_members WHERE doc_id = $1 AND user_id = $2",
    [docId, userId]
  );
  return result.rowCount > 0;
}